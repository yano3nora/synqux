import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMemoryHub } from '../testing/memory-hub.js'
import { APPLIED_WINDOW_SIZE } from './ordering.js'
import { selectIsHost } from './selectors.js'
import { parseSnapshotPayload } from './snapshot.js'
import { createClient, createHubClient, settle } from './test-fixtures.js'

const GROUP_ID = 'group-host-partition'
const HEARTBEAT_INTERVAL_MS = 1_000
const STALE_THRESHOLD_MS = 5_000
const HOST_LIVENESS = {
  heartbeatIntervalMs: HEARTBEAT_INTERVAL_MS,
  staleThresholdMs: STALE_THRESHOLD_MS,
} as const

/**
 * engine が動く host の通信が、検知されないまま双方向に途絶える。
 * a と b が残り、最後に接続した c が host になる。c を遮断する
 */
const setup = async () => {
  const hub = createMemoryHub()
  const a = createHubClient(hub, { hostLiveness: HOST_LIVENESS })
  const b = createHubClient(hub, { hostLiveness: HOST_LIVENESS })
  const cTransport = hub.createTransport()
  const cRespond = vi.spyOn(cTransport, 'respondRequest')
  const cSave = vi.spyOn(cTransport, 'saveSnapshot')
  const c = createClient(cTransport, { hostLiveness: HOST_LIVENESS })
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

  return { hub, a, b, c, clients: [a, b, c], cRespond, cSave }
}

const requestOf = (hub: ReturnType<typeof createMemoryHub>, peerId: string) =>
  hub.inspect.requests(GROUP_ID).filter((r) => r.requestedBy === peerId)

const persisted = (hub: ReturnType<typeof createMemoryHub>) =>
  parseSnapshotPayload(hub.inspect.snapshot(GROUP_ID)!)

describe('host の通信遮断と復帰', () => {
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
    const { hub, a, b, c, clients, cRespond, cSave } = await setup()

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
    const { hub, a, b, c, clients, cRespond, cSave } = await setup()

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
})
