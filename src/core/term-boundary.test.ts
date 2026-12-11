import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMemoryHub } from '../testing/memory-hub.js'
import { selectIsHost } from './selectors.js'
import { createClient, createHubClient, settle } from './test-fixtures.js'
import type { RequestEnvelope, SynquxTransport } from './types.js'

const GROUP_ID = 'group-term-boundary'

type Respond = SynquxTransport['respondRequest']

/**
 * host の任期の境界 (降格と再昇格) をまたぐ裁定 fork の挙動。
 * 前の任期の respond は、新しい任期の採番と書き込みに影響してはいけない
 */
describe('host の任期の境界', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-12T00:00:00.000Z'))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  /**
   * b (host) の respondRequest を request ごとに止められる transport。
   * 止めた呼び出しは hub に届かず、release の時点で CAS の判定を受ける。
   * 送った response は sent に残す
   */
  const arrange = async () => {
    const hub = createMemoryHub()
    const base = hub.createTransport()
    const gates = new Map<RequestEnvelope['id'], Promise<void>>()
    const sent: { id: string; epoch: number; seq: number }[] = []
    const respondRequest: Respond = async (id, patch, expected) => {
      await gates.get(id)
      sent.push({ id, epoch: patch.epoch, seq: patch.seq })
      return base.respondRequest(id, patch, expected)
    }
    const gate = (id: RequestEnvelope['id']) => {
      let release = (): void => undefined
      gates.set(
        id,
        new Promise<void>((resolve) => {
          release = resolve
        }),
      )
      return { release }
    }

    const a = createHubClient(hub)
    const b = createClient({ ...base, respondRequest })
    await a.sync.subscribe({ store: a.store, groupId: GROUP_ID })
    await b.sync.subscribe({ store: b.store, groupId: GROUP_ID })
    await settle(10)
    expect(selectIsHost(b.store.getState())).toBe(true)

    return { hub, a, b, gate, sent }
  }

  it('前の任期の read-back は、新しい任期の seq の発行を取り消さない', async () => {
    const { hub, a, b, gate, sent } = await arrange()

    // b は request 1 を seq 1 で裁定するが、respond は hub に届かない
    const gate1 = gate('000000000001')
    a.store.dispatch({ type: 'game/increment', payload: 1 })
    await settle(5)

    // b が降格し、a が request 1 を裁定する。b は再昇格する
    await b.sync.setRole('guest')
    await settle(10)
    expect(hub.inspect.requests(GROUP_ID)[0]?.seq).toBe(1)
    await b.sync.setRole('player')
    await settle(10)
    expect(selectIsHost(b.store.getState())).toBe(true)

    // 新しい任期の request 2 を seq 2 で発行する。respond は hub に届かない
    const gate2 = gate('000000000002')
    a.store.dispatch({ type: 'game/increment', payload: 10 })
    await settle(5)

    // 前の任期の respond が、いま届く。保存済みの裁定があるので棄却される
    gate1.release()
    await settle(5)

    // request 3 は、発行済みの seq 2 と衝突してはいけない
    a.store.dispatch({ type: 'game/increment', payload: 100 })
    await settle(5)
    gate2.release()
    await settle(30)

    const issued = sent
      .filter((response) => response.id !== '000000000001')
      .map((response) => `${String(response.epoch)}:${String(response.seq)}`)
    expect(new Set(issued).size).toBe(issued.length)
    expect(a.store.getState().game.count).toBe(111)
    expect(b.store.getState().game.count).toBe(111)
    expect(a.store.getState().game.log).toEqual(b.store.getState().game.log)
  })

  it('放棄した裁定をやり直しても、保存済みの裁定を上書きしない', async () => {
    const { hub, a, b } = await arrange()
    // 注入した ack の失敗は console.error へ出る (想定内)
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})

    // a の checkpoint を止める。保存済みの snapshot があると、b は catch-up barrier で
    // 裁定を待つので、この経路を通らない
    hub.faults.holdSnapshot('peer-1')
    // b の裁定は保存されるが、ack と b への変更の配送が失われる
    hub.faults.loseAck('000000000001')
    hub.faults.drop({
      requestId: '000000000001',
      to: 'peer-2',
      event: 'changed',
    })
    a.store.dispatch({ type: 'game/increment', payload: 1 })
    await vi.advanceTimersByTimeAsync(50)
    const stored = hub.inspect.requests(GROUP_ID)[0]!
    expect(stored.seq).toBe(1)
    expect(a.store.getState().game.count).toBe(1)

    // b は降格して裁定を放棄し、別の裁定を挟まずに再昇格する
    await b.sync.setRole('guest')
    await settle(5)
    await b.sync.setRole('player')
    await settle(60)

    // 保存済みの裁定は変わらず、b もその裁定を適用する
    expect(hub.inspect.requests(GROUP_ID)[0]).toEqual(stored)
    expect(b.store.getState().game).toEqual(a.store.getState().game)
    consoleError.mockRestore()
  })

  it('降格の後は、前の任期の裁定を再送しない', async () => {
    const { hub, a, b, sent } = await arrange()
    // 注入した respond の失敗は console.error へ出る (想定内)
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const bId = b.store.getState().synqux.connections.selfId

    // b の 1 回目の respond は失敗する。b は再送を待つ
    hub.faults.failRespond('000000000001', { times: 1 })
    a.store.dispatch({ type: 'game/increment', payload: 1 })
    await vi.advanceTimersByTimeAsync(50)
    expect(sent).toHaveLength(1)

    // 再送の前に b が降格する
    await b.sync.setRole('guest')
    await settle(30)

    // b は、降格の後に前の任期の裁定を送っていない
    expect(sent).toHaveLength(1)
    expect(hub.inspect.requests(GROUP_ID)[0]?.responsedBy).not.toBe(bId)
    expect(a.store.getState().game.count).toBe(1)
    expect(b.store.getState().game.count).toBe(1)
    consoleError.mockRestore()
  })
})
