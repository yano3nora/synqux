import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMemoryHub } from '../testing/memory-hub.js'
import { selectIsHostSlow } from './selectors.js'
import { createClient, createHubClient, settle } from './test-fixtures.js'

const GROUP_ID = 'group-host-slow'

type Hub = ReturnType<typeof createMemoryHub>

/**
 * host の respond の遅延の通知。host は ack 待ち時間 (ackMs) を測り、
 * しきい値を超えたら presence の slow で全端末へ知らせる。
 * host は最後に subscribe した端末 (a)。ack の遅延は holdAck で作る
 */
describe('host slow', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-12T00:00:00.000Z'))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  /** b (client) を先に、a (host) を後に subscribe する */
  const arrange = async (hub: Hub) => {
    const b = createHubClient(hub)
    const hostTransport = hub.createTransport()
    const updateSelf = vi.spyOn(hostTransport, 'updateSelf')
    const a = createClient(hostTransport)
    await b.sync.subscribe({ store: b.store, groupId: GROUP_ID })
    await a.sync.subscribe({ store: a.store, groupId: GROUP_ID })
    await settle(10)
    return { a, b, updateSelf }
  }

  const peerSlow = (hub: Hub, client: ReturnType<typeof createHubClient>) => {
    const selfId = client.store.getState().synqux.connections.selfId
    return hub.inspect.peers(GROUP_ID).find((peer) => peer.id === selfId)?.slow
  }

  it('ack 待ちがしきい値を超えると、ack の前でも全端末で slow になる', async () => {
    const hub = createMemoryHub()
    const { a, b } = await arrange(hub)
    hub.faults.holdAck('000000000001')

    b.store.dispatch({ type: 'game/increment', payload: 1 })
    await settle(5)

    expect(selectIsHostSlow(a.store.getState())).toBe(false)
    expect(selectIsHostSlow(b.store.getState())).toBe(false)

    await settle(20)

    expect(selectIsHostSlow(a.store.getState())).toBe(true)
    expect(selectIsHostSlow(b.store.getState())).toBe(true)
  })

  it('遅い裁定だけを ackMs 付きで記録し、遅延が収まると 10 秒後に slow を戻す', async () => {
    const hub = createMemoryHub()
    const { a, b, updateSelf } = await arrange(hub)
    const held = hub.faults.holdAck('000000000001')

    b.store.dispatch({ type: 'game/increment', payload: 1 })
    await settle(15)
    expect(hub.inspect.inspections(GROUP_ID)).toHaveLength(0)

    held.release()
    await settle(5)
    b.store.dispatch({ type: 'game/increment', payload: 1 })
    await settle(5)

    const inspections = hub.inspect.inspections(GROUP_ID)
    expect(inspections).toHaveLength(1)
    expect(inspections[0]).toMatchObject({ id: '000000000001', seq: 1 })
    expect(inspections[0]!.ackMs).toBeGreaterThan(1000)
    expect(a.store.getState().game.count).toBe(2)
    expect(b.store.getState().game.count).toBe(2)
    expect(selectIsHostSlow(b.store.getState())).toBe(true)

    await settle(120)

    expect(selectIsHostSlow(a.store.getState())).toBe(false)
    expect(selectIsHostSlow(b.store.getState())).toBe(false)
    // 書くのは切り替わったときだけ (true と false の 2 回)
    expect(updateSelf.mock.calls).toEqual([[{ slow: true }], [{ slow: false }]])
  })

  it('正常な裁定では presence を書かず、記録も残さない', async () => {
    const hub = createMemoryHub()
    const { a, b, updateSelf } = await arrange(hub)

    for (let index = 0; index < 3; index += 1) {
      b.store.dispatch({ type: 'game/increment', payload: 1 })
      await settle(2)
    }
    await settle(30)

    expect(a.store.getState().game.count).toBe(3)
    expect(updateSelf).not.toHaveBeenCalled()
    expect(hub.inspect.inspections(GROUP_ID)).toHaveLength(0)
    expect(selectIsHostSlow(b.store.getState())).toBe(false)
  })

  it('host が替わると新しい host の値を返し、旧 host は自分で slow を戻す', async () => {
    const hub = createMemoryHub()
    const { a, b } = await arrange(hub)
    const held = hub.faults.holdAck('000000000001')
    b.store.dispatch({ type: 'game/increment', payload: 1 })
    await settle(15)
    held.release()
    await settle(20)
    expect(selectIsHostSlow(b.store.getState())).toBe(true)

    // 最後に接続した端末が host になる
    const c = createHubClient(hub)
    const subscribed = c.sync.subscribe({ store: c.store, groupId: GROUP_ID })
    await settle(10)
    await subscribed

    expect(selectIsHostSlow(a.store.getState())).toBe(false)
    expect(selectIsHostSlow(b.store.getState())).toBe(false)
    expect(selectIsHostSlow(c.store.getState())).toBe(false)
    expect(peerSlow(hub, a)).toBe(true)

    await settle(120)

    expect(peerSlow(hub, a)).toBe(false)
  })

  it('あきらめた respond は slow を true のまま残さない', async () => {
    const hub = createMemoryHub()
    const { a, b } = await arrange(hub)
    // 注入した respond の失敗は console.error へ出る (想定内)
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    hub.faults.failRespond('000000000001', {
      times: Number.POSITIVE_INFINITY,
    })

    b.store.dispatch({ type: 'game/increment', payload: 1 })
    await settle(25)
    expect(peerSlow(hub, a)).toBe(true)

    // a は host でなくなり、次の失敗で送信をあきらめる。裁定は c が引き継ぐ
    const c = createHubClient(hub)
    const subscribed = c.sync.subscribe({ store: c.store, groupId: GROUP_ID })
    await settle(10)
    await subscribed
    await settle(30)
    hub.faults.failRespond('000000000001', { times: 0 })
    await settle(200)

    expect(a.store.getState().game.count).toBe(1)
    expect(c.store.getState().game.count).toBe(1)
    // 裁定を commit したのは c である (a は送信をあきらめた)
    expect(hub.inspect.requests(GROUP_ID)[0]?.responsedBy).toBe(
      c.store.getState().synqux.connections.selfId,
    )
    expect(peerSlow(hub, a)).toBe(false)
    expect(peerSlow(hub, c)).not.toBe(true)
    consoleError.mockRestore()
  })

  it('host でなくなった端末は、ack が返らない適用済みの respond を計測から外す', async () => {
    const hub = createMemoryHub()
    const { a, b } = await arrange(hub)
    // ack は最後まで返さない。裁定の書き込みと配送は行われる
    hub.faults.holdAck('000000000001')
    b.store.dispatch({ type: 'game/increment', payload: 1 })
    await settle(25)
    expect(peerSlow(hub, a)).toBe(true)

    const c = createHubClient(hub)
    const subscribed = c.sync.subscribe({ store: c.store, groupId: GROUP_ID })
    await settle(10)
    await subscribed
    await settle(30)

    expect(a.store.getState().game.count).toBe(1)
    expect(peerSlow(hub, a)).toBe(false)
  })

  it('判定の合間に降格と再昇格が起きても、前の任期の ack 待ちを残さない', async () => {
    const hub = createMemoryHub()
    const { a, b } = await arrange(hub)
    // ack は最後まで返さない。裁定の書き込みと配送は行われ、a も適用する
    hub.faults.holdAck('000000000001')
    b.store.dispatch({ type: 'game/increment', payload: 1 })
    await vi.advanceTimersByTimeAsync(300)
    expect(a.store.getState().game.count).toBe(1)

    // health timer の次の判定より前に、guest へ降りて player へ戻る
    await a.sync.setRole('guest')
    await vi.advanceTimersByTimeAsync(100)
    await a.sync.setRole('player')
    await settle(30)

    expect(selectIsHostSlow(b.store.getState())).toBe(false)
    expect(peerSlow(hub, a)).not.toBe(true)
  })

  it('適用窓から消えた裁定の ack 待ちも、降格で計測から外す', async () => {
    const hub = createMemoryHub()
    // このテストは slow の表示ではなく、待ちの一覧の後始末だけを見る
    const b = createHubClient(hub)
    const a = createHubClient(hub)
    await b.sync.subscribe({ store: b.store, groupId: GROUP_ID })
    await a.sync.subscribe({ store: a.store, groupId: GROUP_ID })
    await settle(10)
    // 1 件目の ack は最後まで返さない。適用は進むので、後続の裁定は止まらない
    hub.faults.holdAck('000000000001')
    for (let index = 0; index < 205; index += 1) {
      b.store.dispatch({ type: 'game/increment', payload: 1 })
      await vi.advanceTimersByTimeAsync(20)
    }
    await settle(5)
    expect(a.store.getState().game.count).toBe(205)
    expect(peerSlow(hub, a)).toBe(true)

    await a.sync.setRole('guest')
    await settle(5)
    await a.sync.setRole('player')
    await settle(130)

    expect(peerSlow(hub, a)).toBe(false)
    expect(selectIsHostSlow(b.store.getState())).toBe(false)
  })

  it('presence の書き込みが失敗したら、次の判定で書き直す', async () => {
    const hub = createMemoryHub()
    const b = createHubClient(hub)
    const hostTransport = hub.createTransport()
    const updateSelf = vi
      .spyOn(hostTransport, 'updateSelf')
      .mockRejectedValueOnce(new Error('Injected updateSelf failure'))
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const a = createClient(hostTransport)
    await b.sync.subscribe({ store: b.store, groupId: GROUP_ID })
    await a.sync.subscribe({ store: a.store, groupId: GROUP_ID })
    await settle(10)
    hub.faults.holdAck('000000000001')

    b.store.dispatch({ type: 'game/increment', payload: 1 })
    await settle(40)

    expect(updateSelf.mock.calls).toEqual([[{ slow: true }], [{ slow: true }]])
    expect(selectIsHostSlow(b.store.getState())).toBe(true)
    expect(consoleError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Injected updateSelf failure' }),
    )
    consoleError.mockRestore()
  })

  it('slowThresholdMs でしきい値を変えられる', async () => {
    const hub = createMemoryHub()
    const b = createHubClient(hub)
    const a = createHubClient(hub, { slowThresholdMs: 5000 })
    await b.sync.subscribe({ store: b.store, groupId: GROUP_ID })
    await a.sync.subscribe({ store: a.store, groupId: GROUP_ID })
    await settle(10)
    const held = hub.faults.holdAck('000000000001')

    b.store.dispatch({ type: 'game/increment', payload: 1 })
    await settle(30)
    held.release()
    await settle(5)

    expect(selectIsHostSlow(b.store.getState())).toBe(false)
    expect(hub.inspect.inspections(GROUP_ID)).toHaveLength(0)
  })

  it('slowThresholdMs の範囲外は生成時に throw する', () => {
    const hub = createMemoryHub()

    expect(() => createHubClient(hub, { slowThresholdMs: -1 })).toThrow(
      /slowThresholdMs/,
    )
    expect(() => createHubClient(hub, { slowThresholdMs: Number.NaN })).toThrow(
      /slowThresholdMs/,
    )
  })

  it('standalone では計測せず、slow は false のままである', async () => {
    const hub = createMemoryHub()
    const transport = hub.createTransport()
    const updateSelf = vi.spyOn(transport, 'updateSelf')
    const solo = createClient(transport, { mode: 'standalone' })
    await solo.sync.subscribe({ store: solo.store, groupId: GROUP_ID })

    solo.store.dispatch({ type: 'game/increment', payload: 1 })
    await settle(30)

    expect(solo.store.getState().game.count).toBe(1)
    expect(updateSelf).not.toHaveBeenCalled()
    expect(selectIsHostSlow(solo.store.getState())).toBe(false)
  })
})
