import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMemoryHub } from '../testing/memory-hub.js'
import { APPLIED_WINDOW_SIZE } from './ordering.js'
import { selectIsHost, selectSyncHealth } from './selectors.js'
import { parseSnapshotPayload } from './snapshot.js'
import { createClient, createHubClient, settle } from './test-fixtures.js'

const GROUP_ID = 'group-host-partition'
const HEARTBEAT_INTERVAL_MS = 1_000
const STALE_THRESHOLD_MS = 5_000
const HOST_LIVENESS = {
  heartbeatIntervalMs: HEARTBEAT_INTERVAL_MS,
  staleThresholdMs: STALE_THRESHOLD_MS,
} as const

// sync health が回復を 1 巡させる時間の上限。createSynqux の stallAfterMs の既定値
const STALL_AFTER_MS = 30_000

/**
 * engine が動く host の通信が、検知されないまま双方向に途絶える。
 * a と b が残り、最後に接続した c が host になる。c を遮断する
 */
const setup = async (throttleMs: number) => {
  const hub = createMemoryHub()
  const options = {
    hostLiveness: HOST_LIVENESS,
    snapshot: { throttleMs },
  }
  const a = createHubClient(hub, options)
  const bTransport = hub.createTransport()
  const bSave = vi.spyOn(bTransport, 'saveSnapshot')
  const b = createClient(bTransport, options)
  const cTransport = hub.createTransport()
  const cRespond = vi.spyOn(cTransport, 'respondRequest')
  const cSave = vi.spyOn(cTransport, 'saveSnapshot')
  const c = createClient(cTransport, options)
  for (const client of [a, b, c]) {
    await client.sync.subscribe({ store: client.store, groupId: GROUP_ID })
    await settle(5)
  }

  a.store.dispatch({ type: 'game/increment', payload: 1 })
  await settle()
  expect(selectIsHost(c.store.getState())).toBe(true)
  expect(c.store.getState().game.count).toBe(1)

  cRespond.mockClear()
  cSave.mockClear()

  return { hub, a, b, c, clients: [a, b, c], bSave, cRespond, cSave }
}

const requestOf = (hub: ReturnType<typeof createMemoryHub>, peerId: string) =>
  hub.inspect.requests(GROUP_ID).filter((r) => r.requestedBy === peerId)

const persisted = (hub: ReturnType<typeof createMemoryHub>) =>
  parseSnapshotPayload(hub.inspect.snapshot(GROUP_ID)!)

/** snapshot restore は result を消すので、比較から外す */
const progress = (game: { count: number; log: string[] }) => ({
  count: game.count,
  log: game.log,
})

/** 間引きが効いていれば、host の保存の回数は裁定の件数より少ない */
const expectThrottled = (
  saves: number,
  adjudications: number,
  throttleMs: number,
): void => {
  if (throttleMs === 0) {
    expect(saves).toBeGreaterThanOrEqual(adjudications)
  } else {
    expect(saves).toBeLessThan(adjudications)
  }
}

describe.each([
  { throttleMs: 0, label: 'snapshot の間引きなし' },
  { throttleMs: 5_000, label: 'snapshot の間引き 5 秒' },
])('host の通信遮断と復帰 ($label)', ({ throttleMs }) => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-12T00:00:00.000Z'))
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('遮断中に他端末が host を降格して裁定を再開し、復帰した host の裁定と snapshot は正史を壊さない', async () => {
    const { hub, a, b, c, clients, cRespond, cSave } = await setup(throttleMs)

    const partition = hub.faults.partition('peer-3')
    a.store.dispatch({ type: 'game/increment', payload: 10 })
    c.store.dispatch({ type: 'game/increment', payload: 100 })
    await settle()

    // 遮断中は誰も裁定できない。c は自分の request を手元だけで適用しない
    expect(a.store.getState().game.count).toBe(1)
    expect(c.store.getState().game.count).toBe(1)
    expect(selectIsHost(c.store.getState())).toBe(true)
    // c は自分の request を裁定して送った。書き込みはサーバーに届いていない
    expect(cRespond).toHaveBeenCalledTimes(1)
    expect(cRespond.mock.calls[0]![1]).toMatchObject({ seq: 2 })
    expect(requestOf(hub, 'peer-3')).toEqual([])

    await vi.advanceTimersByTimeAsync(STALE_THRESHOLD_MS)
    await settle()

    expect(selectIsHost(b.store.getState())).toBe(true)
    b.store.dispatch({ type: 'game/increment', payload: 20 })
    await settle()
    for (const client of [a, b]) {
      expect(client.store.getState().game.count).toBe(31)
    }
    const fenceBeforeHeal = hub.inspect.snapshotFence(GROUP_ID)!

    partition.heal()
    await settle(100)

    // c の古い裁定は着地する。seq 2 は正史で使用済みなので、敗者になる
    await expect(cRespond.mock.results[0]!.value).resolves.toEqual({
      committed: true,
    })
    // c の古い snapshot は fence で棄却される
    expect(cSave).toHaveBeenCalled()
    for (const saved of cSave.mock.results) {
      await expect(saved.value).resolves.toBe(false)
    }

    // c の request は、窓の内側の敗者として現在の host が裁定し直す
    expect(requestOf(hub, 'peer-3')).toMatchObject([
      { seq: 4, responsedBy: 'peer-2' },
    ])
    expect(selectIsHost(c.store.getState())).toBe(false)
    for (const client of clients) {
      expect(client.store.getState().game).toEqual(a.store.getState().game)
      expect(client.store.getState().game.count).toBe(131)
    }
    expect(a.store.getState().game.log).toEqual([
      'increment:1',
      'increment:10',
      'increment:20',
      'increment:100',
    ])
    expect(
      hub.inspect.requests(GROUP_ID).filter((r) => r.seq === undefined),
    ).toEqual([])

    const fence = hub.inspect.snapshotFence(GROUP_ID)!
    expect(fence.ballot).toBeGreaterThanOrEqual(fenceBeforeHeal.ballot)
    expect(fence.appliedSeq).toBeGreaterThan(fenceBeforeHeal.appliedSeq)
    expect(persisted(hub).synced).toEqual(a.store.getState().game)
  })

  it('遮断中の裁定が直近適用窓を超えると、復帰した host の request は救済されないが、host は正史へ追いつく', async () => {
    const { hub, a, b, c, clients, bSave, cRespond, cSave } =
      await setup(throttleMs)

    const partition = hub.faults.partition('peer-3')
    c.store.dispatch({ type: 'game/increment', payload: 1_000 })
    await settle()
    await vi.advanceTimersByTimeAsync(STALE_THRESHOLD_MS)
    await settle()
    expect(selectIsHost(b.store.getState())).toBe(true)

    const during = APPLIED_WINDOW_SIZE + 5
    for (let i = 0; i < during; i += 1) {
      a.store.dispatch({ type: 'game/increment', payload: 1 })
    }
    await settle(100)
    expect(b.store.getState().game.count).toBe(1 + during)
    const fenceBeforeHeal = hub.inspect.snapshotFence(GROUP_ID)!
    expectThrottled(bSave.mock.calls.length, during, throttleMs)

    partition.heal()
    await settle(100)

    // c の古い裁定は着地し、誰も裁定し直さない
    await expect(cRespond.mock.results[0]!.value).resolves.toEqual({
      committed: true,
    })
    expect(requestOf(hub, 'peer-3')).toMatchObject([
      { seq: 2, responsedBy: 'peer-3' },
    ])
    expect(cSave).toHaveBeenCalled()
    for (const saved of cSave.mock.results) {
      await expect(saved.value).resolves.toBe(false)
    }

    // SPEC の既知トレードオフ: 窓より古い敗者は、適用済み扱いで捨てる
    for (const client of clients) {
      expect(client.store.getState().game).toEqual(a.store.getState().game)
      expect(client.store.getState().game.count).toBe(1 + during)
    }

    // 追いついた c は、後続の request を他端末と同じ順序で適用する
    c.store.dispatch({ type: 'game/increment', payload: 7 })
    await settle()
    for (const client of clients) {
      expect(client.store.getState().game).toEqual(a.store.getState().game)
      expect(client.store.getState().game.count).toBe(1 + during + 7)
    }

    const fence = hub.inspect.snapshotFence(GROUP_ID)!
    expect(fence.ballot).toBeGreaterThanOrEqual(fenceBeforeHeal.ballot)
    expect(fence.appliedSeq).toBeGreaterThan(fenceBeforeHeal.appliedSeq)
    expect(persisted(hub).synced).toEqual(a.store.getState().game)
  })

  it('書き込みの結果が先に届く復帰でも、窓の内側の分岐は stallAfterMs 以内に収束する', async () => {
    const { hub, a, b, c, clients } = await setup(throttleMs)

    const partition = hub.faults.partition('peer-3', {
      healOrder: 'results-first',
    })
    a.store.dispatch({ type: 'game/increment', payload: 10 })
    c.store.dispatch({ type: 'game/increment', payload: 100 })
    await settle()
    await vi.advanceTimersByTimeAsync(STALE_THRESHOLD_MS)
    await settle()
    expect(selectIsHost(b.store.getState())).toBe(true)
    b.store.dispatch({ type: 'game/increment', payload: 20 })
    await settle()
    const fenceBeforeHeal = hub.inspect.snapshotFence(GROUP_ID)!

    partition.heal()
    await settle(100)

    // c は ack を受けて自分の裁定を先に適用し、同じ seq の正史を適用できない
    expect(c.store.getState().game.log[1]).toBe('increment:100')
    expect(progress(c.store.getState().game)).not.toEqual(
      progress(a.store.getState().game),
    )
    expect(a.store.getState().game.count).toBe(131)

    // health timer の 1 回ごとに、回復の非同期処理を流す
    for (let elapsed = 0; elapsed < STALL_AFTER_MS; elapsed += 1_000) {
      await vi.advanceTimersByTimeAsync(1_000)
      await settle(20)
    }

    expect(requestOf(hub, 'peer-3')).toMatchObject([
      { seq: 4, responsedBy: 'peer-2' },
    ])
    expect(selectIsHost(c.store.getState())).toBe(false)
    for (const client of clients) {
      expect(progress(client.store.getState().game)).toEqual({
        count: 131,
        log: ['increment:1', 'increment:10', 'increment:20', 'increment:100'],
      })
    }

    const fence = hub.inspect.snapshotFence(GROUP_ID)!
    expect(fence.ballot).toBeGreaterThanOrEqual(fenceBeforeHeal.ballot)
    expect(fence.appliedSeq).toBeGreaterThan(fenceBeforeHeal.appliedSeq)
    expect(persisted(hub).synced).toMatchObject(
      progress(a.store.getState().game),
    )
  })

  it('書き込みの結果が先に届く復帰でも、窓の外側の分岐は復帰の直後に収束する', async () => {
    const { hub, a, b, c, clients, bSave } = await setup(throttleMs)

    const partition = hub.faults.partition('peer-3', {
      healOrder: 'results-first',
    })
    c.store.dispatch({ type: 'game/increment', payload: 1_000 })
    await settle()
    await vi.advanceTimersByTimeAsync(STALE_THRESHOLD_MS)
    await settle()
    expect(selectIsHost(b.store.getState())).toBe(true)

    const during = APPLIED_WINDOW_SIZE + 5
    for (let i = 0; i < during; i += 1) {
      a.store.dispatch({ type: 'game/increment', payload: 1 })
    }
    await settle(100)
    const fenceBeforeHeal = hub.inspect.snapshotFence(GROUP_ID)!
    expectThrottled(bSave.mock.calls.length, during, throttleMs)
    const seenByC = new Set<number>()
    const stopWatching = c.store.subscribe(() =>
      seenByC.add(c.store.getState().game.count),
    )

    partition.heal()
    await settle(100)
    stopWatching()

    // c は ack を受けて、自分の裁定を先に適用した。その後で正史へ戻った
    expect(seenByC).toContain(1 + 1_000)

    // c の裁定は着地するが、窓より古い敗者なので誰も裁定し直さない
    expect(requestOf(hub, 'peer-3')).toMatchObject([
      { seq: 2, responsedBy: 'peer-3' },
    ])
    for (const client of clients) {
      expect(progress(client.store.getState().game)).toEqual(
        progress(a.store.getState().game),
      )
      expect(client.store.getState().game.count).toBe(1 + during)
    }

    // 追いついた c は、後続の request を他端末と同じ順序で適用する
    c.store.dispatch({ type: 'game/increment', payload: 7 })
    await settle()
    for (const client of clients) {
      expect(progress(client.store.getState().game)).toEqual(
        progress(a.store.getState().game),
      )
      expect(client.store.getState().game.count).toBe(1 + during + 7)
    }

    const fence = hub.inspect.snapshotFence(GROUP_ID)!
    expect(fence.ballot).toBeGreaterThanOrEqual(fenceBeforeHeal.ballot)
    expect(fence.appliedSeq).toBeGreaterThanOrEqual(fenceBeforeHeal.appliedSeq)
    expect(persisted(hub).synced).toMatchObject(
      progress(a.store.getState().game),
    )
  })
})

/**
 * 書き込みの結果が先に届く復帰では、降格を知らない旧 host が正史の裁定を
 * 裁定し直す。保存された封筒は、seq が欠けて重なる (#54)。
 * 収束先を決めるのは snapshot なので、正史の snapshot が着地済みかで結果が分かれる
 */
describe('旧 host が正史の裁定を上書きした後の収束', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-12T00:00:00.000Z'))
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  const options = { hostLiveness: HOST_LIVENESS }
  const CANON = {
    count: 131,
    log: ['increment:1', 'increment:10', 'increment:20', 'increment:100'],
  }
  const DIVERGED = {
    count: 111,
    log: ['increment:1', 'increment:100', 'increment:10'],
  }

  /** c を遮断し、b が正史を進めてから、結果が先の順序で c を復帰させる */
  const overwrite = async (holdCanonSnapshot: boolean) => {
    const { hub, a, b, c } = await setup(0)
    const hold = holdCanonSnapshot ? hub.faults.holdSnapshot('peer-2') : null
    const partition = hub.faults.partition('peer-3', {
      healOrder: 'results-first',
    })
    a.store.dispatch({ type: 'game/increment', payload: 10 })
    c.store.dispatch({ type: 'game/increment', payload: 100 })
    await settle()
    await vi.advanceTimersByTimeAsync(STALE_THRESHOLD_MS)
    await settle()
    b.store.dispatch({ type: 'game/increment', payload: 20 })
    await settle()
    // a の +10 は、b が seq 2 で裁定した。これが正史である
    const canonical = requestOf(hub, 'peer-1').find((r) => r.seq === 2)!
    expect(canonical).toMatchObject({ seq: 2, responsedBy: 'peer-2' })

    partition.heal()
    await settle(100)

    // 同じ request の裁定を、旧 host c が seq 3 で書き換えた
    expect(
      hub.inspect.requests(GROUP_ID).find((r) => r.id === canonical.id),
    ).toMatchObject({ seq: 3, responsedBy: 'peer-3' })
    // seq 2 の封筒が無くなり、seq 3 が 2 つになる
    expect(
      hub.inspect
        .requests(GROUP_ID)
        .map((r) => r.seq)
        .sort(),
    ).toEqual([1, 3, 3, 4])
    expect(progress(a.store.getState().game)).toEqual(CANON)
    expect(progress(c.store.getState().game)).toEqual(DIVERGED)

    return { hub, a, b, c, hold }
  }

  /** 後から参加する。初回購読は timer を進めないと完了しない */
  const join = async (hub: ReturnType<typeof createMemoryHub>) => {
    const client = createHubClient(hub, options)
    const subscribed = client.sync.subscribe({
      store: client.store,
      groupId: GROUP_ID,
      role: 'guest',
    })
    await advance(10_000)
    await subscribed
    return client
  }

  const advance = async (ms: number): Promise<void> => {
    for (let elapsed = 0; elapsed < ms; elapsed += 1_000) {
      await vi.advanceTimersByTimeAsync(1_000)
      await settle(20)
    }
  }

  it('正史の snapshot が着地済みなら、後から参加した端末も旧 host も正史へ収束する', async () => {
    const { hub, a, b, c } = await overwrite(false)
    expect(persisted(hub).synced).toMatchObject(CANON)

    const d = await join(hub)
    // 後から参加した端末は、初回購読の完了時点で正史にいる
    expect(progress(d.store.getState().game)).toEqual(CANON)
    await advance(STALL_AFTER_MS)

    for (const client of [a, b, c, d]) {
      expect(progress(client.store.getState().game)).toEqual(CANON)
      expect(selectSyncHealth(client.store.getState()).phase).toBe('ok')
    }
  })

  it('正史の snapshot が遅れると、旧 host の snapshot が先に保存され、旧 host と後から参加した端末は unrecoverable になる', async () => {
    const { hub, a, b, c, hold } = await overwrite(true)
    // 旧 host の分岐した state が、snapshot として保存されている
    expect(persisted(hub).synced).toMatchObject(DIVERGED)

    const d = await join(hub)
    expect(progress(d.store.getState().game)).toEqual(DIVERGED)
    await advance(STALL_AFTER_MS + 10_000)

    // 正史の端末は巻き戻らない。分岐した端末は、検知されて止まる
    for (const client of [a, b]) {
      expect(progress(client.store.getState().game)).toEqual(CANON)
      expect(selectSyncHealth(client.store.getState()).phase).toBe('ok')
    }
    for (const client of [c, d]) {
      expect(progress(client.store.getState().game)).toEqual(DIVERGED)
      expect(selectSyncHealth(client.store.getState()).phase).toBe(
        'unrecoverable',
      )
    }

    // 正史の snapshot が着地する。unrecoverable の端末は、自動では戻らない
    hold!.release()
    await advance(STALL_AFTER_MS)
    expect(persisted(hub).synced).toMatchObject(CANON)
    for (const client of [a, b]) {
      expect(progress(client.store.getState().game)).toEqual(CANON)
    }
    for (const client of [c, d]) {
      expect(progress(client.store.getState().game)).toEqual(DIVERGED)
      expect(selectSyncHealth(client.store.getState()).phase).toBe(
        'unrecoverable',
      )
    }

    // リロードに当たる新しい購読は、正史へ追いつく
    const reloaded = await join(hub)
    expect(progress(reloaded.store.getState().game)).toEqual(CANON)
    expect(selectSyncHealth(reloaded.store.getState()).phase).toBe('ok')
  })
})
