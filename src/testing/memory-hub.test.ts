import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  SYNQUX_SCHEMA_VERSION,
  type Peer,
  type RequestEnvelope,
  type SynquxTransport,
} from '../core/types.js'
import { createMemoryHub } from './memory-hub.js'

const GROUP_ID = 'group-a'

const flushDeliveries = async (times = 10): Promise<void> => {
  for (let index = 0; index < times; index += 1) {
    await vi.runOnlyPendingTimersAsync()
  }
}

const createEnvelope = (params: {
  groupId?: string
  requestedBy: Peer['id']
  type?: string
}): Omit<RequestEnvelope, 'id'> => ({
  v: SYNQUX_SCHEMA_VERSION,
  groupId: params.groupId ?? GROUP_ID,
  action: { type: params.type ?? 'game/action' },
  requested: Date.now(),
  requestedBy: params.requestedBy,
})

const connectTwo = async (): Promise<{
  hub: ReturnType<typeof createMemoryHub>
  a: SynquxTransport
  b: SynquxTransport
  aId: Peer['id']
  bId: Peer['id']
}> => {
  const hub = createMemoryHub()
  const a = hub.createTransport()
  const b = hub.createTransport()
  const { selfId: aId } = await a.connect({ groupId: GROUP_ID, label: 'a' })
  const { selfId: bId } = await b.connect({ groupId: GROUP_ID, label: 'b' })

  return { hub, a, b, aId, bId }
}

describe('createMemoryHub', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-07-05T00:00:00.000Z'))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('updateSelf は presence を in-place 更新して全端末へ onChanged を配送する', async () => {
    const { hub, a, b, aId } = await connectTwo()
    const changedA: Peer[] = []
    const changedB: Peer[] = []
    const before = hub.inspect.peers(GROUP_ID).find((peer) => peer.id === aId)!

    a.subscribePeers({
      onAdded: () => undefined,
      onChanged: (peer) => changedA.push(peer),
      onRemoved: () => undefined,
    })
    b.subscribePeers({
      onAdded: () => undefined,
      onChanged: (peer) => changedB.push(peer),
      onRemoved: () => undefined,
    })

    await a.updateSelf({ role: 'guest' })
    await flushDeliveries()

    const expected = { ...before, role: 'guest' as const }
    expect(changedA).toEqual([expected])
    expect(changedB).toEqual([expected])
    expect(hub.inspect.peers(GROUP_ID)).toContainEqual(expected)
  })

  it('updateSelf は patch に無い属性を変えない (契約 9)', async () => {
    const { hub, a, aId } = await connectTwo()
    const self = () =>
      hub.inspect.peers(GROUP_ID).find((peer) => peer.id === aId)!

    await a.updateSelf({ role: 'guest' })
    await a.updateSelf({ slow: true })
    expect(self()).toMatchObject({ role: 'guest', slow: true })

    await a.updateSelf({ role: 'player' })
    expect(self()).toMatchObject({ role: 'player', slow: true })

    await a.updateSelf({ slow: false })
    expect(self()).toMatchObject({ role: 'player', slow: false })
  })

  it('基本フロー: pushRequest と respondRequest を全端末へ非同期配送する', async () => {
    const { a, b, aId } = await connectTwo()
    const addedA: RequestEnvelope[] = []
    const addedB: RequestEnvelope[] = []
    const changedA: RequestEnvelope[] = []
    const changedB: RequestEnvelope[] = []

    a.subscribeRequests(
      {},
      {
        onAdded: (envelope) => addedA.push(envelope),
        onChanged: (envelope) => changedA.push(envelope),
      },
    )
    b.subscribeRequests(
      {},
      {
        onAdded: (envelope) => addedB.push(envelope),
        onChanged: (envelope) => changedB.push(envelope),
      },
    )

    const { id } = await a.pushRequest(createEnvelope({ requestedBy: aId }))
    expect(addedA).toEqual([])

    await flushDeliveries()
    expect(addedA).toHaveLength(1)
    expect(addedB).toHaveLength(1)
    expect(addedA[0]).toEqual(addedB[0])
    expect(addedA[0]?.id).toBe(id)

    const response = a.respondRequest(
      id,
      {
        ballot: 1,
        seq: 1,
        responsedBy: aId,
        responsed: 1,
        result: '{"type":"success"}',
      },
      null,
    )
    await flushDeliveries()
    await response

    expect(changedA).toHaveLength(1)
    expect(changedB).toHaveLength(1)
    expect(changedA[0]).toMatchObject({
      id,
      ballot: 1,
      seq: 1,
      responsedBy: aId,
      responsed: 1,
      result: '{"type":"success"}',
    })
    expect(changedB[0]).toEqual(changedA[0])
  })

  it('id 採番: 連続 push の id は挿入順で辞書順単調 (transport 契約 1)', async () => {
    const { a, aId } = await connectTwo()

    const first = await a.pushRequest(
      createEnvelope({ requestedBy: aId, type: 'first' }),
    )
    const second = await a.pushRequest(
      createEnvelope({ requestedBy: aId, type: 'second' }),
    )
    const third = await a.pushRequest(
      createEnvelope({ requestedBy: aId, type: 'third' }),
    )
    await flushDeliveries()

    expect([first.id, second.id, third.id]).toEqual(
      [first.id, second.id, third.id].sort((left, right) =>
        left.localeCompare(right),
      ),
    )
  })

  it('after 指定の購読: 対象既存 request だけを id 順で配送する', async () => {
    const { a, b, aId } = await connectTwo()
    const first = await a.pushRequest(
      createEnvelope({ requestedBy: aId, type: 'first' }),
    )
    const second = await a.pushRequest(
      createEnvelope({ requestedBy: aId, type: 'second' }),
    )
    const third = await a.pushRequest(
      createEnvelope({ requestedBy: aId, type: 'third' }),
    )
    await flushDeliveries()

    const received: string[] = []
    b.subscribeRequests(
      { after: first.id },
      {
        onAdded: (envelope) => received.push(envelope.id),
        onChanged: () => undefined,
      },
    )
    await flushDeliveries()

    expect(received).toEqual([second.id, third.id])
  })

  it('responsedBy 付き既存 request も restore 模擬として onAdded で届く', async () => {
    const { a, b, aId } = await connectTwo()
    const { id } = await a.pushRequest(createEnvelope({ requestedBy: aId }))
    const response = a.respondRequest(
      id,
      {
        ballot: 1,
        seq: 1,
        responsedBy: aId,
        responsed: 1,
        result: '{"ok":true}',
      },
      null,
    )
    await flushDeliveries()
    await response

    const added: RequestEnvelope[] = []
    const changed: RequestEnvelope[] = []
    b.subscribeRequests(
      {},
      {
        onAdded: (envelope) => added.push(envelope),
        onChanged: (envelope) => changed.push(envelope),
      },
    )
    await flushDeliveries()

    expect(added).toHaveLength(1)
    expect(added[0]).toMatchObject({
      id,
      responsedBy: aId,
      responsed: 1,
      result: '{"ok":true}',
    })
    expect(changed).toEqual([])
  })

  it('faults.duplicate: 対象端末の対象イベントだけを 2 回届ける', async () => {
    const { hub, a, b, aId, bId } = await connectTwo()
    const addedA: string[] = []
    const addedB: string[] = []
    const changedA: string[] = []
    const changedB: string[] = []
    a.subscribeRequests(
      {},
      {
        onAdded: (envelope) => addedA.push(envelope.id),
        onChanged: (envelope) => changedA.push(envelope.id),
      },
    )
    b.subscribeRequests(
      {},
      {
        onAdded: (envelope) => addedB.push(envelope.id),
        onChanged: (envelope) => changedB.push(envelope.id),
      },
    )

    const expectedId = '000000000001'
    hub.faults.duplicate({ requestId: expectedId, to: bId, event: 'changed' })
    const { id } = await a.pushRequest(createEnvelope({ requestedBy: aId }))
    const response = a.respondRequest(
      id,
      {
        ballot: 1,
        seq: 1,
        responsedBy: aId,
        responsed: 1,
        result: '{"ok":true}',
      },
      null,
    )
    await flushDeliveries()
    await response

    expect(addedA).toEqual([id])
    expect(addedB).toEqual([id])
    expect(changedA).toEqual([id])
    expect(changedB).toEqual([id, id])
  })

  it('faults.drop: to 省略時は 1 fan-out の全端末配送を破棄する', async () => {
    const { hub, a, b, aId } = await connectTwo()
    const c = hub.createTransport()
    await c.connect({ groupId: GROUP_ID, label: 'c' })
    const received = [a, b, c].map(() => [] as string[])

    for (const [index, transport] of [a, b, c].entries()) {
      transport.subscribeRequests(
        {},
        {
          onAdded: (envelope) => received[index]!.push(envelope.action.type),
          onChanged: () => undefined,
        },
      )
    }

    hub.faults.drop({ requestId: '000000000001', event: 'added' })
    await a.pushRequest(createEnvelope({ requestedBy: aId, type: 'dropped' }))
    await flushDeliveries()
    expect(received).toEqual([[], [], []])

    await a.pushRequest(createEnvelope({ requestedBy: aId, type: 'delivered' }))
    await flushDeliveries()
    expect(received).toEqual([['delivered'], ['delivered'], ['delivered']])
  })

  it('faults.duplicate: to 省略時は 1 fan-out を全端末へ 2 回ずつ届ける', async () => {
    const { hub, a, b, aId } = await connectTwo()
    const c = hub.createTransport()
    await c.connect({ groupId: GROUP_ID, label: 'c' })
    const received = [a, b, c].map(() => [] as string[])

    for (const [index, transport] of [a, b, c].entries()) {
      transport.subscribeRequests(
        {},
        {
          onAdded: (envelope) => received[index]!.push(envelope.action.type),
          onChanged: () => undefined,
        },
      )
    }

    hub.faults.duplicate({ requestId: '000000000001', event: 'added' })
    await a.pushRequest(
      createEnvelope({ requestedBy: aId, type: 'duplicated' }),
    )
    await flushDeliveries()
    expect(received).toEqual([
      ['duplicated', 'duplicated'],
      ['duplicated', 'duplicated'],
      ['duplicated', 'duplicated'],
    ])

    await a.pushRequest(createEnvelope({ requestedBy: aId, type: 'once' }))
    await flushDeliveries()
    expect(received).toEqual([
      ['duplicated', 'duplicated', 'once'],
      ['duplicated', 'duplicated', 'once'],
      ['duplicated', 'duplicated', 'once'],
    ])
  })

  it('faults.drop: to 指定時は指定端末だけを破棄し、他端末へは届ける', async () => {
    const { hub, a, b, aId, bId } = await connectTwo()
    const c = hub.createTransport()
    await c.connect({ groupId: GROUP_ID, label: 'c' })
    const received = [a, b, c].map(() => [] as string[])

    for (const [index, transport] of [a, b, c].entries()) {
      transport.subscribeRequests(
        {},
        {
          onAdded: (envelope) => received[index]!.push(envelope.id),
          onChanged: () => undefined,
        },
      )
    }

    hub.faults.drop({
      requestId: '000000000001',
      to: bId,
      event: 'added',
    })
    const { id } = await a.pushRequest(createEnvelope({ requestedBy: aId }))
    await flushDeliveries()

    expect(received).toEqual([[id], [], [id]])
  })

  it('faults.delay → release: 保留を後で元の順序のまま解放し、順序入れ替えを作れる', async () => {
    const { hub, a, b, aId, bId } = await connectTwo()
    const receivedB: string[] = []
    b.subscribeRequests(
      {},
      {
        onAdded: (envelope) => receivedB.push(envelope.action.type),
        onChanged: () => undefined,
      },
    )

    const delay = hub.faults.delay({
      requestId: '000000000001',
      to: bId,
      event: 'added',
    })
    const first = await a.pushRequest(
      createEnvelope({ requestedBy: aId, type: 'first' }),
    )
    const second = await a.pushRequest(
      createEnvelope({ requestedBy: aId, type: 'second' }),
    )
    await flushDeliveries()

    expect(receivedB).toEqual(['second'])

    delay.release()
    await flushDeliveries()

    expect(second.id > first.id).toBe(true)
    expect(receivedB).toEqual(['second', 'first'])
  })

  it('faults.drop: 対象配送 1 回だけを破棄し、以後の配送は正常に戻す', async () => {
    const { hub, a, b, aId, bId } = await connectTwo()
    const receivedB: string[] = []
    b.subscribeRequests(
      {},
      {
        onAdded: (envelope) => receivedB.push(envelope.action.type),
        onChanged: () => undefined,
      },
    )

    hub.faults.drop({ requestId: '000000000001', to: bId, event: 'added' })
    await a.pushRequest(createEnvelope({ requestedBy: aId, type: 'dropped' }))
    await flushDeliveries()
    expect(receivedB).toEqual([])

    await a.pushRequest(createEnvelope({ requestedBy: aId, type: 'delivered' }))
    await flushDeliveries()
    expect(receivedB).toEqual(['delivered'])
  })

  it('faults.holdAck: ack は release まで pending のまま、onChanged local echo は先に届く', async () => {
    const { hub, a, aId } = await connectTwo()
    const changed: string[] = []
    a.subscribeRequests(
      {},
      {
        onAdded: () => undefined,
        onChanged: (envelope) => changed.push(envelope.id),
      },
    )

    const { id } = await a.pushRequest(createEnvelope({ requestedBy: aId }))
    const hold = hub.faults.holdAck(id)
    let resolved = false
    const response = a
      .respondRequest(
        id,
        {
          ballot: 1,
          seq: 1,
          responsedBy: aId,
          responsed: 1,
          result: '{"ok":true}',
        },
        null,
      )
      .then(() => {
        resolved = true
      })

    await flushDeliveries()
    expect(changed).toEqual([id])
    expect(resolved).toBe(false)

    hold.release()
    await response
    expect(resolved).toBe(true)
  })

  it('faults.failRespond: 指定回数は commit・配送せず reject し、以後は正常に戻す', async () => {
    const { hub, a, aId } = await connectTwo()
    const changed: RequestEnvelope[] = []
    a.subscribeRequests(
      {},
      {
        onAdded: () => undefined,
        onChanged: (envelope) => changed.push(envelope),
      },
    )
    const { id } = await a.pushRequest(createEnvelope({ requestedBy: aId }))
    const patch = {
      ballot: 1,
      seq: 1,
      responsedBy: aId,
      responsed: 1,
      result: '{"type":"success"}',
    }
    hub.faults.failRespond(id, { times: 2 })

    await expect(a.respondRequest(id, patch, null)).rejects.toThrow(
      'Injected respondRequest failure',
    )
    await expect(a.respondRequest(id, patch, null)).rejects.toThrow(
      'Injected respondRequest failure',
    )
    expect(hub.inspect.requests(GROUP_ID)[0]).not.toHaveProperty('seq')
    await flushDeliveries()
    expect(changed).toEqual([])

    const response = a.respondRequest(id, patch, null)
    await flushDeliveries()
    await response
    expect(hub.inspect.requests(GROUP_ID)[0]).toMatchObject(patch)
    expect(changed).toHaveLength(1)
  })

  it('faults.loseAck: 1 回だけ commit・配送後に reject し、以後は正常に戻す', async () => {
    const { hub, a, aId } = await connectTwo()
    const changed: RequestEnvelope[] = []
    a.subscribeRequests(
      {},
      {
        onAdded: () => undefined,
        onChanged: (envelope) => changed.push(envelope),
      },
    )
    const { id } = await a.pushRequest(createEnvelope({ requestedBy: aId }))
    const patch = {
      ballot: 1,
      seq: 1,
      responsedBy: aId,
      responsed: 1,
      result: '{"type":"success"}',
    }
    hub.faults.loseAck(id)

    await expect(a.respondRequest(id, patch, null)).rejects.toThrow(
      'Injected respondRequest ack loss',
    )
    await flushDeliveries()
    expect(hub.inspect.requests(GROUP_ID)[0]).toMatchObject(patch)
    expect(changed).toHaveLength(1)

    const response = a.respondRequest(id, patch, null)
    await flushDeliveries()
    await response
    expect(changed).toHaveLength(2)
  })

  it('faults.failSnapshot: 指定回数は commit せず reject し、以後は正常に戻す', async () => {
    const { hub, a } = await connectTwo()
    hub.faults.failSnapshot({ times: 2 })

    await expect(
      a.saveSnapshot('snapshot', 'first', { ballot: 1, appliedSeq: 1 }),
    ).rejects.toThrow('Injected saveSnapshot failure')
    await expect(
      a.saveSnapshot('snapshot', 'second', { ballot: 1, appliedSeq: 2 }),
    ).rejects.toThrow('Injected saveSnapshot failure')
    expect(hub.inspect.snapshot('snapshot')).toBeNull()

    await expect(
      a.saveSnapshot('snapshot', 'third', { ballot: 1, appliedSeq: 3 }),
    ).resolves.toBe(true)
    expect(hub.inspect.snapshot('snapshot')).toBe('third')
  })

  it('saveSnapshot: (ballot, appliedSeq) fence の後退を棄却し、同値と前進を受理する', async () => {
    const { hub, a } = await connectTwo()

    await expect(
      a.saveSnapshot('snapshot', 'baseline', { ballot: 2, appliedSeq: 3 }),
    ).resolves.toBe(true)
    await expect(
      a.saveSnapshot('snapshot', 'lower-ballot', {
        ballot: 1,
        appliedSeq: 999,
      }),
    ).resolves.toBe(false)
    await expect(
      a.saveSnapshot('snapshot', 'lower-seq', { ballot: 2, appliedSeq: 2 }),
    ).resolves.toBe(false)
    expect(hub.inspect.snapshot('snapshot')).toBe('baseline')

    await expect(
      a.saveSnapshot('snapshot', 'equal', { ballot: 2, appliedSeq: 3 }),
    ).resolves.toBe(true)
    expect(hub.inspect.snapshot('snapshot')).toBe('equal')

    await expect(
      a.saveSnapshot('snapshot', 'forward-seq', {
        ballot: 2,
        appliedSeq: 4,
      }),
    ).resolves.toBe(true)
    await expect(
      a.saveSnapshot('snapshot', 'forward-ballot', {
        ballot: 3,
        appliedSeq: 0,
      }),
    ).resolves.toBe(true)
    expect(hub.inspect.snapshot('snapshot')).toBe('forward-ballot')
  })

  it('faults.holdSnapshot: 書き込みを保留順に解放し、端末のプロセス死後も着地させる', async () => {
    const { hub, a, aId } = await connectTwo()
    const hold = hub.faults.holdSnapshot(aId)
    const resolved: string[] = []

    const first = a.saveSnapshot('snapshot', 'first', {
      ballot: 1,
      appliedSeq: 1,
    })
    const second = a.saveSnapshot('snapshot', 'second', {
      ballot: 1,
      appliedSeq: 2,
    })
    void Promise.resolve(first).then(() => resolved.push('first'))
    void Promise.resolve(second).then(() => resolved.push('second'))
    await Promise.resolve()

    expect(resolved).toEqual([])
    expect(hub.inspect.snapshot('snapshot')).toBeNull()

    hub.faults.disconnect(aId)
    hold.release()

    await expect(first).resolves.toBe(true)
    await expect(second).resolves.toBe(true)
    expect(resolved).toEqual(['first', 'second'])
    expect(hub.inspect.snapshot('snapshot')).toBe('second')
  })

  it('faults.partition: 遮断中は配送と書き込みを止め、heal で溜めた配送、書き込みの配送、ack の順に流す', async () => {
    const { hub, a, b, aId, bId } = await connectTwo()
    const events: string[] = []
    a.subscribeRequests(
      {},
      {
        onAdded: (request) => events.push(`added:${request.requestedBy}`),
        onChanged: (request) =>
          events.push(`changed:${String(request.responsedBy)}`),
      },
    )
    const peerChanges: Peer[] = []
    a.subscribePeers({
      onAdded: () => undefined,
      onChanged: (peer) => peerChanges.push(peer),
      onRemoved: () => undefined,
    })
    await flushDeliveries()

    const partition = hub.faults.partition(aId)

    // 他端末の書き込みは着地するが、遮断中の端末へは届かない
    const { id: fromB } = await b.pushRequest(
      createEnvelope({ requestedBy: bId }),
    )
    await b.demotePeer(aId)
    await flushDeliveries()
    expect(events).toEqual([])
    expect(peerChanges).toEqual([])

    // 遮断中の端末の push は、自端末へだけ届く。サーバーには着地しない
    const pushed = a.pushRequest(createEnvelope({ requestedBy: aId }))
    const heartbeat = a.heartbeat()
    void pushed.then(() => events.push('push-ack'))
    await flushDeliveries()
    expect(events).toEqual([`added:${aId}`])
    expect(hub.inspect.requests(GROUP_ID).map((r) => r.id)).toEqual([fromB])
    expect(
      hub.inspect.peers(GROUP_ID).find((peer) => peer.id === aId)?.lastSeenAt,
    ).toBeUndefined()

    const responded = a.respondRequest(
      fromB,
      { ballot: 1, seq: 1, responsedBy: aId, responsed: 1, result: null },
      null,
    )
    void responded.then(() => events.push('respond-ack'))
    // serverNow は遮断中も答える
    await expect(a.serverNow()).resolves.toBe(Date.now())

    const healedAt = Date.now()
    partition.heal()
    await flushDeliveries()

    await expect(heartbeat).resolves.toBeUndefined()
    await expect(responded).resolves.toEqual({ committed: true })
    expect(events).toEqual([
      `added:${aId}`,
      `added:${bId}`,
      `changed:${aId}`,
      'push-ack',
      'respond-ack',
    ])
    expect(peerChanges.map((peer) => peer.role)).toEqual(['guest', 'guest'])
    // heartbeat の時刻は、着地した時のサーバー時刻になる
    expect(peerChanges[1]?.lastSeenAt).toBe(healedAt)
    expect(hub.inspect.requests(GROUP_ID)).toHaveLength(2)

    // heal の後は通常の配送へ戻る
    await b.pushRequest(createEnvelope({ requestedBy: bId }))
    await flushDeliveries()
    expect(events.at(-1)).toBe(`added:${bId}`)
  })

  it("faults.partition: healOrder 'results-first' は、書き込みの結果を溜めた配送より先に返す", async () => {
    const { hub, a, b, aId, bId } = await connectTwo()
    const events: string[] = []
    a.subscribeRequests(
      {},
      {
        onAdded: (request) => events.push(`added:${request.requestedBy}`),
        onChanged: (request) =>
          events.push(`changed:${String(request.responsedBy)}`),
      },
    )
    await flushDeliveries()

    const partition = hub.faults.partition(aId, { healOrder: 'results-first' })
    const { id: fromB } = await b.pushRequest(
      createEnvelope({ requestedBy: bId }),
    )
    const responded = a.respondRequest(
      fromB,
      { ballot: 1, seq: 1, responsedBy: aId, responsed: 1, result: null },
      null,
    )
    void responded.then(() => events.push('respond-ack'))
    await flushDeliveries()
    expect(events).toEqual([])

    partition.heal()
    await flushDeliveries()

    await expect(responded).resolves.toEqual({ committed: true })
    expect(events).toEqual(['respond-ack', `added:${bId}`, `changed:${aId}`])
  })

  it("faults.partition: healOrder 'results-first' の復帰中に再遮断しても、溜めた配送は順序を保って届く", async () => {
    const { hub, a, b, aId, bId } = await connectTwo()
    const events: string[] = []
    a.subscribeRequests(
      {},
      {
        onAdded: (request) => {
          events.push(`added:${request.id}`)
        },
        onChanged: () => undefined,
      },
    )
    await flushDeliveries()

    const first = hub.faults.partition(aId, { healOrder: 'results-first' })
    const { id: one } = await b.pushRequest(
      createEnvelope({ requestedBy: bId }),
    )
    first.heal()
    // 溜めた配送が流れる前に、もう一度遮断する
    const second = hub.faults.partition(aId)
    const { id: two } = await b.pushRequest(
      createEnvelope({ requestedBy: bId }),
    )
    await flushDeliveries()
    expect(events).toEqual([])

    second.heal()
    await flushDeliveries()
    expect(events).toEqual([`added:${one}`, `added:${two}`])
  })

  it('faults.partition: heal の直後の書き込みは、保留した書き込みを追い越さない', async () => {
    const { hub, a, aId } = await connectTwo()
    const partition = hub.faults.partition(aId)

    void a.updateSelf({ role: 'guest' })
    partition.heal()
    void a.updateSelf({ role: 'player' })

    expect(
      hub.inspect.peers(GROUP_ID).find((peer) => peer.id === aId)?.role,
    ).toBe('player')
  })

  it('faults.partition: プロセス死した端末の保留した書き込みは、heal しても着地しない', async () => {
    const { hub, a, aId } = await connectTwo()
    const partition = hub.faults.partition(aId)

    void a.pushRequest(createEnvelope({ requestedBy: aId }))
    hub.faults.disconnect(aId)
    partition.heal()
    await flushDeliveries()

    expect(hub.inspect.requests(GROUP_ID)).toEqual([])
  })

  it('respondRequest: expected と保存済み response の不一致を書かずに棄却し、現在値を返す (契約 18)', async () => {
    const { hub, a, b, aId, bId } = await connectTwo()
    const changed: RequestEnvelope[] = []
    b.subscribeRequests(
      {},
      {
        onAdded: () => undefined,
        onChanged: (envelope) => changed.push(envelope),
      },
    )
    const { id } = await a.pushRequest(createEnvelope({ requestedBy: aId }))

    const first = a.respondRequest(
      id,
      { ballot: 1, seq: 1, responsedBy: aId, responsed: 1, result: null },
      null,
    )
    await flushDeliveries()
    await expect(first).resolves.toEqual({ committed: true })
    expect(changed).toHaveLength(1)

    // 未裁定として観測した別 host の裁定は棄却され、changed も配送されない
    const stale = b.respondRequest(
      id,
      { ballot: 2, seq: 1, responsedBy: bId, responsed: 2, result: null },
      null,
    )
    await flushDeliveries()
    await expect(stale).resolves.toMatchObject({
      committed: false,
      current: { id, ballot: 1, seq: 1, responsedBy: aId },
    })
    expect(hub.inspect.requests(GROUP_ID)[0]?.responsedBy).toBe(aId)
    expect(changed).toHaveLength(1)

    // 同一 (ballot, seq, responsedBy) の再送は冪等に受理する (ADR-0010 Decision 2)
    const resend = a.respondRequest(
      id,
      { ballot: 1, seq: 1, responsedBy: aId, responsed: 1, result: null },
      null,
    )
    await flushDeliveries()
    await expect(resend).resolves.toEqual({ committed: true })

    // 観測済みの旧 response を expected に渡す敗者の再裁定は受理する
    const readjudicated = b.respondRequest(
      id,
      { ballot: 2, seq: 2, responsedBy: bId, responsed: 3, result: null },
      { ballot: 1, seq: 1 },
    )
    await flushDeliveries()
    await expect(readjudicated).resolves.toEqual({ committed: true })
    expect(hub.inspect.requests(GROUP_ID)[0]).toMatchObject({
      ballot: 2,
      seq: 2,
      responsedBy: bId,
    })
  })

  it('respondRequest の result: null は RTDB の update 同様に既存 result を除去する', async () => {
    const { hub, a, aId, bId } = await connectTwo()
    const { id } = await a.pushRequest(createEnvelope({ requestedBy: aId }))
    const first = a.respondRequest(
      id,
      {
        ballot: 1,
        seq: 1,
        responsedBy: aId,
        responsed: 1,
        result: '{"ok":true}',
      },
      null,
    )
    await flushDeliveries()
    await first

    // 敗者の再裁定 (観測済みの旧 response を expected に渡す) で result なしに
    // 応答し直すケースの模擬
    const second = a.respondRequest(
      id,
      {
        ballot: 2,
        seq: 1,
        responsedBy: bId,
        responsed: 1,
        result: null,
      },
      { ballot: 1, seq: 1 },
    )
    await flushDeliveries()
    await second

    expect(hub.inspect.requests(GROUP_ID)[0]).not.toHaveProperty('result')
    expect(hub.inspect.requests(GROUP_ID)[0]?.responsedBy).toBe(bId)
  })

  it('pruneRequests: seq が閾値未満の裁定済み request だけを冪等に削除する', async () => {
    const { hub, a, aId } = await connectTwo()
    const first = await a.pushRequest(
      createEnvelope({ requestedBy: aId, type: 'old' }),
    )
    const second = await a.pushRequest(
      createEnvelope({ requestedBy: aId, type: 'kept' }),
    )
    const pending = await a.pushRequest(
      createEnvelope({ requestedBy: aId, type: 'pending' }),
    )

    const firstResponse = a.respondRequest(
      first.id,
      {
        ballot: 1,
        seq: 1,
        responsedBy: aId,
        responsed: 1,
        result: null,
      },
      null,
    )
    const secondResponse = a.respondRequest(
      second.id,
      {
        ballot: 1,
        seq: 3,
        responsedBy: aId,
        responsed: 1,
        result: null,
      },
      null,
    )
    await flushDeliveries()
    await Promise.all([firstResponse, secondResponse])

    await a.pruneRequests!(3)
    expect(hub.inspect.requests(GROUP_ID).map(({ id }) => id)).toEqual([
      second.id,
      pending.id,
    ])

    // 同一・後退した閾値の再実行でも、未裁定 request や残存分を巻き込まない。
    await a.pruneRequests!(3)
    await a.pruneRequests!(2)
    expect(hub.inspect.requests(GROUP_ID).map(({ id }) => id)).toEqual([
      second.id,
      pending.id,
    ])
  })

  it('faults.disconnect / disconnect(): 全端末に onRemoved が届き、unsubscribe 後は届かない', async () => {
    const { hub, a, b, aId, bId } = await connectTwo()
    const removedA: string[] = []
    const removedB: string[] = []
    const unsubscribeA = a.subscribePeers({
      onAdded: () => undefined,
      onChanged: () => undefined,
      onRemoved: (peer) => removedA.push(peer.id),
    })
    b.subscribePeers({
      onAdded: () => undefined,
      onChanged: () => undefined,
      onRemoved: (peer) => removedB.push(peer.id),
    })
    await flushDeliveries()

    hub.faults.disconnect(bId)
    await flushDeliveries()
    expect(removedA).toEqual([bId])
    expect(removedB).toEqual([bId])

    unsubscribeA()
    await a.disconnect()
    await flushDeliveries()
    expect(removedA).toEqual([bId])
    expect(removedB).toEqual([bId, aId])
  })

  it('受信側が envelope を破壊しても hub の inspect 結果を汚染しない', async () => {
    const { hub, a, aId } = await connectTwo()
    a.subscribeRequests(
      {},
      {
        onAdded: (envelope) => {
          envelope.action.type = 'mutated'
        },
        onChanged: () => undefined,
      },
    )

    const { id } = await a.pushRequest(
      createEnvelope({ requestedBy: aId, type: 'original' }),
    )
    await flushDeliveries()

    expect(hub.inspect.requests(GROUP_ID)).toMatchObject([
      { id, action: { type: 'original' } },
    ])
    const inspected = hub.inspect.requests(GROUP_ID)
    inspected[0]!.action.type = 'mutated-again'
    expect(hub.inspect.requests(GROUP_ID)[0]?.action.type).toBe('original')
  })

  it('connect 前のメソッド呼び出しは throw するが serverNow は呼べる', async () => {
    const hub = createMemoryHub()
    const transport = hub.createTransport()

    await expect(transport.serverNow()).resolves.toBe(Date.now())
    await expect(transport.disconnect()).rejects.toThrow('not connected')
    expect(() =>
      transport.subscribePeers({
        onAdded: () => undefined,
        onChanged: () => undefined,
        onRemoved: () => undefined,
      }),
    ).toThrow('not connected')
    await expect(
      transport.pushRequest(createEnvelope({ requestedBy: 'peer-x' })),
    ).rejects.toThrow('not connected')
    await expect(
      transport.respondRequest(
        '000000000001',
        {
          ballot: 1,
          seq: 1,
          responsedBy: 'peer-x',
          responsed: 1,
          result: null,
        },
        null,
      ),
    ).rejects.toThrow('not connected')
    await expect(transport.pruneRequests!(2)).rejects.toThrow('not connected')
    expect(() =>
      transport.subscribeRequests(
        {},
        { onAdded: () => undefined, onChanged: () => undefined },
      ),
    ).toThrow('not connected')
    await expect(
      transport.saveSnapshot('key', 'payload', { ballot: 1, appliedSeq: 1 }),
    ).rejects.toThrow('not connected')
    await expect(transport.loadSnapshot('key')).rejects.toThrow('not connected')
  })

  it('onReady: backlog が空なら同期に、あれば一括配送の後に呼ぶ (契約 12)', async () => {
    const { a, b, aId } = await connectTwo()

    // 空 backlog: subscribeRequests の呼び出し中に同期発火する
    const emptyEvents: string[] = []
    a.subscribeRequests(
      {},
      {
        onAdded: () => emptyEvents.push('added'),
        onChanged: () => emptyEvents.push('changed'),
        onReady: () => emptyEvents.push('ready'),
      },
    )
    expect(emptyEvents).toEqual(['ready'])

    await a.pushRequest(createEnvelope({ requestedBy: aId }))
    await a.pushRequest(createEnvelope({ requestedBy: aId }))
    await flushDeliveries()

    // backlog あり: 既存分の onAdded がすべて配送された後に 1 回だけ発火する
    const events: string[] = []
    b.subscribeRequests(
      {},
      {
        onAdded: (envelope) => events.push(`added:${envelope.id}`),
        onChanged: () => events.push('changed'),
        onReady: () => events.push('ready'),
      },
    )
    expect(events).toEqual([])
    await flushDeliveries()

    expect(events).toEqual([
      'added:000000000001',
      'added:000000000002',
      'ready',
    ])
  })

  it('subscribeSnapshotFence: server 確定値だけを配送し、hold 中は配送しない (契約 13)', async () => {
    const { hub, a, b, aId } = await connectTwo()
    const fences: { ballot: number; appliedSeq: number }[] = []

    const unsubscribe = b.subscribeSnapshotFence!('key', (fence) =>
      fences.push(fence),
    )
    await flushDeliveries()
    expect(fences).toEqual([])

    await a.saveSnapshot('key', 'p1', { ballot: 1, appliedSeq: 1 })
    await flushDeliveries()
    expect(fences).toEqual([{ ballot: 1, appliedSeq: 1 }])

    // 保存が保留されている間は「server 確定」していないため配送されない
    const held = hub.faults.holdSnapshot(aId)
    const saving = a.saveSnapshot('key', 'p2', { ballot: 1, appliedSeq: 2 })
    await flushDeliveries()
    expect(fences).toHaveLength(1)

    held.release()
    await expect(saving).resolves.toBe(true)
    await flushDeliveries()
    expect(fences).toEqual([
      { ballot: 1, appliedSeq: 1 },
      { ballot: 1, appliedSeq: 2 },
    ])

    // fence 後退の棄却 (false) では配送しない
    await expect(
      a.saveSnapshot('key', 'stale', { ballot: 1, appliedSeq: 1 }),
    ).resolves.toBe(false)
    await flushDeliveries()
    expect(fences).toHaveLength(2)

    unsubscribe()
    await a.saveSnapshot('key', 'p3', { ballot: 1, appliedSeq: 3 })
    await flushDeliveries()
    expect(fences).toHaveLength(2)
  })

  it('subscribeSnapshotFence: 購読開始時に保存済み fence を初期値として配送する', async () => {
    const { a, b } = await connectTwo()
    await a.saveSnapshot('key', 'p1', { ballot: 2, appliedSeq: 5 })
    await flushDeliveries()

    const fences: { ballot: number; appliedSeq: number }[] = []
    b.subscribeSnapshotFence!('key', (fence) => fences.push(fence))
    expect(fences).toEqual([])
    await flushDeliveries()

    expect(fences).toEqual([{ ballot: 2, appliedSeq: 5 }])
  })
})
