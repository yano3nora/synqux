import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMemoryHub } from '../testing/memory-hub.js'
import { selectIsHost } from './selectors.js'
import { createClient, settle, subscribeSettled } from './test-fixtures.js'
import type { SynquxTransport } from './types.js'

const GROUP_ID = 'group-session-boundary'

/**
 * session と任期の境界をまたぐ、host の裁定 fork と水位の読み直しの挙動。
 * 前の session や前の任期の処理は、次の裁定を進めても止めてもいけない
 */
describe('session の境界', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-12T00:00:00.000Z'))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  /** 止めた呼び出しを、あとで 1 回だけ進める */
  const createGate = () => {
    let open = (): void => undefined
    let waiting: Promise<void> | null = null
    return {
      hold: (): void => {
        waiting = new Promise<void>((resolve) => {
          open = resolve
        })
      },
      release: (): void => {
        waiting = null
        open()
      },
      pass: async (): Promise<void> => {
        await waiting
      },
    }
  }

  /** a と b の 2 端末。b が host になる。b の transport は wrap で差し替える */
  const arrange = async (
    wrap: (base: SynquxTransport) => SynquxTransport,
    wrapA: (base: SynquxTransport) => SynquxTransport = (base) => base,
  ) => {
    const hub = createMemoryHub()
    const baseB = hub.createTransport()
    const a = createClient(wrapA(hub.createTransport()))
    const b = createClient(wrap(baseB))
    await a.sync.subscribe({ store: a.store, groupId: GROUP_ID })
    await b.sync.subscribe({ store: b.store, groupId: GROUP_ID })
    await settle(10)
    expect(selectIsHost(b.store.getState())).toBe(true)

    return { hub, a, b }
  }

  it('前の任期に始めた水位の読み直しは、新しい任期の読み直しの代わりにならない', async () => {
    const gate = createGate()
    let loads = 0
    const { a, b } = await arrange((base) => ({
      ...base,
      loadSnapshot: async (key) => {
        loads += 1
        // 読んだ値を控えてから止める。遅れて届く応答は、前の任期の時点の snapshot である
        const stale = await base.loadSnapshot(key)
        await gate.pass()
        return stale
      },
    }))
    loads = 0

    // b は request 1 の裁定の前に水位を読み直す。応答は届かない
    gate.hold()
    a.store.dispatch({ type: 'game/increment', payload: 1 })
    await settle(5)
    expect(loads).toBe(1)

    // b が降格し、a が request 1 を裁定する。b は再昇格する
    await b.sync.setRole('guest')
    await settle(10)
    expect(a.store.getState().game.count).toBe(1)
    await b.sync.setRole('player')
    await settle(10)
    expect(selectIsHost(b.store.getState())).toBe(true)

    // 新しい任期の request 2 が届いた後で、前の任期の読み直しの応答が届く
    a.store.dispatch({ type: 'game/increment', payload: 10 })
    await settle(5)
    gate.release()
    await settle(30)

    // b は、新しい任期の読み直しを行ってから裁定する
    expect(loads).toBe(2)
    expect(a.store.getState().game.count).toBe(11)
    expect(b.store.getState().game.count).toBe(11)
  })

  it('session が無い間は、裁定 fork が request を裁定しない', async () => {
    // 裁定時刻の取得を止める。止めた promise を直接返し、解放から fork の再開までの
    // microtask を最小にする。teardown の窓は microtask 数個ぶんしかない
    let held: Promise<number> | null = null
    let release = (): void => undefined
    let responds = 0
    const { a, b } = await arrange((base) => ({
      ...base,
      serverNow: () => held ?? base.serverNow(),
      respondRequest: async (id, patch, expected) => {
        responds += 1
        return base.respondRequest(id, patch, expected)
      },
      // teardown は session を消した直後に、request の購読をやめる。fork をここで進める
      subscribeRequests: (options, handlers) => {
        const unsubscribe = base.subscribeRequests(options, handlers)
        return () => {
          release()
          unsubscribe()
        }
      },
    }))

    // b の裁定 fork は、裁定時刻の取得で止まる
    held = new Promise<number>((resolve) => {
      release = () => {
        held = null
        resolve(Date.now())
      }
    })
    a.store.dispatch({ type: 'game/increment', payload: 1 })
    await settle(5)
    expect(responds).toBe(0)

    // b は購読をやめる。fork は、session が消えて store が残る間に進む
    await b.sync.unsubscribe()
    await settle(30)

    // b は裁定していない。残った a が裁定する
    expect(responds).toBe(0)
    expect(a.store.getState().game.count).toBe(1)
  })

  it('前の session の respond が返らなくても、次の session は同じ request を裁定する', async () => {
    // 注入した respond の失敗は console.error へ出る (想定内)
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const gateA = createGate()
    let stuck = true
    let responds = 0
    const { a, b } = await arrange(
      (base) => ({
        ...base,
        respondRequest: async (id, patch, expected) => {
          responds += 1
          if (stuck) {
            // 前の session の respond は、結果を返さない
            await new Promise<never>(() => undefined)
          }
          return base.respondRequest(id, patch, expected)
        },
      }),
      // a の respond も止め、別の host の裁定を挟まない
      (base) => ({
        ...base,
        respondRequest: async (id, patch, expected) => {
          await gateA.pass()
          return base.respondRequest(id, patch, expected)
        },
      }),
    )

    gateA.hold()
    a.store.dispatch({ type: 'game/increment', payload: 1 })
    await settle(5)
    expect(responds).toBe(1)

    // b は respond を待ったまま、同じ group を再購読する
    await b.sync.unsubscribe()
    await settle(5)
    stuck = false
    await subscribeSettled(b, { groupId: GROUP_ID })
    await settle(30)
    expect(selectIsHost(b.store.getState())).toBe(true)

    // 次の session の fork が、同じ request を裁定する
    expect(responds).toBe(2)
    expect(b.store.getState().game.count).toBe(1)

    gateA.release()
    await settle(30)
    expect(a.store.getState().game.count).toBe(1)
    consoleError.mockRestore()
  })
})
