import {
  acceptsResponse,
  type ChannelValueHandlers,
  type InspectionRecord,
  type Peer,
  type RequestEnvelope,
  type SnapshotFence,
  type SynquxTransport,
} from '../core/types.js'

export type FaultTarget = {
  requestId: RequestEnvelope['id']
  /** 対象端末の peer id。省略時は 1 fan-out の全端末配送へ適用して消費 */
  to?: Peer['id']
  /**
   * 対象イベント種別。省略時は added / changed の両方が対象。
   * NOTE: added の drop / delay は transport 契約 3 の added-before-changed
   * 保証を意図的に破る注入になる (MemoryHub の自然配送は購読単位 FIFO のため
   * 契約を構造的に満たしており、buffer は実装しない — faults は「契約外の
   * 敵対的注入に対する core の頑健性検証」として従来挙動を維持する。ADR-0021)
   */
  event?: 'added' | 'changed'
}

export type MemoryHub = {
  /** 仮想端末 1 台ぶんの transport を生成する。テストでは端末数ぶん作る */
  createTransport(): SynquxTransport

  faults: {
    /** 次の該当配送を二重化する。to 省略時は 1 fan-out の全端末配送へ適用して消費 */
    duplicate(target: FaultTarget): void
    /** 該当配送を保留し、release() で保留分を元の順序のまま解放する */
    delay(target: FaultTarget): { release(): void }
    /** 次の該当配送を破棄する。to 省略時は 1 fan-out の全端末配送へ適用して消費 */
    drop(target: FaultTarget): void
    /** respondRequest の resolve (ack) だけを保留する。変更イベントの配送は保留しない */
    holdAck(requestId: RequestEnvelope['id']): { release(): void }
    /** 該当 respondRequest を指定回数 reject し、request の更新も配送も行わない */
    failRespond(
      requestId: RequestEnvelope['id'],
      options?: { times?: number },
    ): void
    /** 次の該当 respondRequest は更新・配送し、ack だけを reject する */
    loseAck(requestId: RequestEnvelope['id']): void
    /** saveSnapshot を指定回数 reject し、snapshot を更新しない */
    failSnapshot(options?: { times?: number }): void
    /** 該当端末の snapshot 書き込みを保留し、release 時に呼び出し順で着地させる */
    holdSnapshot(peerId: Peer['id']): { release(): void }
    /** 端末側の disconnect() を経ない切断 (プロセス死の模擬)。presence cleanup として全端末へ onRemoved を配送する */
    disconnect(peerId: Peer['id']): void
    /** 該当端末の全購読を回復不能に打ち切り、onError を配送する (permission denied の模擬、契約 8) */
    cancelSubscriptions(peerId: Peer['id']): void
    /**
     * 端末が検知しない双方向の通信遮断を模す。presence は残る。
     * 遮断中は、その端末への配送を溜め、その端末の書き込みと loadSnapshot を保留する。
     * pushRequest だけは、自端末の購読へ added をすぐ流す (実 SDK の local echo)。
     * serverNow は止めない (実 adapter は手元の offset で答える)。
     * heal() は、保留した書き込みを呼び出し順で着地させる。
     * 端末は、溜めた配送、着地した書き込みの配送、書き込みの結果の順に受け取る。
     * これが healOrder の既定値 'deliveries-first' である。
     * 'results-first' は、遮断した端末への配送だけを、書き込みの結果の後へ回す。
     * 理由: 再接続をまたぐ順序は保証されない。core は入れ替わりを前提にする
     */
    partition(
      peerId: Peer['id'],
      options?: { healOrder?: 'deliveries-first' | 'results-first' },
    ): { heal(): void }
  }

  /** テストの assert 用の覗き窓。返り値はすべて deep copy */
  inspect: {
    requests(groupId: string): RequestEnvelope[]
    peers(groupId: string): Peer[]
    snapshot(key: string): string | null
    snapshotFence(key: string): SnapshotFence | null
    /** inspectResponse の記録 (契約 19)。responsed は hub の時計 */
    inspections(
      groupId: string,
    ): (InspectionRecord & { id: RequestEnvelope['id']; responsed: number })[]
    /** channel の現在値 (key → payload 文字列)。ADR-0028 */
    channel(groupId: string, channel: string): Record<string, string>
  }
}

type PeerHandlers = Parameters<SynquxTransport['subscribePeers']>[0]
type RequestHandlers = Parameters<SynquxTransport['subscribeRequests']>[1]
type RequestEvent = 'added' | 'changed'

type PeerSubscriber = {
  id: number
  groupId: string
  peerId: Peer['id']
  active: boolean
  kind: 'peers'
  handlers: PeerHandlers
  queue: (() => void)[]
  scheduled: boolean
}

type RequestSubscriber = {
  id: number
  groupId: string
  peerId: Peer['id']
  active: boolean
  kind: 'requests'
  handlers: RequestHandlers
  queue: (() => void)[]
  scheduled: boolean
}

type ChannelSubscriber = {
  id: number
  groupId: string
  peerId: Peer['id']
  active: boolean
  kind: 'channel'
  channel: string
  handlers: ChannelValueHandlers
  queue: (() => void)[]
  scheduled: boolean
}

type Subscriber = PeerSubscriber | RequestSubscriber | ChannelSubscriber

/** channel value の格納形。cleanupOwner は cleanup 'disconnect' の削除主 (契約 15) */
type ChannelValue = { payload: string; cleanupOwner: Peer['id'] | null }

/** inspectResponse の格納形。responsed は hub の時計で付ける (契約 19) */
type StoredInspection = InspectionRecord & { responsed: number }

type GroupState = {
  peers: Peer[]
  requests: RequestEnvelope[]
  channels: Map<string, Map<string, ChannelValue>>
  inspections: Map<RequestEnvelope['id'], StoredInspection>
  peerSubscribers: PeerSubscriber[]
  requestSubscribers: RequestSubscriber[]
  channelSubscribers: ChannelSubscriber[]
}

type OneShotFault = {
  target: FaultTarget
  consumedDeliveryId: number | null
}

type DelayFault = {
  target: FaultTarget
  released: boolean
  buffered: (() => void)[]
}

type AckHold = {
  released: boolean
  resolvers: (() => void)[]
}

type SnapshotHold = {
  released: boolean
  buffered: (() => void)[]
}

type Partition = {
  /** 保留した書き込み。heal が呼び出し順で、同期に着地させる */
  writes: (() => void)[]
  /** 遮断中に届くはずだった配送。発生順 */
  deliveries: (() => void)[]
  /** heal の後、溜めた配送と書き込みの配送を端末が受け取り終えたら解決する */
  drained: Promise<void>
  markDrained: () => void
}

type StoredSnapshot = { fence: SnapshotFence; payload: string }

type FenceSubscriber = {
  key: string
  peerId: Peer['id']
  handler: (fence: SnapshotFence) => void
  active: boolean
}

type CountedFailure = {
  remaining: number
}

const clone = <T>(value: T): T => structuredClone(value)

const createPartition = (): Partition => {
  let markDrained = (): void => undefined
  const drained = new Promise<void>((resolve) => {
    markDrained = resolve
  })
  return { writes: [], deliveries: [], drained, markDrained }
}

const formatRequestId = (sequence: number): string =>
  sequence.toString().padStart(12, '0')

const matchesFault = (
  target: FaultTarget,
  delivery: {
    requestId: RequestEnvelope['id']
    to: Peer['id']
    event: RequestEvent
  },
): boolean =>
  target.requestId === delivery.requestId &&
  (target.to === undefined || target.to === delivery.to) &&
  (target.event === undefined || target.event === delivery.event)

export function createMemoryHub(): MemoryHub {
  let nextPeerSequence = 1
  let nextRequestSequence = 1
  let nextSubscriberId = 1
  let nextDeliveryId = 1

  const groups = new Map<string, GroupState>()
  const snapshots = new Map<string, StoredSnapshot>()
  const duplicateFaults: OneShotFault[] = []
  const dropFaults: OneShotFault[] = []
  const delayFaults: DelayFault[] = []
  const ackHolds = new Map<RequestEnvelope['id'], AckHold>()
  const respondFailures = new Map<RequestEnvelope['id'], CountedFailure>()
  const lostAcks = new Set<RequestEnvelope['id']>()
  const snapshotFailure: CountedFailure = { remaining: 0 }
  const snapshotHolds = new Map<Peer['id'], SnapshotHold>()
  const fenceSubscribers: FenceSubscriber[] = []
  const partitions = new Map<Peer['id'], Partition>()
  // healOrder 'results-first' の復帰中に、書き込みの結果より後へ回す配送
  const heldDeliveries = new Map<Peer['id'], Array<() => void>>()

  /** 遮断中と復帰中の端末への配送は溜め、そうでなければすぐ実行する */
  const deliverTo = (peerId: Peer['id'], deliver: () => void): void => {
    const pending =
      partitions.get(peerId)?.deliveries ?? heldDeliveries.get(peerId)
    if (pending !== undefined) {
      pending.push(deliver)
      return
    }
    deliver()
  }

  /** fence 購読へ server 確定値だけを非同期配送する (契約 13。楽観 echo は作らない) */
  const notifyFenceSubscribers = (key: string, fence: SnapshotFence): void => {
    for (const subscriber of fenceSubscribers) {
      if (subscriber.key !== key || !subscriber.active) {
        continue
      }
      deliverTo(subscriber.peerId, () => {
        setTimeout(() => {
          if (subscriber.active) {
            subscriber.handler(clone(fence))
          }
        }, 0)
      })
    }
  }

  const consumeFailure = (failure: CountedFailure | undefined): boolean => {
    if (failure === undefined || failure.remaining <= 0) {
      return false
    }
    if (failure.remaining !== Number.POSITIVE_INFINITY) {
      failure.remaining -= 1
    }
    return true
  }

  const saveFencedSnapshot = (
    key: string,
    payload: string,
    fence: SnapshotFence,
  ): boolean => {
    const stored = snapshots.get(key)
    if (
      stored !== undefined &&
      !(
        fence.ballot > stored.fence.ballot ||
        (fence.ballot === stored.fence.ballot &&
          fence.appliedSeq >= stored.fence.appliedSeq)
      )
    ) {
      return false
    }

    snapshots.set(key, { fence: clone(fence), payload })
    notifyFenceSubscribers(key, fence)
    return true
  }

  const getGroup = (groupId: string): GroupState => {
    const existing = groups.get(groupId)
    if (existing !== undefined) {
      return existing
    }

    const created: GroupState = {
      peers: [],
      requests: [],
      channels: new Map(),
      inspections: new Map(),
      peerSubscribers: [],
      requestSubscribers: [],
      channelSubscribers: [],
    }
    groups.set(groupId, created)
    return created
  }

  const requirePeer = (
    peerId: Peer['id'],
  ): { group: GroupState; peer: Peer } => {
    for (const group of groups.values()) {
      const peer = group.peers.find((candidate) => candidate.id === peerId)
      if (peer !== undefined) {
        return { group, peer }
      }
    }
    throw new Error(`Unknown peer: ${peerId}`)
  }

  const scheduleSubscriber = (subscriber: Subscriber): void => {
    if (subscriber.scheduled) {
      return
    }

    subscriber.scheduled = true
    setTimeout(() => {
      subscriber.scheduled = false

      if (!subscriber.active) {
        subscriber.queue = []
        return
      }

      const task = subscriber.queue.shift()
      task?.()

      if (subscriber.queue.length > 0) {
        scheduleSubscriber(subscriber)
      }
    }, 0)
  }

  const enqueueNow = (subscriber: Subscriber, task: () => void): void => {
    if (!subscriber.active) {
      return
    }

    subscriber.queue.push(task)
    scheduleSubscriber(subscriber)
  }

  const enqueue = (subscriber: Subscriber, task: () => void): void => {
    deliverTo(subscriber.peerId, () => enqueueNow(subscriber, task))
  }

  const enqueueRequest = (
    subscriber: RequestSubscriber,
    delivery: {
      deliveryId: number
      requestId: RequestEnvelope['id']
      event: RequestEvent
      task: () => void
    },
  ): void => {
    const faultDelivery = {
      requestId: delivery.requestId,
      to: subscriber.peerId,
      event: delivery.event,
    }

    const delay = delayFaults.find(
      (fault) => !fault.released && matchesFault(fault.target, faultDelivery),
    )
    if (delay !== undefined) {
      delay.buffered.push(() => enqueue(subscriber, delivery.task))
      return
    }

    const drop = dropFaults.find(
      (fault) =>
        (fault.consumedDeliveryId === null ||
          fault.consumedDeliveryId === delivery.deliveryId) &&
        matchesFault(fault.target, faultDelivery),
    )
    if (drop !== undefined) {
      drop.consumedDeliveryId = delivery.deliveryId
      return
    }

    const duplicate = duplicateFaults.find(
      (fault) =>
        (fault.consumedDeliveryId === null ||
          fault.consumedDeliveryId === delivery.deliveryId) &&
        matchesFault(fault.target, faultDelivery),
    )
    if (duplicate !== undefined) {
      duplicate.consumedDeliveryId = delivery.deliveryId
      enqueue(subscriber, delivery.task)
      enqueue(subscriber, delivery.task)
      return
    }

    enqueue(subscriber, delivery.task)
  }

  const notifyChannelSubscribers = (
    group: GroupState,
    channel: string,
    task: (subscriber: ChannelSubscriber) => () => void,
  ): void => {
    for (const subscriber of group.channelSubscribers) {
      if (subscriber.channel === channel) {
        enqueue(subscriber, task(subscriber))
      }
    }
  }

  const removePeer = (peerId: Peer['id']): void => {
    const { group, peer } = requirePeer(peerId)
    group.peers = group.peers.filter((candidate) => candidate.id !== peerId)

    for (const subscriber of group.peerSubscribers) {
      enqueue(subscriber, () => subscriber.handlers.onRemoved(clone(peer)))
    }

    // cleanup 'disconnect' の channel value を削除して onRemoved を配送する
    // (契約 15。プロセス死の模擬 faults.disconnect / 明示 disconnect の両方が通る)
    for (const [channelName, values] of group.channels) {
      // Map は iteration 中の delete が仕様上安全なため、そのまま回して消す
      for (const [key, value] of values) {
        if (value.cleanupOwner === peerId) {
          values.delete(key)
          notifyChannelSubscribers(
            group,
            channelName,
            (subscriber) => () => subscriber.handlers.onRemoved(key),
          )
        }
      }
    }
  }

  const resolveAckNextTick = (
    requestId: RequestEnvelope['id'],
    resolve: () => void,
  ): void => {
    const hold = ackHolds.get(requestId)
    if (hold !== undefined && !hold.released) {
      hold.resolvers.push(resolve)
      return
    }

    setTimeout(resolve, 0)
  }

  const createTransport = (): SynquxTransport => {
    let connected = false
    let closed = false
    let groupId: string | null = null
    let selfId: Peer['id'] | null = null

    const assertConnected = (): {
      group: GroupState
      peerId: Peer['id']
      groupId: string
    } => {
      if (!connected || closed || groupId === null || selfId === null) {
        throw new Error('Memory transport is not connected')
      }
      return { group: getGroup(groupId), peerId: selfId, groupId }
    }

    const activePartition = (): Partition | undefined =>
      selfId === null ? undefined : partitions.get(selfId)

    /**
     * 遮断中の呼び出しを heal まで保留し、結果を溜まった配送の後に返す。
     * 理由: 1 本の接続は、サーバーが送った順序を保つ。
     * 通常時は元の関数をそのまま呼ぶ。呼び出しと同期に書き込む挙動を変えない
     */
    const throughPartition =
      <A extends unknown[], R>(call: (...args: A) => Promise<R>) =>
      (...args: A): Promise<R> => {
        const partition = activePartition()
        if (partition === undefined) {
          return call(...args)
        }
        return (async () => {
          const result = await new Promise<R>((resolve) => {
            partition.writes.push(() => resolve(call(...args)))
          })
          await partition.drained
          return result
        })()
      }

    const transport = {
      async connect(options) {
        if (connected && !closed) {
          throw new Error('Memory transport is already connected')
        }

        // memory hub の connect は同期完了するため、abort 検査は入口のみで足りる
        options.signal?.throwIfAborted()

        const peer: Peer = {
          id: `peer-${nextPeerSequence.toString()}`,
          groupId: options.groupId,
          connected: Date.now(),
          role: options.role,
          label: options.label,
        }
        nextPeerSequence += 1

        const group = getGroup(options.groupId)
        group.peers.push(peer)
        connected = true
        closed = false
        groupId = options.groupId
        selfId = peer.id

        for (const subscriber of group.peerSubscribers) {
          enqueue(subscriber, () => subscriber.handlers.onAdded(clone(peer)))
        }

        return { selfId: peer.id }
      },

      async disconnect() {
        const { peerId } = assertConnected()
        removePeer(peerId)
        closed = true
      },

      async updateSelf(patch) {
        const { group, peerId } = assertConnected()
        const index = group.peers.findIndex((peer) => peer.id === peerId)
        const current = group.peers[index]
        if (current === undefined) {
          throw new Error(`Unknown peer: ${peerId}`)
        }

        // 契約 9: patch に無い属性は変えない
        const updated: Peer = { ...current }
        if (patch.role !== undefined) {
          updated.role = patch.role
        }
        if (patch.slow !== undefined) {
          updated.slow = patch.slow
        }
        group.peers[index] = updated
        for (const subscriber of group.peerSubscribers) {
          enqueue(subscriber, () =>
            subscriber.handlers.onChanged(clone(updated)),
          )
        }
      },

      async heartbeat() {
        const { group, peerId } = assertConnected()
        const index = group.peers.findIndex((peer) => peer.id === peerId)
        const current = group.peers[index]
        if (current === undefined) {
          throw new Error(`Unknown peer: ${peerId}`)
        }

        // serverNow 相当は Date.now (fake timers 下ではテストが時計を制御する)
        const updated: Peer = { ...current, lastSeenAt: Date.now() }
        group.peers[index] = updated
        for (const subscriber of group.peerSubscribers) {
          enqueue(subscriber, () =>
            subscriber.handlers.onChanged(clone(updated)),
          )
        }
      },

      async demotePeer(id) {
        const { group } = assertConnected()
        const index = group.peers.findIndex((peer) => peer.id === id)
        const current = group.peers[index]
        // 対象不在は no-op (契約 11: 同時 demote / 切断との競合を冪等に収束させる)
        if (current === undefined) {
          return
        }

        const updated: Peer = { ...current, role: 'guest' }
        group.peers[index] = updated
        for (const subscriber of group.peerSubscribers) {
          enqueue(subscriber, () =>
            subscriber.handlers.onChanged(clone(updated)),
          )
        }
      },

      async serverNow() {
        return Date.now()
      },

      subscribePeers(handlers) {
        const { group, peerId, groupId: boundGroupId } = assertConnected()
        const subscriber: PeerSubscriber = {
          id: nextSubscriberId,
          groupId: boundGroupId,
          peerId,
          active: true,
          kind: 'peers',
          handlers,
          queue: [],
          scheduled: false,
        }
        nextSubscriberId += 1
        group.peerSubscribers.push(subscriber)

        for (const peer of group.peers) {
          enqueue(subscriber, () => subscriber.handlers.onAdded(clone(peer)))
        }

        return () => {
          subscriber.active = false
          subscriber.queue = []
          const currentGroup = getGroup(boundGroupId)
          currentGroup.peerSubscribers = currentGroup.peerSubscribers.filter(
            (candidate) => candidate.id !== subscriber.id,
          )
        }
      },

      async pushRequest(envelope) {
        const { group, peerId, groupId: boundGroupId } = assertConnected()
        if (envelope.groupId !== boundGroupId) {
          throw new Error('Request groupId must match connected group')
        }

        // id は呼び出し時に決まる (実 SDK の push id は端末側で作る)
        const id = formatRequestId(nextRequestSequence)
        nextRequestSequence += 1

        const stored: RequestEnvelope = { ...clone(envelope), id }

        // 遮断中は、自端末の購読へだけ先に流す。着地の配送では、流し済みの購読を除く
        const echoed = new Set<RequestSubscriber>()
        const partition = activePartition()
        if (partition !== undefined) {
          for (const subscriber of group.requestSubscribers) {
            if (subscriber.peerId === peerId) {
              echoed.add(subscriber)
              enqueueNow(subscriber, () =>
                subscriber.handlers.onAdded(clone(stored)),
              )
            }
          }
        }

        const land = (): void => {
          group.requests.push(stored)

          const deliveryId = nextDeliveryId
          nextDeliveryId += 1
          for (const subscriber of group.requestSubscribers) {
            if (echoed.has(subscriber)) {
              continue
            }
            enqueueRequest(subscriber, {
              deliveryId,
              requestId: id,
              event: 'added',
              task: () => subscriber.handlers.onAdded(clone(stored)),
            })
          }
        }

        if (partition === undefined) {
          land()
          return { id }
        }
        await new Promise<void>((resolve) => {
          partition.writes.push(() => {
            land()
            resolve()
          })
        })
        await partition.drained
        return { id }
      },

      async respondRequest(id, patch, expected) {
        const { group } = assertConnected()
        const index = group.requests.findIndex((request) => request.id === id)
        if (index === -1) {
          throw new Error(`Unknown request: ${id}`)
        }

        if (consumeFailure(respondFailures.get(id))) {
          throw new Error(`Injected respondRequest failure: ${id}`)
        }

        const current = group.requests[index]
        // 契約 18: 観測していない裁定の上書きは書かずに現在値を返す
        if (!acceptsResponse(current, patch, expected)) {
          return { committed: false, current: clone(current) }
        }
        const updated: RequestEnvelope = {
          ...current,
          ballot: patch.ballot,
          seq: patch.seq,
          responsedBy: patch.responsedBy,
          responsed: patch.responsed,
          result: patch.result === null ? undefined : patch.result,
        }
        // RTDB の update() は null 指定でキーを削除するため、result: null は
        // 「既存値の温存」ではなく「除去」に揃える (dual-host が同一 request に
        // 応答し合う境界ケースで実インフラと挙動が乖離しないように)
        if (updated.result === undefined) {
          delete updated.result
        }
        group.requests[index] = updated

        const deliveryId = nextDeliveryId
        nextDeliveryId += 1
        for (const subscriber of group.requestSubscribers) {
          enqueueRequest(subscriber, {
            deliveryId,
            requestId: id,
            event: 'changed',
            task: () => subscriber.handlers.onChanged(clone(updated)),
          })
        }

        if (lostAcks.delete(id)) {
          throw new Error(`Injected respondRequest ack loss: ${id}`)
        }

        await new Promise<void>((resolve) => resolveAckNextTick(id, resolve))
        return { committed: true }
      },

      async pruneRequests(beforeSeq) {
        const { group } = assertConnected()
        group.requests = group.requests.filter(
          (request) =>
            typeof request.seq !== 'number' || request.seq >= beforeSeq,
        )
      },

      subscribeRequests(options, handlers) {
        const { group, peerId, groupId: boundGroupId } = assertConnected()
        const subscriber: RequestSubscriber = {
          id: nextSubscriberId,
          groupId: boundGroupId,
          peerId,
          active: true,
          kind: 'requests',
          handlers,
          queue: [],
          scheduled: false,
        }
        nextSubscriberId += 1
        group.requestSubscribers.push(subscriber)

        const existing = group.requests
          .filter(
            (request) =>
              options.after === undefined || request.id > options.after,
          )
          .sort((left, right) => left.id.localeCompare(right.id))

        existing.forEach((request) => {
          const deliveryId = nextDeliveryId
          nextDeliveryId += 1
          enqueueRequest(subscriber, {
            deliveryId,
            requestId: request.id,
            event: 'added',
            task: () => subscriber.handlers.onAdded(clone(request)),
          })
        })

        // 初回一括配送の完了通知 (契約 12)。backlog が空なら同期に呼び、
        // fake timers 下でも「空 group への subscribe」が待機なしで完了する
        if (existing.length === 0) {
          subscriber.handlers.onReady?.()
        } else {
          enqueue(subscriber, () => subscriber.handlers.onReady?.())
        }

        return () => {
          subscriber.active = false
          subscriber.queue = []
          const currentGroup = getGroup(boundGroupId)
          currentGroup.requestSubscribers =
            currentGroup.requestSubscribers.filter(
              (candidate) => candidate.id !== subscriber.id,
            )
        }
      },

      async saveSnapshot(key, payload, fence) {
        const { peerId } = assertConnected()
        if (consumeFailure(snapshotFailure)) {
          throw new Error('Injected saveSnapshot failure')
        }

        const hold = snapshotHolds.get(peerId)
        if (hold !== undefined && !hold.released) {
          return new Promise<boolean>((resolve) => {
            const capturedFence = clone(fence)
            // key / payload / fence は closure へ呼び出し時点の値を capture する。
            // release は transport の接続状態を再検査せず、プロセス死後も着地させる。
            hold.buffered.push(() => {
              resolve(saveFencedSnapshot(key, payload, capturedFence))
            })
          })
        }
        return saveFencedSnapshot(key, payload, fence)
      },

      async loadSnapshot(key) {
        assertConnected()
        return snapshots.get(key)?.payload ?? null
      },

      async inspectResponse(id, record) {
        const { group } = assertConnected()
        group.inspections.set(id, { ...clone(record), responsed: Date.now() })
      },

      subscribeSnapshotFence(key, handler) {
        const { peerId } = assertConnected()
        const subscriber: FenceSubscriber = {
          key,
          peerId,
          handler,
          active: true,
        }
        fenceSubscribers.push(subscriber)

        // 保存済み fence があれば初期値として配送する (契約 13)
        const stored = snapshots.get(key)
        if (stored !== undefined) {
          const initialFence = clone(stored.fence)
          deliverTo(peerId, () => {
            setTimeout(() => {
              if (subscriber.active) {
                subscriber.handler(clone(initialFence))
              }
            }, 0)
          })
        }

        return () => {
          subscriber.active = false
          const index = fenceSubscribers.indexOf(subscriber)
          if (index !== -1) {
            fenceSubscribers.splice(index, 1)
          }
        }
      },

      async publishChannel(channel, key, payload, options) {
        const { group, peerId } = assertConnected()
        const values =
          group.channels.get(channel) ?? new Map<string, ChannelValue>()
        group.channels.set(channel, values)

        values.set(key, {
          payload,
          cleanupOwner: options.cleanup === 'disconnect' ? peerId : null,
        })
        notifyChannelSubscribers(
          group,
          channel,
          (subscriber) => () => subscriber.handlers.onChanged(key, payload),
        )
      },

      async publishChannelMany(channel, entries, options) {
        const { group, peerId } = assertConnected()
        const values =
          group.channels.get(channel) ?? new Map<string, ChannelValue>()
        group.channels.set(channel, values)

        // 全 key を書いてから配送する (1 回の書き込みで同時に反映される)
        const cleanupOwner = options.cleanup === 'disconnect' ? peerId : null
        for (const [key, payload] of Object.entries(entries)) {
          values.set(key, { payload, cleanupOwner })
        }
        for (const [key, payload] of Object.entries(entries)) {
          notifyChannelSubscribers(
            group,
            channel,
            (subscriber) => () => subscriber.handlers.onChanged(key, payload),
          )
        }
      },

      async removeChannelValue(channel, key) {
        const { group } = assertConnected()
        const values = group.channels.get(channel)
        if (values === undefined || !values.delete(key)) {
          return
        }

        notifyChannelSubscribers(
          group,
          channel,
          (subscriber) => () => subscriber.handlers.onRemoved(key),
        )
      },

      subscribeChannel(channel, handlers) {
        const { group, peerId, groupId: boundGroupId } = assertConnected()
        const subscriber: ChannelSubscriber = {
          id: nextSubscriberId,
          groupId: boundGroupId,
          peerId,
          active: true,
          kind: 'channel',
          channel,
          handlers,
          queue: [],
          scheduled: false,
        }
        nextSubscriberId += 1
        group.channelSubscribers.push(subscriber)

        // 購読開始時の既存 entry の一括配送 (契約 14)
        const existing = group.channels.get(channel)
        if (existing !== undefined) {
          for (const [key, value] of existing) {
            enqueue(subscriber, () =>
              subscriber.handlers.onChanged(key, value.payload),
            )
          }
        }

        return () => {
          subscriber.active = false
          subscriber.queue = []
          const currentGroup = getGroup(boundGroupId)
          currentGroup.channelSubscribers =
            currentGroup.channelSubscribers.filter(
              (candidate) => candidate.id !== subscriber.id,
            )
        }
      },
    } satisfies SynquxTransport

    return {
      ...transport,
      disconnect: throughPartition(transport.disconnect),
      updateSelf: throughPartition(transport.updateSelf),
      heartbeat: throughPartition(transport.heartbeat),
      demotePeer: throughPartition(transport.demotePeer),
      respondRequest: throughPartition(transport.respondRequest),
      pruneRequests: throughPartition(transport.pruneRequests),
      saveSnapshot: throughPartition(transport.saveSnapshot),
      loadSnapshot: throughPartition(transport.loadSnapshot),
      inspectResponse: throughPartition(transport.inspectResponse),
      publishChannel: throughPartition(transport.publishChannel),
      publishChannelMany: throughPartition(transport.publishChannelMany),
      removeChannelValue: throughPartition(transport.removeChannelValue),
    }
  }

  return {
    createTransport,

    faults: {
      duplicate(target) {
        duplicateFaults.push({ target, consumedDeliveryId: null })
      },

      delay(target) {
        const fault: DelayFault = { target, released: false, buffered: [] }
        delayFaults.push(fault)

        return {
          release() {
            if (fault.released) {
              return
            }
            fault.released = true
            const buffered = [...fault.buffered]
            fault.buffered = []
            for (const deliver of buffered) {
              deliver()
            }
          },
        }
      },

      drop(target) {
        dropFaults.push({ target, consumedDeliveryId: null })
      },

      holdAck(requestId) {
        const hold: AckHold = ackHolds.get(requestId) ?? {
          released: false,
          resolvers: [],
        }
        hold.released = false
        ackHolds.set(requestId, hold)

        return {
          release() {
            if (hold.released) {
              return
            }
            hold.released = true
            const resolvers = [...hold.resolvers]
            hold.resolvers = []
            ackHolds.delete(requestId)
            for (const resolve of resolvers) {
              resolve()
            }
          },
        }
      },

      failRespond(requestId, options) {
        respondFailures.set(requestId, { remaining: options?.times ?? 1 })
      },

      loseAck(requestId) {
        lostAcks.add(requestId)
      },

      failSnapshot(options) {
        snapshotFailure.remaining = options?.times ?? 1
      },

      holdSnapshot(peerId) {
        const hold: SnapshotHold = { released: false, buffered: [] }
        snapshotHolds.set(peerId, hold)

        return {
          release() {
            if (hold.released) {
              return
            }
            hold.released = true
            snapshotHolds.delete(peerId)
            const buffered = [...hold.buffered]
            hold.buffered = []
            for (const write of buffered) {
              write()
            }
          },
        }
      },

      disconnect(peerId) {
        removePeer(peerId)
      },

      cancelSubscriptions(peerId) {
        for (const group of groups.values()) {
          const targets = [
            ...group.peerSubscribers,
            ...group.requestSubscribers,
            ...group.channelSubscribers,
          ].filter((subscriber) => subscriber.peerId === peerId)

          // 一覧から外して以後の新規配送を止める。queue 済みの配送はそのまま
          // 流し、onError を最後尾へ積む (実 SDK でも cancel 前に受信済みの
          // イベントは届き得るため、この順序が現実的)
          group.peerSubscribers = group.peerSubscribers.filter(
            (subscriber) => subscriber.peerId !== peerId,
          )
          group.requestSubscribers = group.requestSubscribers.filter(
            (subscriber) => subscriber.peerId !== peerId,
          )
          group.channelSubscribers = group.channelSubscribers.filter(
            (subscriber) => subscriber.peerId !== peerId,
          )

          for (const subscriber of targets) {
            enqueue(subscriber, () =>
              subscriber.handlers.onError?.(
                new Error('Injected subscription cancellation'),
              ),
            )
          }
        }
      },

      partition(peerId, options) {
        const partition = partitions.get(peerId) ?? createPartition()
        partitions.set(peerId, partition)
        const resultsFirst = options?.healOrder === 'results-first'
        // 復帰中の配送が残っていれば引き継ぐ。再遮断をすり抜けさせない
        const held = heldDeliveries.get(peerId)
        if (held !== undefined) {
          heldDeliveries.delete(peerId)
          partition.deliveries = held.concat(partition.deliveries)
        }

        return {
          heal() {
            if (partitions.get(peerId) !== partition) {
              return
            }
            partitions.delete(peerId)

            // プロセス死した端末の未送信の書き込みは、サーバーに届かない
            const alive = [...groups.values()].some((group) =>
              group.peers.some((peer) => peer.id === peerId),
            )
            if (resultsFirst && alive) {
              // 書き込みを着地させて結果を返し、配送は次の task まで溜める。
              // 着地した書き込みの配送は、溜めた配送の後ろへ積む
              heldDeliveries.set(peerId, partition.deliveries)
              for (const land of partition.writes) {
                land()
              }
              partition.markDrained()
              setTimeout(() => {
                // 再遮断が配送を引き継いでいたら、何もしない
                if (heldDeliveries.get(peerId) !== partition.deliveries) {
                  return
                }
                heldDeliveries.delete(peerId)
                for (const deliver of partition.deliveries) {
                  deliver()
                }
              }, 0)
              return
            }

            // 溜めた配送を購読の queue へ先に積み、その後ろへ書き込みの配送を積む
            for (const deliver of partition.deliveries) {
              deliver()
            }
            if (!alive) {
              return
            }
            for (const land of partition.writes) {
              land()
            }

            // 書き込みの結果は、ここまでに積んだ配送を端末が受け取った後に返す。
            // 各購読の末尾に印を積み、印が流れるか購読が終わるまで待つ
            const waiting = new Set<Subscriber>()
            for (const group of groups.values()) {
              for (const subscriber of [
                ...group.peerSubscribers,
                ...group.requestSubscribers,
                ...group.channelSubscribers,
              ]) {
                if (subscriber.peerId === peerId && subscriber.active) {
                  waiting.add(subscriber)
                  enqueueNow(subscriber, () => waiting.delete(subscriber))
                }
              }
            }
            const waitDrained = (): void => {
              if ([...waiting].some((subscriber) => subscriber.active)) {
                setTimeout(waitDrained, 0)
                return
              }
              partition.markDrained()
            }
            waitDrained()
          },
        }
      },
    },

    inspect: {
      requests(groupId) {
        return clone(getGroup(groupId).requests)
      },

      peers(groupId) {
        return clone(getGroup(groupId).peers)
      },

      snapshot(key) {
        return snapshots.get(key)?.payload ?? null
      },

      snapshotFence(key) {
        const stored = snapshots.get(key)
        return stored === undefined ? null : clone(stored.fence)
      },

      inspections(groupId) {
        return [...getGroup(groupId).inspections].map(([id, record]) => ({
          id,
          ...clone(record),
        }))
      },

      channel(groupId, channel) {
        const values = getGroup(groupId).channels.get(channel)
        if (values === undefined) {
          return {}
        }

        return Object.fromEntries(
          [...values].map(([key, value]) => [key, value.payload]),
        )
      },
    },
  }
}
