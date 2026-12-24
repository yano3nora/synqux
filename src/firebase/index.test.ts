import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * firebase adapter の unit test (firebase SDK を全 mock、emulator 依存なし)
 *
 * 検証対象は「SDK をどう呼ぶか」= パス構成・sanitize・onDisconnect の登録順・
 * ack セマンティクス・abort / cancel callback の契約。イベント配送を含む同期挙動の
 * 検証は memory hub の simulation test が担う (実機検証はテンプレ置換とセットで行う)
 */

const h = vi.hoisted(() => {
  const refMock = vi.fn((_db: unknown, path?: string) => ({ path }))
  const pushKeys: string[] = []
  const connectedSubscriptions: {
    callback: (snap: { val: () => unknown }) => void
    unsubscribe: ReturnType<typeof vi.fn>
  }[] = []
  const transactionValues: unknown[] = []
  /** true にすると .info/connected が発火しない offline 起動を模擬する */
  const offlineConnected = { value: false }

  return {
    refMock,
    pushKeys,
    connectedSubscriptions,
    transactionValues,
    offlineConnected,
    pushMock: vi.fn((target: { path?: string }, value?: unknown) => {
      const key = pushKeys.shift() ?? 'generated-key'
      return Object.assign(
        Promise.resolve({ key, path: `${target.path}/${key}`, value }),
        { key, path: `${target.path}/${key}` },
      )
    }),
    setMock: vi.fn(async (_target: unknown, _value: unknown) => undefined),
    updateMock: vi.fn(async (_target: unknown, _patch: unknown) => undefined),
    removeMock: vi.fn(async (_target: unknown) => undefined),
    runTransactionMock: vi.fn(
      async (
        _target: unknown,
        updater: (current: unknown) => unknown | undefined,
      ) => {
        const current = transactionValues.shift() ?? null
        const next = updater(current)
        return {
          committed: next !== undefined,
          snapshot: { val: () => (next === undefined ? current : next) },
        }
      },
    ),
    getMock: vi.fn(
      async (
        _target: unknown,
      ): Promise<{
        exists: () => boolean
        val: () => unknown
        forEach?: (
          callback: (child: {
            key: string | null
            val: () => unknown
          }) => boolean | void,
        ) => boolean
      }> => ({
        exists: () => false,
        val: () => null,
        forEach: () => false,
      }),
    ),
    onValueMock: vi.fn(
      (
        target: { path?: string },
        callback: (snap: { val: () => unknown }) => void,
      ) => {
        // .info/connected と serverTimeOffset は即時に値を返す接続済み想定
        if (target.path === '.info/connected') {
          const unsubscribe = vi.fn()
          connectedSubscriptions.push({ callback, unsubscribe })
          if (!offlineConnected.value) {
            callback({ val: () => true })
          }
          return unsubscribe
        }
        if (target.path === '.info/serverTimeOffset') {
          callback({ val: () => 500 })
        }
        return () => undefined
      },
    ),
    onChildAddedMock: vi.fn(
      (
        _target: unknown,
        _callback: unknown,
        _cancel?: (error: Error) => void,
      ) =>
        () =>
          undefined,
    ),
    onChildChangedMock: vi.fn(
      (
        _target: unknown,
        _callback: unknown,
        _cancel?: (error: Error) => void,
      ) =>
        () =>
          undefined,
    ),
    onChildRemovedMock: vi.fn(
      (
        _target: unknown,
        _callback: unknown,
        _cancel?: (error: Error) => void,
      ) =>
        () =>
          undefined,
    ),
    onDisconnectMock: vi.fn(() => ({
      remove: vi.fn(async () => undefined),
      cancel: vi.fn(async () => undefined),
    })),
    queryMock: vi.fn((target: unknown, ...constraints: unknown[]) => ({
      target,
      constraints,
    })),
    orderByKeyMock: vi.fn(() => 'orderByKey'),
    orderByChildMock: vi.fn((path: string) => `orderByChild:${path}`),
    startAfterMock: vi.fn((value: string) => `startAfter:${value}`),
    endBeforeMock: vi.fn((value: number) => `endBefore:${value.toString()}`),
    serverTimestampMock: vi.fn(() => ({ '.sv': 'timestamp' })),
  }
})

vi.mock('firebase/database', () => ({
  ref: h.refMock,
  push: h.pushMock,
  set: h.setMock,
  update: h.updateMock,
  remove: h.removeMock,
  runTransaction: h.runTransactionMock,
  get: h.getMock,
  onValue: h.onValueMock,
  onChildAdded: h.onChildAddedMock,
  onChildChanged: h.onChildChangedMock,
  onChildRemoved: h.onChildRemovedMock,
  onDisconnect: h.onDisconnectMock,
  query: h.queryMock,
  orderByKey: h.orderByKeyMock,
  orderByChild: h.orderByChildMock,
  startAfter: h.startAfterMock,
  endBefore: h.endBeforeMock,
  serverTimestamp: h.serverTimestampMock,
}))

import { SYNQUX_SCHEMA_VERSION, type RequestEnvelope } from '../core/types.js'
import { firebaseTransport } from './index.js'

const DB = { app: 'stub' } as never
const GROUP_ID = 'game-1'

const connect = async (options?: { archivePrunedRequests?: boolean }) => {
  const transport = firebaseTransport(DB, options)
  const { selfId } = await transport.connect({
    groupId: GROUP_ID,
    role: 'player',
  })
  return { transport, selfId }
}

beforeEach(() => {
  vi.clearAllMocks()
  h.pushKeys.length = 0
  h.connectedSubscriptions.length = 0
  h.transactionValues.length = 0
  h.offlineConnected.value = false
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('firebaseTransport', () => {
  it('connect: onDisconnect の削除登録を set より先に行い、push key を selfId として返す', async () => {
    h.pushKeys.push('conn-abc')
    const { selfId } = await connect()

    expect(selfId).toBe('conn-abc')

    // presence cleanup (契約 5) が書き込みより先に仕込まれている
    const disconnectOrder = h.onDisconnectMock.mock.invocationCallOrder[0]!
    const setOrder = h.setMock.mock.invocationCallOrder[0]!
    expect(disconnectOrder).toBeLessThan(setOrder)

    // 書き込み内容: サーバ採番 timestamp、undefined は null 化
    const [, value] = h.setMock.mock.calls[0] as unknown as [
      unknown,
      { id: string; groupId: string; role: string; label: null },
    ]
    expect(value.id).toBe('conn-abc')
    expect(value.groupId).toBe(GROUP_ID)
    expect(value.role).toBe('player')
    expect(value.label).toBeNull()
  })

  it('connect: 切断後の復帰で onDisconnect を先に再登録し、初回 connected 値のまま presence を復元する', async () => {
    h.pushKeys.push('conn-1')
    h.getMock.mockResolvedValueOnce({
      exists: () => true,
      val: () => ({ connected: 123_456 }),
    })
    await connect()

    const watcher = h.connectedSubscriptions.at(-1)!
    watcher.callback({ val: () => false })
    watcher.callback({ val: () => true })

    await vi.waitFor(() => expect(h.setMock).toHaveBeenCalledTimes(2))

    const disconnectOrder = h.onDisconnectMock.mock.invocationCallOrder[1]!
    const setOrder = h.setMock.mock.invocationCallOrder[1]!
    expect(disconnectOrder).toBeLessThan(setOrder)
    expect(h.setMock.mock.calls[1]?.[1]).toEqual({
      id: 'conn-1',
      groupId: GROUP_ID,
      connected: 123_456,
      role: 'player',
      label: null,
      slow: null,
      // 再登録の瞬間は生存確実なので lastSeenAt はサーバ採番で焼き直す (ADR-0016)
      lastSeenAt: { '.sv': 'timestamp' },
    })
    // 初回 connect の connected 用 1 回 + 再登録の lastSeenAt 用 1 回
    expect(h.serverTimestampMock).toHaveBeenCalledTimes(2)
  })

  it('updateSelf 後の切断復帰では更新後の role で presence を再登録する', async () => {
    h.pushKeys.push('conn-1')
    const { transport } = await connect()
    const watcher = h.connectedSubscriptions.at(-1)!

    await transport.updateSelf({ role: 'guest' })
    watcher.callback({ val: () => false })
    watcher.callback({ val: () => true })

    await vi.waitFor(() => expect(h.setMock).toHaveBeenCalledTimes(2))
    expect(h.updateMock).toHaveBeenCalledWith(
      expect.objectContaining({ path: `connections/${GROUP_ID}/conn-1` }),
      { role: 'guest' },
    )
    expect(h.setMock.mock.calls[1]?.[1]).toMatchObject({ role: 'guest' })
  })

  it('updateSelf は patch にある属性だけを書き、切断復帰では slow も引き継ぐ (契約 9)', async () => {
    h.pushKeys.push('conn-1')
    const { transport } = await connect()
    const watcher = h.connectedSubscriptions.at(-1)!
    const self = expect.objectContaining({
      path: `connections/${GROUP_ID}/conn-1`,
    })

    await transport.updateSelf({ role: 'guest' })
    await transport.updateSelf({ slow: true })
    expect(h.updateMock).toHaveBeenLastCalledWith(self, { slow: true })

    watcher.callback({ val: () => false })
    watcher.callback({ val: () => true })
    await vi.waitFor(() => expect(h.setMock).toHaveBeenCalledTimes(2))
    expect(h.setMock.mock.calls[1]?.[1]).toMatchObject({
      role: 'guest',
      slow: true,
    })

    // false は key を消す
    await transport.updateSelf({ slow: false })
    expect(h.updateMock).toHaveBeenLastCalledWith(self, { slow: null })
  })

  it('connect: watcher の初回 true では presence を二重登録しない', async () => {
    h.pushKeys.push('conn-1')

    await connect()

    expect(h.setMock).toHaveBeenCalledTimes(1)
    expect(h.onDisconnectMock).toHaveBeenCalledTimes(1)
  })

  it('connect: RTDB key に使えない文字を含む groupId は書き込み前に拒否する', async () => {
    const transport = firebaseTransport(DB)

    await expect(transport.connect({ groupId: 'rooms/abc' })).rejects.toThrow(
      /Invalid groupId/,
    )

    expect(h.pushMock).not.toHaveBeenCalled()
    expect(h.setMock).not.toHaveBeenCalled()
  })

  it('connect: offline 中の abort が接続確立待ちを打ち切り、リスナーを解除して reject する', async () => {
    h.offlineConnected.value = true
    const controller = new AbortController()
    const transport = firebaseTransport(DB)

    const pending = transport.connect({
      groupId: GROUP_ID,
      signal: controller.signal,
    })
    controller.abort(new Error('boot cancelled'))

    await expect(pending).rejects.toThrow('boot cancelled')
    expect(h.connectedSubscriptions.at(-1)?.unsubscribe).toHaveBeenCalled()
    expect(h.setMock).not.toHaveBeenCalled()
  })

  it('connect: presence 書き込み後の abort は登録を取り消してから reject する', async () => {
    h.pushKeys.push('conn-abort')
    const controller = new AbortController()
    // set 完了後の読み戻し中に abort が届いた状況を作る
    h.getMock.mockImplementationOnce(async () => {
      controller.abort(new Error('boot cancelled'))
      return { exists: () => false, val: () => null }
    })
    const transport = firebaseTransport(DB)

    await expect(
      transport.connect({ groupId: GROUP_ID, signal: controller.signal }),
    ).rejects.toThrow('boot cancelled')

    // presence を残さない契約: 削除と onDisconnect 予約の取り消しが行われる
    expect(h.removeMock).toHaveBeenCalledTimes(1)
    const lastDisconnect = h.onDisconnectMock.mock.results.at(-1)?.value as {
      cancel: ReturnType<typeof vi.fn>
    }
    expect(lastDisconnect.cancel).toHaveBeenCalled()
  })

  it('subscribeRequests: 購読の打ち切り (cancel callback) を onError へ引き渡す', async () => {
    const { transport } = await connect()
    const onError = vi.fn()

    transport.subscribeRequests(
      {},
      { onAdded: () => undefined, onChanged: () => undefined, onError },
    )

    const cancel = h.onChildAddedMock.mock.calls.at(-1)?.[2]
    cancel?.(new Error('permission_denied'))

    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'permission_denied' }),
    )
  })

  it('subscribePeers: 購読の打ち切り (cancel callback) を onError へ引き渡す', async () => {
    const { transport } = await connect()
    const onError = vi.fn()

    transport.subscribePeers({
      onAdded: () => undefined,
      onChanged: () => undefined,
      onRemoved: () => undefined,
      onError,
    })

    const cancel = h.onChildRemovedMock.mock.calls.at(-1)?.[2]
    cancel?.(new Error('permission_denied'))

    expect(onError).toHaveBeenCalledTimes(1)
  })

  it('subscribePeers: id を欠く残骸レコードは配送しない (契約 17)', async () => {
    const { transport } = await connect()
    const handlers = {
      onAdded: vi.fn(),
      onChanged: vi.fn(),
      onRemoved: vi.fn(),
    }

    transport.subscribePeers(handlers)

    type ChildCallback = (snap: { val: () => unknown }) => void
    const added = h.onChildAddedMock.mock.calls.at(-1)?.[1] as ChildCallback
    const changed = h.onChildChangedMock.mock.calls.at(-1)?.[1] as ChildCallback
    const removed = h.onChildRemovedMock.mock.calls.at(-1)?.[1] as ChildCallback

    // demotePeer / heartbeat の update が削除済み path へ再生成する部分 object
    added({ val: () => ({ role: 'guest' }) })
    added({ val: () => ({ lastSeenAt: 1 }) })
    // id / connected の型が Peer 形状を満たさない値も drop する
    added({ val: () => ({ id: 123, connected: 1 }) })
    added({ val: () => ({ id: 'peer-x' }) })
    changed({ val: () => ({ role: 'guest' }) })
    removed({ val: () => ({ role: 'guest' }) })

    expect(handlers.onAdded).not.toHaveBeenCalled()
    expect(handlers.onChanged).not.toHaveBeenCalled()
    expect(handlers.onRemoved).not.toHaveBeenCalled()

    // Peer 形状 (id あり) は従来どおり配送される
    const peer = { id: 'peer-1', groupId: GROUP_ID, connected: 1 }
    added({ val: () => peer })
    changed({ val: () => peer })
    removed({ val: () => peer })

    expect(handlers.onAdded).toHaveBeenCalledWith(peer)
    expect(handlers.onChanged).toHaveBeenCalledWith(peer)
    expect(handlers.onRemoved).toHaveBeenCalledWith(peer)
  })

  it('disconnect: watcher を先に解除し、その後の切断・復帰では再登録しない', async () => {
    h.pushKeys.push('conn-1')
    const { transport } = await connect()
    const watcher = h.connectedSubscriptions.at(-1)!

    await transport.disconnect()
    watcher.callback({ val: () => false })
    watcher.callback({ val: () => true })
    await Promise.resolve()

    expect(watcher.unsubscribe).toHaveBeenCalledTimes(1)
    expect(watcher.unsubscribe.mock.invocationCallOrder[0]).toBeLessThan(
      h.removeMock.mock.invocationCallOrder[0]!,
    )
    expect(h.setMock).toHaveBeenCalledTimes(1)
  })

  it('connect: presence 再登録失敗を報告し、次の再接続サイクルで再試行する', async () => {
    h.pushKeys.push('conn-1')
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    await connect()
    const watcher = h.connectedSubscriptions.at(-1)!
    h.setMock.mockRejectedValueOnce(new Error('reregistration failed'))

    watcher.callback({ val: () => false })
    watcher.callback({ val: () => true })

    await vi.waitFor(() => expect(consoleError).toHaveBeenCalledTimes(1))
    expect(h.setMock).toHaveBeenCalledTimes(2)

    watcher.callback({ val: () => false })
    watcher.callback({ val: () => true })

    await vi.waitFor(() => expect(h.setMock).toHaveBeenCalledTimes(3))
    expect(consoleError).toHaveBeenCalledWith(
      'Firebase presence re-registration failed',
      expect.any(Error),
    )
  })

  it('connect 前のメソッド呼び出しは throw する', async () => {
    const transport = firebaseTransport(DB)

    await expect(transport.updateSelf({ role: 'guest' })).rejects.toThrow(
      'not connected',
    )
    await expect(
      transport.pushRequest({} as Omit<RequestEnvelope, 'id'>),
    ).rejects.toThrow('not connected')
    expect(() =>
      transport.subscribeRequests(
        {},
        { onAdded: () => undefined, onChanged: () => undefined },
      ),
    ).toThrow('not connected')
    await expect(transport.loadSnapshot('k')).rejects.toThrow('not connected')
  })

  it('serverNow: .info/serverTimeOffset の補正値を加算して返す', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_000_000)

    const transport = firebaseTransport(DB)
    await expect(transport.serverNow()).resolves.toBe(1_000_500)
    // 2 回目は cache から (onValue は 1 回だけ)
    await expect(transport.serverNow()).resolves.toBe(1_000_500)
    expect(
      h.onValueMock.mock.calls.filter(
        ([target]) =>
          (target as { path?: string }).path === '.info/serverTimeOffset',
      ),
    ).toHaveLength(1)

    vi.useRealTimers()
  })

  it('pushRequest: requests/{groupId} へ undefined キーを除去して push する', async () => {
    h.pushKeys.push('conn-1', 'req-1')
    const { transport } = await connect()

    const { id } = await transport.pushRequest({
      v: SYNQUX_SCHEMA_VERSION,
      groupId: GROUP_ID,
      requested: 1,
      requestedBy: 'conn-1',
      action: {
        type: 'game/test',
        payload: '{"a":1}',
        meta: { requestedBy: 'conn-1', hash: 'h', root: undefined },
      },
    })

    expect(id).toBe('req-1')
    const [target, value] = h.pushMock.mock.calls[1] as unknown as [
      { path: string },
      { action: { meta: object } },
    ]
    expect(target.path).toBe(`requests/${GROUP_ID}`)
    // undefined を含むと firebase が throw するため書き込み前に除去されている
    expect('root' in value.action.meta).toBe(false)
  })

  it('respondRequest: runTransaction で expected と保存済み response を比較して書く (契約 18)', async () => {
    h.pushKeys.push('conn-1')
    const { transport } = await connect()
    const patch = {
      ballot: 1,
      seq: 5,
      responsedBy: 'conn-1',
      responsed: 1,
      result: null,
    }

    // 初回試行は cache 済みの封筒で commit する
    h.transactionValues.push({
      v: 1,
      action: { type: 'x' },
      requestedBy: 'conn-2',
    })
    await expect(
      transport.respondRequest('req-9', patch, null),
    ).resolves.toEqual({ committed: true })
    const [target, updater, options] = h.runTransactionMock.mock
      .calls[0] as unknown as [
      { path: string },
      (current: unknown) => unknown,
      { applyLocally: boolean },
    ]
    expect(target.path).toBe(`requests/${GROUP_ID}/req-9`)
    // abort で巻き戻る楽観 local echo を購読へ流さない (saveSnapshot と同じ)
    expect(options).toEqual({ applyLocally: false })

    // null (cache に無い / 実在しない) では patch だけの孤児 node を作らず abort する
    expect(updater(null)).toBeUndefined()

    // 未裁定の封筒には response を merge する。result: null はキー削除に揃える
    expect(
      updater({
        v: 1,
        action: { type: 'x' },
        requestedBy: 'conn-2',
        result: 'old',
      }),
    ).toEqual({
      v: 1,
      action: { type: 'x' },
      requestedBy: 'conn-2',
      ballot: 1,
      seq: 5,
      responsedBy: 'conn-1',
      responsed: 1,
    })
    // 観測していない裁定が保存済みなら abort する
    expect(
      updater({
        v: 1,
        requestedBy: 'conn-2',
        ballot: 1,
        seq: 5,
        responsedBy: 'conn-9',
      }),
    ).toBeUndefined()

    // null abort 後は get() で存在を確かめ、無ければ Unknown request
    const getCallsBefore = h.getMock.mock.calls.length
    await expect(
      transport.respondRequest('req-9', patch, null),
    ).rejects.toThrow('Unknown request: req-9')
    expect(h.getMock).toHaveBeenCalledTimes(getCallsBefore + 1)

    // 存在するなら cache が温まった前提で 1 度だけ再試行して commit する
    h.getMock.mockResolvedValueOnce({
      exists: () => true,
      val: () => ({ v: 1, requestedBy: 'conn-2' }),
    })
    h.transactionValues.push(null, { v: 1, requestedBy: 'conn-2' })
    await expect(
      transport.respondRequest('req-9', patch, null),
    ).resolves.toEqual({ committed: true })

    // abort 時は保存済み封筒を current として返す
    h.transactionValues.push({
      v: 1,
      requestedBy: 'conn-2',
      ballot: 1,
      seq: 5,
      responsedBy: 'conn-9',
      responsed: 7,
    })
    await expect(
      transport.respondRequest('req-9', patch, null),
    ).resolves.toEqual({
      committed: false,
      current: {
        v: 1,
        id: 'req-9',
        requestedBy: 'conn-2',
        ballot: 1,
        seq: 5,
        responsedBy: 'conn-9',
        responsed: 7,
      },
    })
  })

  it('respondRequest: 存在確認の await 中に session が替わったら再試行しない', async () => {
    h.pushKeys.push('conn-1')
    const { transport } = await connect()
    h.getMock.mockImplementationOnce(async () => {
      await transport.disconnect()
      return { exists: () => true, val: () => ({ v: 1 }) }
    })

    await expect(
      transport.respondRequest(
        'req-9',
        {
          ballot: 1,
          seq: 5,
          responsedBy: 'conn-1',
          responsed: 1,
          result: null,
        },
        null,
      ),
    ).rejects.toThrow('session changed')
    expect(h.runTransactionMock).toHaveBeenCalledTimes(1)
  })

  it('subscribeRequests: after 指定時のみ startAfter クエリを構成する', async () => {
    h.pushKeys.push('conn-1')
    const { transport } = await connect()
    const handlers = { onAdded: vi.fn(), onChanged: vi.fn() }

    transport.subscribeRequests({}, handlers)
    expect(h.queryMock.mock.calls[0]?.slice(1)).toEqual(['orderByKey'])

    transport.subscribeRequests({ after: 'req-5' }, handlers)
    expect(h.queryMock.mock.calls[1]?.slice(1)).toEqual([
      'orderByKey',
      'startAfter:req-5',
    ])
    expect(h.startAfterMock).toHaveBeenCalledWith('req-5')
  })

  it('subscribeRequests: snap.key を id に焼き込んで届ける', async () => {
    h.pushKeys.push('conn-1')
    const { transport } = await connect()
    const handlers = { onAdded: vi.fn(), onChanged: vi.fn() }

    transport.subscribeRequests({}, handlers)

    // firebase の onChildAdded callback を直接呼んで受信を模擬する
    const addedCallback = h.onChildAddedMock.mock
      .calls[0]?.[1] as unknown as (snap: {
      key: string
      val: () => unknown
    }) => void
    addedCallback({ key: 'req-1', val: () => ({ v: 2, groupId: GROUP_ID }) })

    expect(handlers.onAdded).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'req-1' }),
    )
  })

  it('pruneRequests: archive off で seq なしを除外し、閾値未満だけを削除する', async () => {
    h.pushKeys.push('conn-1')
    const { transport } = await connect({ archivePrunedRequests: false })
    h.getMock.mockResolvedValueOnce({
      exists: () => true,
      val: () => null,
      forEach: (
        callback: (snap: { key: string; val: () => unknown }) => void,
      ) => {
        callback({ key: 'pending', val: () => ({ requestedBy: 'peer' }) })
        callback({ key: 'old', val: () => ({ seq: 4 }) })
        callback({ key: 'boundary', val: () => ({ seq: 5 }) })
        return false
      },
    } as never)

    await transport.pruneRequests!(5)

    expect(h.queryMock.mock.calls.at(-1)?.slice(1)).toEqual([
      'orderByChild:seq',
      'endBefore:5',
    ])
    expect(h.updateMock).toHaveBeenCalledTimes(1)
    expect(h.updateMock).toHaveBeenCalledWith(
      expect.objectContaining({ path: `requests/${GROUP_ID}` }),
      { old: null },
    )
  })

  it('pruneRequests: 既定で requests から logs/{groupId}/requests へ root-level update 1 回で退避する', async () => {
    h.pushKeys.push('conn-1')
    const { transport } = await connect()
    const oldEnvelope = { seq: 4, action: { type: 'game/old' } }
    h.getMock.mockResolvedValueOnce({
      exists: () => true,
      val: () => null,
      forEach: (
        callback: (snap: { key: string; val: () => unknown }) => void,
      ) => {
        callback({ key: 'pending', val: () => ({ requestedBy: 'peer' }) })
        callback({ key: 'old', val: () => oldEnvelope })
        callback({ key: 'boundary', val: () => ({ seq: 5 }) })
        return false
      },
    } as never)

    await transport.pruneRequests!(5)

    expect(h.updateMock).toHaveBeenCalledTimes(1)
    expect(h.updateMock).toHaveBeenCalledWith(
      expect.objectContaining({ path: undefined }),
      {
        [`requests/${GROUP_ID}/old`]: null,
        [`logs/${GROUP_ID}/requests/old`]: oldEnvelope,
      },
    )
  })

  it('pruneRequests: 対象が無いときは update を呼ばない', async () => {
    h.pushKeys.push('conn-1')
    const { transport } = await connect({ archivePrunedRequests: true })
    h.getMock.mockResolvedValueOnce({
      exists: () => true,
      val: () => null,
      forEach: (
        callback: (snap: { key: string; val: () => unknown }) => void,
      ) => {
        callback({ key: 'pending', val: () => ({ requestedBy: 'peer' }) })
        callback({ key: 'boundary', val: () => ({ seq: 5 }) })
        return false
      },
    } as never)

    await transport.pruneRequests!(5)

    expect(h.updateMock).not.toHaveBeenCalled()
  })

  it('saveSnapshot: runTransaction で fence を条件比較し payload と共に保存する', async () => {
    h.pushKeys.push('conn-1')
    const { transport } = await connect()

    await expect(
      transport.saveSnapshot(GROUP_ID, '{"v":1}', {
        ballot: 2,
        appliedSeq: 3,
      }),
    ).resolves.toBe(true)
    const [target, updater] = h.runTransactionMock.mock.calls[0] as unknown as [
      { path: string },
      (current: unknown) => unknown,
    ]
    expect(target.path).toBe(`games/${GROUP_ID}`)
    expect(updater(null)).toEqual({
      fence: { ballot: 2, appliedSeq: 3 },
      payload: '{"v":1}',
    })
    expect(updater('{"v":0}')).toEqual({
      fence: { ballot: 2, appliedSeq: 3 },
      payload: '{"v":1}',
    })
    expect(
      updater({
        fence: { ballot: 3, appliedSeq: 1 },
        payload: 'newer',
      }),
    ).toBeUndefined()

    h.transactionValues.push({
      fence: { ballot: 2, appliedSeq: 4 },
      payload: 'newer',
    })
    await expect(
      transport.saveSnapshot(GROUP_ID, 'stale', {
        ballot: 2,
        appliedSeq: 3,
      }),
    ).resolves.toBe(false)

    h.transactionValues.push({
      fence: { ballot: 2, appliedSeq: 3 },
      payload: 'same-fence',
    })
    await expect(
      transport.saveSnapshot(GROUP_ID, 'idempotent', {
        ballot: 2,
        appliedSeq: 3,
      }),
    ).resolves.toBe(true)
  })

  it('loadSnapshot: payload を持つ snapshot は返し、旧文字列形状は absent 扱いにする', async () => {
    h.pushKeys.push('conn-1')
    const { transport } = await connect()

    h.getMock.mockResolvedValueOnce({
      exists: () => true,
      val: () => ({
        fence: { ballot: 1, appliedSeq: 1 },
        payload: '{"v":1}',
      }),
    })
    await expect(transport.loadSnapshot(GROUP_ID)).resolves.toBe('{"v":1}')
    // fence の形が古い snapshot も返す。core が形式バージョンで拒否する
    h.getMock.mockResolvedValueOnce({
      exists: () => true,
      val: () => ({
        fence: { epoch: 1, appliedSeq: 1 },
        payload: '{"v":3}',
      }),
    })
    await expect(transport.loadSnapshot(GROUP_ID)).resolves.toBe('{"v":3}')
    h.getMock.mockResolvedValueOnce({
      exists: () => true,
      val: () => '{"v":0}',
    })
    await expect(transport.loadSnapshot(GROUP_ID)).resolves.toBeNull()
    await expect(transport.loadSnapshot(GROUP_ID)).resolves.toBeNull()
  })

  it('subscribeRequests: attach → get() → 取得分の onAdded → onReady の順で配送する (契約 12)', async () => {
    h.pushKeys.push('conn-1')
    const { transport } = await connect()
    const events: string[] = []
    h.getMock.mockResolvedValueOnce({
      exists: () => true,
      val: () => null,
      forEach: (
        callback: (child: { key: string; val: () => unknown }) => void,
      ) => {
        callback({ key: 'req-1', val: () => ({ v: SYNQUX_SCHEMA_VERSION }) })
        return false
      },
    } as never)

    transport.subscribeRequests(
      {},
      {
        onAdded: (envelope) => events.push(`added:${envelope.id}`),
        onChanged: (envelope) => events.push(`changed:${envelope.id}`),
        onReady: () => events.push('ready'),
      },
    )

    // child listener の attach が get() より先
    expect(h.onChildAddedMock).toHaveBeenCalledTimes(1)
    expect(h.onChildAddedMock.mock.invocationCallOrder[0]!).toBeLessThan(
      h.getMock.mock.invocationCallOrder.at(-1)!,
    )
    // get() は attach 済みと同一 query を読む
    expect(h.getMock.mock.calls.at(-1)?.[0]).toBe(
      h.onChildAddedMock.mock.calls.at(-1)?.[0],
    )

    await vi.waitFor(() => expect(events).toContain('ready'))
    expect(events).toEqual(['added:req-1', 'ready'])
  })

  it('subscribeRequests: attach 側で配送済みの child は get() から再配送しない', async () => {
    h.pushKeys.push('conn-1')
    const { transport } = await connect()
    const onAdded = vi.fn()
    const onReady = vi.fn()
    let resolveGet!: (value: unknown) => void
    h.getMock.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveGet = resolve
      }) as never,
    )

    transport.subscribeRequests({}, { onAdded, onChanged: vi.fn(), onReady })
    const addedCallback = h.onChildAddedMock.mock.calls.at(-1)?.[1] as (snap: {
      key: string
      val: () => unknown
    }) => void
    addedCallback({ key: 'req-1', val: () => ({ v: SYNQUX_SCHEMA_VERSION }) })

    resolveGet({
      exists: () => true,
      val: () => null,
      forEach: (
        callback: (child: { key: string; val: () => unknown }) => void,
      ) => {
        callback({ key: 'req-1', val: () => ({ v: SYNQUX_SCHEMA_VERSION }) })
        return false
      },
    })
    await vi.waitFor(() => expect(onReady).toHaveBeenCalledTimes(1))

    expect(onAdded).toHaveBeenCalledTimes(1)
  })

  it('subscribeRequests: added 未配送の child の changed は buffer し、added 後に flush する (契約 3)', async () => {
    h.pushKeys.push('conn-1')
    const { transport } = await connect()
    const onAdded = vi.fn()
    const onChanged = vi.fn()

    transport.subscribeRequests({}, { onAdded, onChanged })
    const addedCallback = h.onChildAddedMock.mock.calls.at(-1)?.[1] as (snap: {
      key: string
      val: () => unknown
    }) => void
    const changedCallback = h.onChildChangedMock.mock.calls.at(
      -1,
    )?.[1] as (snap: { key: string; val: () => unknown }) => void

    changedCallback({ key: 'req-9', val: () => ({ seq: 1 }) })
    expect(onChanged).not.toHaveBeenCalled()

    addedCallback({ key: 'req-9', val: () => ({ seq: 1 }) })
    expect(onAdded).toHaveBeenCalledTimes(1)
    expect(onChanged).toHaveBeenCalledTimes(1)
    expect(onAdded.mock.invocationCallOrder[0]!).toBeLessThan(
      onChanged.mock.invocationCallOrder[0]!,
    )

    // added 配送済みの child の changed は素通しになる
    changedCallback({ key: 'req-9', val: () => ({ seq: 2 }) })
    expect(onChanged).toHaveBeenCalledTimes(2)
  })

  it('subscribeRequests: unsubscribe 後は get() の結果も onReady も配送しない', async () => {
    h.pushKeys.push('conn-1')
    const { transport } = await connect()
    const onAdded = vi.fn()
    const onReady = vi.fn()
    let resolveGet!: (value: unknown) => void
    h.getMock.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveGet = resolve
      }) as never,
    )

    const unsubscribe = transport.subscribeRequests(
      {},
      { onAdded, onChanged: vi.fn(), onReady },
    )
    unsubscribe()
    resolveGet({
      exists: () => true,
      val: () => null,
      forEach: (
        callback: (child: { key: string; val: () => unknown }) => void,
      ) => {
        callback({ key: 'req-1', val: () => ({ v: SYNQUX_SCHEMA_VERSION }) })
        return false
      },
    })
    await Promise.resolve()
    await Promise.resolve()

    expect(onAdded).not.toHaveBeenCalled()
    expect(onReady).not.toHaveBeenCalled()
  })

  it('subscribeRequests: get() の失敗は onError へ転送し、onReady は呼ばない', async () => {
    h.pushKeys.push('conn-1')
    const { transport } = await connect()
    const onError = vi.fn()
    const onReady = vi.fn()
    h.getMock.mockRejectedValueOnce(new Error('backlog get failed'))

    transport.subscribeRequests(
      {},
      { onAdded: vi.fn(), onChanged: vi.fn(), onError, onReady },
    )

    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1))
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'backlog get failed' }),
    )
    expect(onReady).not.toHaveBeenCalled()
  })

  it('saveSnapshot: applyLocally: false で楽観 local event を発生させない (契約 13)', async () => {
    h.pushKeys.push('conn-1')
    const { transport } = await connect()

    await transport.saveSnapshot(GROUP_ID, '{"v":1}', {
      ballot: 1,
      appliedSeq: 1,
    })

    expect(h.runTransactionMock).toHaveBeenCalledWith(
      expect.objectContaining({ path: `games/${GROUP_ID}` }),
      expect.any(Function),
      { applyLocally: false },
    )
  })

  it('inspectResponse: logs/{groupId}/inspections/{id} へ record とサーバ採番の responsed を set する (契約 19)', async () => {
    h.pushKeys.push('conn-1')
    const { transport, selfId } = await connect()
    h.setMock.mockClear() // connect の presence 登録を除く

    await transport.inspectResponse!('req-1', {
      requested: 1_000,
      responsedBy: selfId,
      ballot: 1,
      seq: 2,
      snapshotBytes: 345,
      ackMs: 1_500,
    })

    expect(h.setMock).toHaveBeenCalledTimes(1)
    const [target, value] = h.setMock.mock.calls[0] as unknown as [
      { path: string },
      Record<string, unknown>,
    ]
    expect(target.path).toBe(`logs/${GROUP_ID}/inspections/req-1`)
    expect(value).toEqual({
      requested: 1_000,
      responsedBy: selfId,
      ballot: 1,
      seq: 2,
      snapshotBytes: 345,
      ackMs: 1_500,
      responsed: { '.sv': 'timestamp' },
    })
    // request node (requests/) へは書かない (購読中 node への二重 changed を避ける)
    expect(h.updateMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ path: `requests/${GROUP_ID}/req-1` }),
      expect.anything(),
    )
  })

  it('subscribeSnapshotFence: fence child を onValue 購読し、形の valid な値だけを配送する', async () => {
    h.pushKeys.push('conn-1')
    const { transport } = await connect()
    const handler = vi.fn()

    transport.subscribeSnapshotFence!(GROUP_ID, handler)

    const fenceCall = h.onValueMock.mock.calls.find(
      ([target]) =>
        (target as { path?: string }).path === `games/${GROUP_ID}/fence`,
    )
    expect(fenceCall).toBeDefined()
    const callback = fenceCall![1]

    callback({ val: () => ({ ballot: 2, appliedSeq: 3 }) })
    expect(handler).toHaveBeenCalledWith({ ballot: 2, appliedSeq: 3 })

    // 未保存 (null) や壊れた形は配送しない
    callback({ val: () => null })
    callback({ val: () => ({ ballot: 'broken' }) })
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it('disconnect: presence record を削除して onDisconnect を解除する', async () => {
    h.pushKeys.push('conn-1')
    const { transport } = await connect()

    await transport.disconnect()

    expect(h.removeMock).toHaveBeenCalledTimes(1)
    expect(h.removeMock).toHaveBeenCalledWith(
      expect.objectContaining({ path: `connections/${GROUP_ID}/conn-1` }),
    )

    // 切断後の再利用は不可
    await expect(transport.loadSnapshot('k')).rejects.toThrow('not connected')
  })

  it("publishChannel: cleanup 'disconnect' は set より先に onDisconnect を確定し、同一 key の再登録は省略する", async () => {
    h.pushKeys.push('conn-1')
    const { transport } = await connect()
    const presenceDisconnects = h.onDisconnectMock.mock.calls.length

    await transport.publishChannel!('cursors', 'conn-1', '{"x":1}', {
      cleanup: 'disconnect',
    })
    await transport.publishChannel!('cursors', 'conn-1', '{"x":2}', {
      cleanup: 'disconnect',
    })

    // 登録 (onDisconnect) は初回 publish の 1 回だけ、かつ set より先 (契約 15)
    expect(h.onDisconnectMock).toHaveBeenCalledTimes(presenceDisconnects + 1)
    const disconnectOrder = h.onDisconnectMock.mock.invocationCallOrder.at(-1)!
    const setOrder = h.setMock.mock.invocationCallOrder.at(-2)! // channel 初回 set
    expect(disconnectOrder).toBeLessThan(setOrder)

    expect(h.setMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        path: `channels/${GROUP_ID}/cursors/conn-1`,
      }),
      '{"x":2}',
    )
  })

  it('publishChannelMany: channel node への update 1 回で複数 key を書く', async () => {
    h.pushKeys.push('conn-1')
    const { transport } = await connect()
    const presenceDisconnects = h.onDisconnectMock.mock.calls.length
    const sets = h.setMock.mock.calls.length
    const updates = h.updateMock.mock.calls.length

    await transport.publishChannelMany!(
      'drag',
      { 'block-1': '{"x":1}', 'block-2': '{"x":2}' },
      { cleanup: 'none' },
    )

    expect(h.updateMock).toHaveBeenCalledTimes(updates + 1)
    expect(h.updateMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ path: `channels/${GROUP_ID}/drag` }),
      { 'block-1': '{"x":1}', 'block-2': '{"x":2}' },
    )
    expect(h.setMock).toHaveBeenCalledTimes(sets)
    expect(h.onDisconnectMock).toHaveBeenCalledTimes(presenceDisconnects)
  })

  it("publishChannelMany: cleanup 'disconnect' は update より先に、未登録の key だけ onDisconnect を確定する", async () => {
    h.pushKeys.push('conn-1')
    const { transport } = await connect()

    await transport.publishChannel!('cursors', 'key-1', '{"x":0}', {
      cleanup: 'disconnect',
    })
    const disconnects = h.onDisconnectMock.mock.calls.length

    await transport.publishChannelMany!(
      'cursors',
      { 'key-1': '{"x":1}', 'key-2': '{"x":1}' },
      { cleanup: 'disconnect' },
    )

    // key-1 は登録済み。key-2 だけを update より先に登録する (契約 15)
    expect(h.onDisconnectMock).toHaveBeenCalledTimes(disconnects + 1)
    expect(h.onDisconnectMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ path: `channels/${GROUP_ID}/cursors/key-2` }),
    )
    const disconnectOrder = h.onDisconnectMock.mock.invocationCallOrder.at(-1)!
    const updateOrder = h.updateMock.mock.invocationCallOrder.at(-1)!
    expect(disconnectOrder).toBeLessThan(updateOrder)

    // 2 回目は全 key が登録済みのため、予約を張り直さない
    await transport.publishChannelMany!(
      'cursors',
      { 'key-1': '{"x":2}', 'key-2': '{"x":2}' },
      { cleanup: 'disconnect' },
    )
    expect(h.onDisconnectMock).toHaveBeenCalledTimes(disconnects + 1)
  })

  it('publishChannelMany: onDisconnect 登録の完了まで update を待ち、待機中に切断を観測したら drop する', async () => {
    h.pushKeys.push('conn-1')
    const { transport } = await connect()
    const watcher = h.connectedSubscriptions.at(-1)!
    const updates = h.updateMock.mock.calls.length

    const pendingRemove = (): { release: () => void } => {
      const gate = { release: (): void => undefined }
      h.onDisconnectMock.mockImplementationOnce(() => ({
        remove: vi.fn(
          () =>
            new Promise<undefined>((resolve) => {
              gate.release = () => resolve(undefined)
            }),
        ),
        cancel: vi.fn(async () => undefined),
      }))
      return gate
    }

    // 登録が完了するまで update を実行しない (契約 15 の登録順)
    const first = pendingRemove()
    const publishing = transport.publishChannelMany!(
      'cursors',
      { 'key-1': '{"x":1}' },
      { cleanup: 'disconnect' },
    )
    await Promise.resolve()
    expect(h.updateMock).toHaveBeenCalledTimes(updates)
    first.release()
    await publishing
    expect(h.updateMock).toHaveBeenCalledTimes(updates + 1)

    // 登録の await 中に切断を観測したら、書き込みごと drop する
    const second = pendingRemove()
    const dropped = transport.publishChannelMany!(
      'cursors',
      { 'key-2': '{"x":1}' },
      { cleanup: 'disconnect' },
    )
    watcher.callback({ val: () => false })
    second.release()
    await dropped
    expect(h.updateMock).toHaveBeenCalledTimes(updates + 1)
  })

  it('publishChannelMany: 一部の onDisconnect 登録が失敗しても、成功した key の予約を管理対象に残す', async () => {
    h.pushKeys.push('conn-1')
    const { transport } = await connect()
    const updates = h.updateMock.mock.calls.length

    // key-1 の登録は成功し、key-2 の登録だけ失敗する
    h.onDisconnectMock
      .mockImplementationOnce(() => ({
        remove: vi.fn(async () => undefined),
        cancel: vi.fn(async () => undefined),
      }))
      .mockImplementationOnce(() => ({
        remove: vi.fn(async () => {
          throw new Error('permission denied')
        }),
        cancel: vi.fn(async () => undefined),
      }))

    await expect(
      transport.publishChannelMany!(
        'cursors',
        { 'key-1': '{"x":1}', 'key-2': '{"x":1}' },
        { cleanup: 'disconnect' },
      ),
    ).rejects.toThrow('permission denied')
    expect(h.updateMock).toHaveBeenCalledTimes(updates) // 予約なしの値を書かない

    // 次の書き込みは、失敗した key-2 だけを登録し直す
    const disconnects = h.onDisconnectMock.mock.calls.length
    await transport.publishChannelMany!(
      'cursors',
      { 'key-1': '{"x":2}', 'key-2': '{"x":2}' },
      { cleanup: 'disconnect' },
    )
    expect(h.onDisconnectMock).toHaveBeenCalledTimes(disconnects + 1)
    expect(h.onDisconnectMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ path: `channels/${GROUP_ID}/cursors/key-2` }),
    )
    expect(h.updateMock).toHaveBeenCalledTimes(updates + 1)
  })

  it("publishChannel: cleanup 'none' は onDisconnect を登録しない", async () => {
    h.pushKeys.push('conn-1')
    const { transport } = await connect()
    const presenceDisconnects = h.onDisconnectMock.mock.calls.length

    await transport.publishChannel!('drag', 'block-1', '{"x":1}', {
      cleanup: 'none',
    })

    expect(h.onDisconnectMock).toHaveBeenCalledTimes(presenceDisconnects)
  })

  it('publishChannel: 切断観測後の publish は onDisconnect を張り直す (契約 15 の再接続対応)', async () => {
    h.pushKeys.push('conn-1')
    const { transport } = await connect()
    const watcher = h.connectedSubscriptions.at(-1)!

    await transport.publishChannel!('cursors', 'conn-1', '{"x":1}', {
      cleanup: 'disconnect',
    })
    const registered = h.onDisconnectMock.mock.calls.length

    // 切断で server 側の予約は消化済み → 登録済みマークが破棄され、
    // 復帰後の publish が予約を張り直す
    watcher.callback({ val: () => false })
    await transport.publishChannel!('cursors', 'conn-1', '{"x":2}', {
      cleanup: 'disconnect',
    })

    expect(h.onDisconnectMock.mock.calls.length).toBe(registered + 1)
  })

  it('publishChannel: onDisconnect 登録の await 中に切断を観測したら publish ごと drop する', async () => {
    h.pushKeys.push('conn-1')
    const { transport } = await connect()
    const watcher = h.connectedSubscriptions.at(-1)!
    const presenceSets = h.setMock.mock.calls.length

    // onDisconnect().remove() を保留し、待機中に切断を観測させる
    let releaseRemove: () => void = () => undefined
    h.onDisconnectMock.mockImplementationOnce(() => ({
      remove: vi.fn(
        () =>
          new Promise<undefined>((resolve) => {
            releaseRemove = () => resolve(undefined)
          }),
      ),
      cancel: vi.fn(async () => undefined),
    }))

    const publishing = transport.publishChannel!(
      'cursors',
      'conn-1',
      '{"x":1}',
      {
        cleanup: 'disconnect',
      },
    )
    watcher.callback({ val: () => false }) // await 中の切断 (ballot 進行)
    releaseRemove()
    await publishing

    // 予約の保証がない set は書かれない (書くと次の publish が来ない限り孤児)
    expect(h.setMock.mock.calls.length).toBe(presenceSets)

    // マークもされていないので、次の publish は onDisconnect を再登録して書く
    const before = h.onDisconnectMock.mock.calls.length
    await transport.publishChannel!('cursors', 'conn-1', '{"x":2}', {
      cleanup: 'disconnect',
    })
    expect(h.onDisconnectMock.mock.calls.length).toBe(before + 1)
    expect(h.setMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        path: `channels/${GROUP_ID}/cursors/conn-1`,
      }),
      '{"x":2}',
    )
  })

  it('publishChannel: 論理 disconnect を跨いだ書き込みは drop する (後着 set を作らない)', async () => {
    h.pushKeys.push('conn-1')
    const { transport } = await connect()
    const presenceSets = h.setMock.mock.calls.length

    let releaseRemove: () => void = () => undefined
    h.onDisconnectMock.mockImplementationOnce(() => ({
      remove: vi.fn(
        () =>
          new Promise<undefined>((resolve) => {
            releaseRemove = () => resolve(undefined)
          }),
      ),
      cancel: vi.fn(async () => undefined),
    }))

    const publishing = transport.publishChannel!(
      'cursors',
      'conn-1',
      '{"x":1}',
      {
        cleanup: 'disconnect',
      },
    )
    await transport.disconnect() // 登録待ちの間に論理切断
    releaseRemove()
    await publishing

    expect(h.setMock.mock.calls.length).toBe(presenceSets)
  })

  it('removeChannelValue: remove を cancel より先に実行する (cancel 先行だと失敗時に値が永久に残る)', async () => {
    h.pushKeys.push('conn-1')
    const { transport } = await connect()

    await transport.publishChannel!('cursors', 'conn-1', '{"x":1}', {
      cleanup: 'disconnect',
    })
    await transport.removeChannelValue!('cursors', 'conn-1')

    expect(h.removeMock).toHaveBeenCalledWith(
      expect.objectContaining({
        path: `channels/${GROUP_ID}/cursors/conn-1`,
      }),
    )
    const removeOrder = h.removeMock.mock.invocationCallOrder.at(-1)!
    const cancelledReservation = h.onDisconnectMock.mock.results.at(-1)!
      .value as { cancel: ReturnType<typeof vi.fn> }
    const cancelOrder =
      cancelledReservation.cancel.mock.invocationCallOrder.at(-1)!
    expect(removeOrder).toBeLessThan(cancelOrder)

    // 登録済みマークも破棄されるため、次の publish は onDisconnect を再登録する
    const before = h.onDisconnectMock.mock.calls.length
    await transport.publishChannel!('cursors', 'conn-1', '{"x":2}', {
      cleanup: 'disconnect',
    })
    expect(h.onDisconnectMock.mock.calls.length).toBe(before + 1)
  })

  it('subscribeChannel: added / changed を onChanged へ畳み、契約外 value は配送しない', async () => {
    h.pushKeys.push('conn-1')
    const { transport } = await connect()

    const onChanged = vi.fn()
    const onRemoved = vi.fn()
    transport.subscribeChannel!('cursors', { onChanged, onRemoved })

    const added = h.onChildAddedMock.mock.calls.at(-1)![1] as (snap: {
      key: string | null
      val: () => unknown
    }) => void
    const changed = h.onChildChangedMock.mock.calls.at(-1)![1] as typeof added
    const removed = h.onChildRemovedMock.mock.calls.at(-1)![1] as typeof added

    added({ key: 'a', val: () => '{"x":1}' })
    changed({ key: 'a', val: () => '{"x":2}' })
    changed({ key: 'b', val: () => 123 }) // 不透明文字列契約 (契約 14) 外
    removed({ key: 'a', val: () => null })

    expect(onChanged).toHaveBeenNthCalledWith(1, 'a', '{"x":1}')
    expect(onChanged).toHaveBeenNthCalledWith(2, 'a', '{"x":2}')
    expect(onChanged).toHaveBeenCalledTimes(2)
    expect(onRemoved).toHaveBeenCalledWith('a')
  })

  it("disconnect: cleanup 'disconnect' の channel value を明示切断でも削除する (契約 15)", async () => {
    h.pushKeys.push('conn-1')
    const { transport } = await connect()

    await transport.publishChannel!('cursors', 'conn-1', '{"x":1}', {
      cleanup: 'disconnect',
    })
    await transport.disconnect()

    expect(h.removeMock).toHaveBeenCalledWith(
      expect.objectContaining({
        path: `channels/${GROUP_ID}/cursors/conn-1`,
      }),
    )
    expect(h.removeMock).toHaveBeenCalledWith(
      expect.objectContaining({ path: `connections/${GROUP_ID}/conn-1` }),
    )
  })
})
