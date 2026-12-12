import {
  createListenerMiddleware,
  isAction,
  type Action,
  type Dispatch,
  type Middleware,
  type Reducer,
  type UnknownAction,
} from '@reduxjs/toolkit'
import { waitUntilOrFail } from '@yano3nora/ts-utils'
import {
  APPLIED_WINDOW_SIZE,
  createOrdering,
  type OrderingState,
} from './ordering.js'
import {
  generateActionHash,
  normalizeSyncedActionMeta,
  type SyncedAction,
  type SyncedValidate,
} from './action.js'
import {
  createChannelEngine,
  type SynquxChannel,
  type SynquxChannelOptions,
} from './channels.js'
import { findFirstDivergence } from './diff.js'
import { deriveHostId } from './host.js'
import { localStorageSnapshotStore } from './local-storage.js'
import { isSynquxAction } from './matchers.js'
import { selectIsHost, selectSelf } from './selectors.js'
import { createSnapshotThrottle } from './snapshot-throttle.js'
import { SYNCED_REQUEST_RULES, type SyncedRequest } from './synced-request.js'
import {
  buildSnapshotPayload,
  canonicalStringify,
  parseSnapshotPayload,
} from './snapshot.js'
import {
  synquxActions,
  synquxReducer,
  synquxRestored,
  type PendingRequest,
  type SynquxHealth,
  type SynquxMode,
  type SynquxPhase,
  type SynquxState,
} from './slice.js'
import {
  SYNQUX_SCHEMA_VERSION,
  type Peer,
  type PeerRole,
  type RequestEnvelope,
  type RespondExpectation,
  type Result,
  type SnapshotFence,
  type SnapshotStore,
  type SynquxActionMeta,
  type SynquxSynced,
  type SynquxTransport,
} from './types.js'

/**
 * 待機 fork の安全網タイムアウト (ms)
 *
 * fork の待機はイベント駆動 (waker) が主で、状態変化 (peer 増減・request 受信・
 * 適用完了) の notify で即時に再評価される。このタイムアウトは「notify の
 * 取りこぼし」に備えた保険であり、平常時のレイテンシには現れない
 */
const WAKE_FALLBACK_MS = 1000

/** gap の継続時間を評価する heartbeat 間隔。correctness には使わない */
const HEALTH_CHECK_INTERVAL_MS = 1000
/** 解決しない衝突を snapshot で照合する回数。判定できないまま超えたら諦める */
const RIVAL_CHECK_LIMIT = 3
/** host の slow 判定が見る ackMs の窓。これより古い値は判定から外す */
const SLOW_WINDOW_MS = 10_000

/**
 * 初回購読 barrier (ADR-0021 Decision 1) の待機上限。onReady を呼ばない旧 adapter
 * はこの timeout 経由で従来挙動 (即 live) へ縮退する — そのぶん subscribe の完了が
 * 遅くなる。timeout 後の gap は既存の health / recovery 機構が治す
 */
const INITIAL_BACKLOG_TIMEOUT_MS = 10_000

/**
 * `fire: 'persisted'` の watermark 未達 effect を warn + drop するまでの上限
 * (ADR-0021 Decision 3)。timeout で発火してしまうと reload 型 effect が保存を
 * 再び kill し得るため「発火しない」に倒す。fallback が欲しい rule は 'applied' を使う
 */
const PERSISTED_FIRE_TIMEOUT_MS = 30_000

/**
 * checkpoint 保存失敗の backoff retry (ADR-0021 Decision 4)。有限回で諦める —
 * 無限 retry は transport 障害時の帯域消費にしかならない (health 機構と同型の判断)
 */
const CHECKPOINT_RETRY_DELAYS_MS = [1_000, 2_000, 4_000]

/** snapshot payload の UTF-8 byte 数の計測用 (状態を持たない) */
const UTF8_ENCODER = new TextEncoder()

/** (ballot, appliedSeq) の辞書順比較。fencing (ADR-0011) と同一の順序 */
const compareFence = (a: SnapshotFence, b: SnapshotFence): number =>
  a.ballot !== b.ballot ? a.ballot - b.ballot : a.appliedSeq - b.appliedSeq

type PendingPersistedEffect = {
  fence: SnapshotFence
  fire: () => void
  timer: ReturnType<typeof setTimeout>
}

/**
 * session 寿命の同期状態 (SPEC.md「engine 状態の所有権」)。
 *
 * SubscriptionSession が所有し、session の破棄と同時に不可達になる — instance に
 * 置いて手動リセットする方式は「リセット振り付けの書き忘れ」という同型バグを
 * 繰り返し生んだ (ADR-0021 Implementation Notes) ため、session を跨いではならない
 * 状態はすべてここへ集約する。stale な非同期 task (旧 session の fork / checkpoint)
 * は自分が捕捉した session の state だけに触れるため、新 session を汚染できない
 */
type SessionSyncState = {
  /**
   * 「既裁定のまま added で届いた」envelope の replay 印 (ADR-0021 Decision 2)。
   * この印のある適用では listener を発火しない。同一 id の changed 受信
   * (契約 3 強化により added より後 = 購読後の新裁定) で印を外す
   */
  replayDeliveredIds: Set<RequestEnvelope['id']>

  /**
   * 初回購読 barrier (ADR-0021 Decision 1) の通過済みフラグ。checkpoint の
   * 適格条件 — barrier 前の昇格で保存すると初期 state で正しい旧 snapshot を
   * 上書きし得るため、通過前は checkpoint を一切実行しない
   */
  barrierPassed: boolean

  /**
   * この session で「同期対象 group の証拠」(snapshot load 成功 or envelope 受信)
   * を観測済みか。checkpoint のもう 1 つの適格条件 — ordering は group 進行として
   * instance に残るため、同一 instance を別 group へ再 subscribe した場合 (非サポート)
   * に前 group の進行を fence 追い越しと誤認して書き込む事故を防ぐ
   */
  observedSyncEvidence: boolean

  /**
   * 解決していない衝突。適用済みの seq に、未適用の裁定が直近適用窓の内側で
   * 残っている request の id と、次に照合する端末時刻、照合を試した回数。
   * 通常は敗者で、host の再裁定で解決する。自分が敗者を先に適用していた場合は
   * 再裁定が起きず、解決しない。どちらかは裁定印では決められないので、
   * health が snapshot で照合する
   */
  unresolvedRivals: Map<
    RequestEnvelope['id'],
    { nextCheckAt: number; attempts: number }
  >

  /** snapshot で照合済みの衝突。同じ裁定で照合を繰り返さない */
  checkedRivals: Set<RequestEnvelope['id']>

  /**
   * 永続化水位 (ADR-0021 Decision 3): 「(ballot, appliedSeq) がここまでの snapshot
   * は耐久化済み」の辞書順単調 max。情報源は (a) 自端末 persistSnapshot の
   * committed resolve、(b) transport.subscribeSnapshotFence、(c) load した
   * snapshot の fence (load できた = 耐久化済みの事実)
   */
  persistedWatermark: SnapshotFence

  /**
   * 耐久化済み appliedSeq の単調 max (ADR-0029)。persistedWatermark は辞書順
   * (ballot 優先) のため、高 ballot・低 seq の fence で appliedSeq が後退し得る。
   * catch-up barrier と gap 検知は「群が到達した位置」を忘れてはいけないので
   * seq 単独の max を別に持つ
   */
  maxPersistedAppliedSeq: number

  /**
   * host 昇格後に最新 snapshot の fence を読み直したか (ADR-0029 Decision 3)。
   * 降格で false に戻し、次の昇格で再度読み直す。読み直し中は共有 promise を
   * 全 fork が待つ
   */
  hostWatermarkRefreshed: boolean
  hostWatermarkRefresh: Promise<void> | null

  /** watermark 待ちの `fire: 'persisted'` effect queue */
  pendingPersistedEffects: Set<PendingPersistedEffect>

  /** standalone の persisted effect (persistLocalSnapshot の save settle 後に実行) */
  pendingStandalonePersisted: (() => void)[]

  /**
   * checkpoint の走行中ガード。session ごとに独立するため、旧 session の
   * 宙吊り task が新 session の checkpoint をブロックする構造が存在しない
   */
  checkpointRunning: boolean

  /**
   * 決定性検出網: host が試し実行した synced (canonical JSON) の request id 控え。
   * 全量 restore で古い土台の控えを破棄する。裁定印 (ballot / seq) も控え、
   * 別の host の裁定が適用されたときは比べない
   */
  expectedSyncedByRequest: Map<
    RequestEnvelope['id'],
    { ballot: number; seq: number; synced: string }
  >

  /**
   * この session で直前に commit した snapshot payload の UTF-8 byte 数
   * (inspections の帯域予測用、ADR-0030)。session 寿命 — 別 group の値を持ち込まない
   */
  lastSnapshotBytes: number

  /**
   * この端末が commit した respond の ack 待ち時間 (ackMs) と、ack 到着の単調時計の値。
   * host の slow 判定用。古い値は health timer が捨てる
   */
  ackSamples: { at: number; ackMs: number }[]

  /**
   * ack を待っている respond の送信開始の単調時計の値。ack が届く前でも slow を
   * 判定するために持つ。commit / 放棄のどちらでも必ず外す (残すと slow が戻らない)。
   * 降格を観測したら、すべて捨てる。前の任期の待ちは、host の遅延の合図にならない
   */
  pendingResponds: Map<RequestEnvelope['id'], number>

  /**
   * 降格を観測した回数。裁定 fork は裁定のときの値を控え、respond を送る前に比べる。
   * 値が変わっていたら、凍結済みの response は前の任期のものである
   */
  demotions: number
}

const createSessionSyncState = (): SessionSyncState => ({
  replayDeliveredIds: new Set(),
  barrierPassed: false,
  observedSyncEvidence: false,
  unresolvedRivals: new Map(),
  checkedRivals: new Set(),
  persistedWatermark: { ballot: 0, appliedSeq: 0 },
  maxPersistedAppliedSeq: 0,
  hostWatermarkRefreshed: false,
  hostWatermarkRefresh: null,
  pendingPersistedEffects: new Set(),
  pendingStandalonePersisted: [],
  checkpointRunning: false,
  expectedSyncedByRequest: new Map(),
  lastSnapshotBytes: 0,
  ackSamples: [],
  pendingResponds: new Map(),
  demotions: 0,
})

const updatePersistedWatermark = (
  syncState: SessionSyncState,
  fence: SnapshotFence,
): void => {
  syncState.maxPersistedAppliedSeq = Math.max(
    syncState.maxPersistedAppliedSeq,
    fence.appliedSeq,
  )
  if (compareFence(fence, syncState.persistedWatermark) <= 0) {
    return
  }

  syncState.persistedWatermark = {
    ballot: fence.ballot,
    appliedSeq: fence.appliedSeq,
  }
  // 重複・逆順の fence イベントは上の単調 max が吸収する。到達済み entry だけを
  // queue 順 (= 適用順) に実行する。iteration 中の delete は現在要素のみで安全
  for (const entry of syncState.pendingPersistedEffects) {
    if (compareFence(entry.fence, syncState.persistedWatermark) <= 0) {
      clearTimeout(entry.timer)
      syncState.pendingPersistedEffects.delete(entry)
      entry.fire()
    }
  }
}

const enqueuePersistedEffect = (
  syncState: SessionSyncState,
  fence: SnapshotFence,
  fire: () => void,
): void => {
  // 既達 (dual-host / checkpoint 先行で watermark が先に進んでいた) なら即実行
  if (compareFence(fence, syncState.persistedWatermark) <= 0) {
    fire()
    return
  }

  const entry: PendingPersistedEffect = {
    fence,
    fire,
    timer: setTimeout(() => {
      // 発火してしまうと 'persisted' の契約の嘘になる (reload 型 effect が保存を
      // 再び kill し得る) ため、warn + drop に倒す (ADR-0021 Decision 3)
      syncState.pendingPersistedEffects.delete(entry)
      console.warn(
        `[synqux] Dropped a "fire: 'persisted'" listener effect: the persisted watermark did not reach (ballot=${String(fence.ballot)}, seq=${String(fence.appliedSeq)}) within ${String(PERSISTED_FIRE_TIMEOUT_MS)}ms.`,
      )
    }, PERSISTED_FIRE_TIMEOUT_MS),
  }
  syncState.pendingPersistedEffects.add(entry)
}

/** peer の変更が slow だけか (slow 以外の属性がすべて同じ) */
const isSlowOnlyChange = (before: Peer, after: Peer): boolean => {
  const { slow: _before, ...restBefore } = before
  const { slow: _after, ...restAfter } = after
  const keys = new Set([...Object.keys(restBefore), ...Object.keys(restAfter)])
  return [...keys].every(
    (key) =>
      restBefore[key as keyof typeof restBefore] ===
      restAfter[key as keyof typeof restAfter],
  )
}

/** automation 評価で取得済みの serverNow を request 化へ引き渡す端末内 marker */
const AUTOMATION_REQUESTED_AT = Symbol('synqux.automationRequestedAt')

type DeliveryMeta = Required<
  Pick<
    SynquxActionMeta,
    | 'requestedBy'
    | 'dispatched'
    | 'responsedBy'
    | 'responsed'
    | 'ballot'
    | 'seq'
  >
> &
  Pick<SynquxActionMeta, 'replay'>

/** envelope を正として、host 試し実行と実配達へ同じ同期情報を載せる構築点。 */
const withDeliveryMeta = <TAction extends Action>(
  action: TAction,
  delivery: DeliveryMeta,
): TAction =>
  ({
    ...action,
    meta: {
      ...((action as UnknownAction).meta as SynquxActionMeta | undefined),
      ...delivery,
    },
  }) as TAction

const OK_HEALTH: SynquxHealth = {
  phase: 'ok',
  expectedSeq: null,
  maxSeenSeq: null,
  gapSince: null,
}

/**
 * イベント駆動待機のシグナル (ADR-0002 / イベント駆動化)
 * notify で全 waiter を起こす。timeout は安全網 (起きて再評価して損はない)
 *
 * export はユニットテスト用で、公開 API (src/index.ts) には含めない
 */
export const createWaker = () => {
  let waiters = new Set<() => void>()

  return {
    notify(): void {
      const pending = waiters
      waiters = new Set()
      for (const resolve of pending) {
        resolve()
      }
    },

    wait(timeoutMs: number): Promise<void> {
      return new Promise<void>((resolve) => {
        const done = (): void => {
          clearTimeout(timer)
          // timeout 経由でも自分を掃除する。notify 経由では既に新 Set に
          // 差し替わっているため delete は no-op (host 不在が長引いても
          // timeout 済み waiter が次の notify まで残留しない)
          waiters.delete(done)
          resolve()
        }
        const timer = setTimeout(done, timeoutMs)

        waiters.add(done)
      })
    },

    /** テスト用: 未解放 waiter 数 (メモリ有界性の検証にのみ使う) */
    waiterCount(): number {
      return waiters.size
    },
  }
}

export type CreateSynquxConfig<
  TRoot extends { synqux: SynquxState },
  TSynced extends SynquxSynced<TAction>,
  TAction extends Action,
> = {
  transport: SynquxTransport

  /** 何を request 化するか。consumer の synced domain action の判定述語 */
  isSyncedAction: (action: Action) => action is TAction

  /**
   * action type から validate 記法の validate を引く (ADR-0031 Decision 4)。
   * 定義の配線フェーズが registry から渡す。automations は発行前にこれを評価し、
   * 拒否される request を transport に流さない。裁定は従来どおり reducer の
   * 試し実行のみ。primitive 方式では省略 (pre-check なし)。
   * validate が理由を返した評価は、rule の発行時刻を更新しない
   */
  validatorOf?: (type: string) => SyncedValidate<TSynced, any> | undefined

  /** host が試し実行する判定器。通常 createSynquxRootReducer の返り値を渡す */
  rootReducer: Reducer<TRoot>

  /** 試し実行結果から result を読む位置。通常 createSynquxRootReducer の返り値を渡す */
  selectSynced: (root: TRoot) => TSynced

  /** subscribe 時の既定 mode。既定は synced */
  mode?: SynquxMode

  /**
   * stall 判定のヒステリシス ms。「観測済み最大 seq が appliedSeq を超えたまま
   * appliedSeq がこの時間進まない」で stalled になる。一時遅配を誤検知しない
   * 値にすること。端末ローカル時刻は通知用であり correctness には使わない。
   * 既定 30_000
   */
  stallAfterMs?: number

  /**
   * host の respond の ack 待ち時間 (ackMs) を「遅い」と判定するしきい値 ms。
   * 既定 1000。host は直近 10 秒の最大値がこの値を超える間、presence の `slow` を
   * true にする (`selectIsHostSlow` で全端末が読める)。裁定到達の調査記録
   * (inspections) も、この値を超えた裁定だけを残す
   */
  slowThresholdMs?: number

  /** readonly 端末などで request 送信自体を抑止する hook。既定は常に許可 */
  canRequest?: (root: TRoot) => boolean

  /**
   * standalone 時の synced state 永続化先。browser では省略時に localStorage を
   * 使い、false で明示的に無効化する。独自実装の SnapshotStore へ差し替え可能
   */
  localSnapshots?: SnapshotStore | false

  /**
   * 購読 phase の遷移通知。dataset 属性の付与 (E2E 用フラグ) など、接続状態に
   * 連動する定型処理を consumer の effect 監視なしで書くための hook。
   * 同値遷移では呼ばない
   */
  onPhaseChanged?: (phase: SynquxPhase) => void

  /**
   * subscribe の失敗・タイムアウト時の失敗遷移 (リロード案内等)。未設定のまま
   * 失敗すると「未接続なのに操作できるように見える」沈黙端末が残るため、
   * react consumer は必ず設定すること。手続き購読 (subscribe を直接 await する
   * 非 react consumer) がこれを設定した場合、呼び出し側の catch はログ程度に
   * 留めて政策を二重にしない。subscribe の rollback の後に呼ぶ。callback の
   * throw は握りつぶし、subscribe が返す元の失敗を変えない。二重購読と
   * 解除中の subscribe の拒否では呼ばない
   */
  onSubscribeFailed?: (error: unknown) => void

  /**
   * 自動回復に失敗し unrecoverable へ遷移した瞬間の通知 (リロード案内など
   * consumer の失敗遷移用)。unsubscribe まで再発火しない
   */
  onUnrecoverable?: () => void

  /**
   * host が synced state とサーバ時刻から評価する自動 dispatch rule。
   * canRequest が false の間は発行しない
   */
  automations?: SynquxAutomation<TSynced, TAction>[]

  /** 適用済み action に反応する live 配信専用 listener */
  listeners?: SynquxListener<TSynced, TAction>[]

  /**
   * host が外部 I/O をして結果を synced action にする request (ADR-0032)。
   * engine が timeout の automation と host の perform を内部で配線する。
   * automation は consumer の automations の後ろ、listener は consumer の
   * listeners の前に並ぶ。rule id は `synqux/request/${key}/timeout` と
   * `synqux/request/${key}/perform` で、consumer の rule と id の重複検査を共有する
   */
  requests?: SyncedRequest<TSynced>[]

  /**
   * host 生存監視 (ADR-0016)。host は heartbeatIntervalMs ごとに presence の
   * lastSeenAt をサーバ時刻で更新し、他端末は staleThresholdMs を超えて沈黙した
   * host を guest へ降格して host migration を促す (background tab の freeze 等で
   * 「presence は生きているが host が沈黙する」停止の恒久対策)。false で無効化。
   * 既定値 (30s / 180s) は ADR-0016 の実測に基づく。上書きする場合、
   * staleThresholdMs は「timer throttling 下の heartbeat 最悪間隔 (実測約 60s)」を
   * 十分上回る値にすること (throttle されているだけの機能する host を誤降格させない)
   */
  hostLiveness?: SynquxHostLiveness | false

  /**
   * 決定性検出網 (ADR-0001 Decision 8): host の試し実行結果と実適用後の synced を
   * 比較し、純粋性契約でも防げない非決定 reducer (Date.now / Math.random 等) を
   * dev モードで検出する。既定は NODE_ENV !== 'production'
   */
  devDeterminismCheck?: boolean

  /**
   * host の snapshot 保存 policy (ADR-0030)。既定は裁定ごとに全量保存。
   * snapshot が大きく裁定が頻繁な group では、host の上り socket に snapshot が
   * 積み上がり、同じ socket を通る respond まで遅れる (非 host 端末の反映遅延)。
   * throttleMs で window 内 1 回へ間引く。有効化の判断は inspections の
   * `snapshotBytes` × 裁定レートで行う (SPEC.md Trouble Shooting)
   */
  snapshot?: SynquxSnapshotPolicy<TAction>

  /**
   * 裁定到達の調査記録 (transport 契約 19、ADR-0030)。既定 true。transport が
   * inspectResponse を持つときだけ書き、false で omit する
   */
  inspections?: boolean
}

export type SynquxSnapshotPolicy<TAction extends Action> = {
  /**
   * 保存を間引く window ms。既定 0 = 間引かない。先頭は即時保存し、window 内の
   * 後続は最後の state だけを window 終了時に保存する。間引いた分は復帰時の
   * requests 再適用で追いつく。上限は `fire: 'persisted'` の drop 上限 (30s) の
   * 半分 — persisted listener の発火が window 分遅れるため
   */
  throttleMs?: number

  /** 間引き中でも即時保存する action の述語 (期の確定など、復帰点にしたい裁定) */
  flushOn?: (action: TAction) => boolean
}

export type SynquxHostLiveness = {
  /** host が lastSeenAt を touch する間隔 ms。既定 30_000 */
  heartbeatIntervalMs?: number

  /**
   * これを超えて heartbeat の無い host を降格する ms。既定 180_000。
   * heartbeatIntervalMs の 2 倍未満は、生成時に throw する。理由: 1 回の
   * heartbeat 欠落で降格し、dual-host 窓を無用に開く
   */
  staleThresholdMs?: number
}

export type SynquxAutomation<TSynced, TAction extends Action> = {
  /** rule の識別子。1 instance 内で一意であること */
  id: string

  /** action が必要かを synced state とサーバ基準時刻だけから判定する */
  when: (synced: TSynced, ctx: { now: number }) => boolean

  /** 通常の middleware 経路へ dispatch する synced action を構築する */
  action: (synced: TSynced) => TAction

  /** when が true のままの場合の再発行間隔。既定 1000ms。正の有限数以外は生成時に throw する */
  retryMs?: number
}

type SynquxListenerBase = {
  /** rule の識別子。1 instance 内で一意であること */
  id: string

  /** host 端末だけで発火するか、適用した全端末で発火するか */
  mode: 'host-only' | 'everyone'

  /**
   * effect の実行タイミング (ADR-0021 Decision 3)。既定 'applied' は適用直後。
   * 'persisted' は「永続化水位 (persisted watermark) がこの適用の裁定印
   * (ballot, seq) 以上に達してから」実行する。
   *
   * 【docs 契約 (ADR-0021 Decision 5)】スレッドを止める UI (alert / confirm) や
   * navigation (location.reload) を含む effect は 'persisted' の宣言を必須とし、
   * rule 配列の最後に置き、「以後の進行が止まってよい終端イベント」(reset 等) に
   * 限ること — 'applied' のまま宣言すると effect が host の snapshot 永続化を
   * kill し、リロード後の全量再配送と合わさって無限リロードを作り得る。
   *
   * 'persisted' が保証するのは「その fence の snapshot が耐久化された」ことだけで、
   * 正史確定・自 request の包含・cross-device の同時到達・必ず 1 回の実行は
   * 保証しない (watermark 未達は有界時間で warn + drop する)。match / host 判定 /
   * ctx は適用直後に評価・捕捉され、遅延するのは effect の実行だけ。
   * local action (scope: 'all') と localSnapshots 無効の standalone では
   * 'applied' と同義になる
   */
  fire?: 'applied' | 'persisted'
}

/**
 * listener effect が読める適用後 context。dispatch と locals は渡さない
 * (ADR-0017 Decision 6 / ADR-0020)。
 */
export type SynquxListenerContext<TSynced> = {
  /** 適用後の synced state */
  synced: TSynced

  /**
   * 自端末の presence peer (role ゲート等の判定用)。presence echo 未着の窓や
   * 未接続では null — null 時にどう倒すかは effect 側の判断とする。
   * role 省略の peer は host 導出と同じ既定 'player' として扱うこと
   * (selectSelfRole と同じ正規化: `self.role ?? 'player'`)
   */
  self: Peer | null
}

/**
 * 適用済み action に反応する live 配信専用 listener。
 * `scope: 'all'` は local action でも発火するが、synqux 内部 action では発火しない。
 * live ゲートと host ゲートは scope によらず適用される。exactly-once は保証しない
 * ため effect は冪等にし、effect から dispatch しないこと。throw / rejection は
 * engine が記録して握りつぶし、restore replay では発火しない。
 */
export type SynquxListener<
  TSynced,
  TAction extends Action,
> = SynquxListenerBase &
  (
    | {
        /** 既定 scope。適用された synced action だけを評価する */
        scope?: 'synced'
        match: (action: TAction) => boolean
        effect: (
          action: TAction,
          ctx: SynquxListenerContext<TSynced>,
        ) => void | Promise<void>
      }
    | {
        /** synced action と local action の両方を評価する */
        scope: 'all'
        match: (action: Action) => boolean
        effect: (
          action: Action,
          ctx: SynquxListenerContext<TSynced>,
        ) => void | Promise<void>
      }
  )

export type SynquxSubscribeOptions<TRoot, TSynced = never> = {
  store: {
    dispatch: Dispatch
    getState: () => TRoot
  }
  groupId: string
  role?: Peer['role']
  label?: Peer['label']

  /** この session の mode。instance の既定値を上書きする */
  mode?: SynquxMode

  /** standalone session の永続化を、この session に限り無効化する */
  localSnapshots?: false

  /**
   * standalone session の初期 synced state (tutorial 等の使い捨て session 用)。
   * restore 経路 (synquxRestored) で synced subtree を全量差し替える。
   *
   * - **standalone 限定**: synced session の正史は transport snapshot のため、
   *   mode 'synced' との併用は subscribe を reject する
   * - 指定時は localSnapshots の load を行わない (明示 > 永続)。localSnapshots
   *   有効と併用した場合は「seed を起点にした新規セーブの開始」になる
   * - result は restore と同じく除去される
   */
  seedSynced?: TSynced

  /**
   * subscribe 完了までの初期化 (接続確立・restore) の中断 (ADR-0012)。
   * 省略時は無期限に待つ — offline 起動は transport の自動再接続でそのまま
   * 復帰できるため、打ち切るかどうか・何秒待つかは consumer の UX 判断とする
   * (打ち切りたい場合は AbortSignal.timeout() 等を渡す)。
   * subscribe 完了後の切断には作用しない (返り値の unsubscribe を使う)
   */
  signal?: AbortSignal
}

export type Synqux<
  TRoot extends { synqux: SynquxState },
  TAction extends Action = Action,
  TSynced = never,
> = {
  /**
   * store 構築時に prepend する middleware 群
   * `getDefaultMiddleware().prepend(...sync.middlewares)` の形で、
   * 配列順 (meta 付与 → host 判定 fork → 適用 fork → request 化) を崩さないこと
   */
  middlewares: Middleware[]

  /** 予約 key `state.synqux` に mount する内部 slice (primitive 方式用) */
  reducer: Reducer<SynquxState>

  /**
   * store 構築用の rootReducer (現在の判定器へ委譲する安定関数)
   * createSynquxRootReducer の spread 方式だと consumer の手元に rootReducer が
   * 残らないため、configureStore への配線材料を instance 1 個に纏める。
   * 参照は instance 生涯で不変で、replaceRootReducer 後も委譲先だけが変わる
   * (この関数を store に配線していれば裁定側と適用側が構造的に同じ reducer を使う)
   */
  rootReducer: Reducer<TRoot>

  /**
   * 判定器 (rootReducer) を instance を生かしたまま差し替える。以後の host 試し
   * 実行 / standalone の seed teardown / rootReducer echo が next を使う。
   * 用途は dev の HMR (reducer module の再評価) — session・順序状態・middlewares
   * は据え置きで、ここで差し替わるのは reducer だけ (automations / listeners は
   * replaceRules)。
   * root の形 (syncedKey / locals の key) を変える差し替えは対象外 (instance を
   * 作り直す)。store 側の `replaceReducer` は新 slice の初期化目的で任意
   * (echo を配線済みなら適用側は自動で追従する)。
   * host として試し実行済み・未適用の裁定が残る間は反映を保留し、それらが
   * 捌けた時点で反映する (試し実行の結果 = snapshot / determinism の期待値と、
   * 実適用の reducer を同世代に保つため)。最後に渡した next だけが反映される
   */
  replaceRootReducer: (next: Reducer<TRoot>) => void

  /**
   * automations / listeners を instance を生かしたまま差し替える (dev の HMR 用)。
   * 省略した側は据え置き。validation (id 重複・retryMs・mode・
   * scope・fire) は createSynqux と同じで、失敗は throw し何も差し替えない。
   * - automations: session が live なら engine を再起動する。rule id ごとの
   *   発行時刻は引き継ぐ (retryMs 内の再発行を避ける)。再起動直後に when を
   *   満たす rule が発行され得るのは rejects-repeat 契約 (ADR-0007) の範囲内
   * - listeners: 次の適用から新 rule 群で発火する。fire: 'persisted' で待機中の
   *   効果は捕捉済みの旧 closure が 1 回走る
   * - requests: automations と listeners の両方の rule 群を作り直す
   * middlewares / transport は据え置き (consumer 側で full reload に落とす)。
   * method 記法なのは TSynced の variance 互換 (TSynced 省略 = never の注釈へ
   * 代入可能) を保つため — property 記法だと引数の TSynced が反変で衝突する
   */
  replaceRules(next: {
    automations?: SynquxAutomation<TSynced, TAction>[]
    listeners?: SynquxListener<TSynced, TAction>[]
    requests?: SyncedRequest<TSynced>[]
  }): void

  /**
   * presence 登録 → snapshot restore → requests 購読を開始する
   * standalone 時は transport に触れず localSnapshots から
   * restore だけ行う。初期化中・購読中・teardown 中の再 subscribe は拒否する。
   * 返り値で購読破棄 + presence 解除を行う。
   * NOTE 同一 instance の**別 groupId** への再 subscribe は非サポート (順序状態が
   * instance に残るため desync する)。group を跨ぐときは instance を作り直すこと
   */
  subscribe: (
    options: SynquxSubscribeOptions<TRoot, TSynced>,
  ) => Promise<() => Promise<void>>

  /**
   * 現在の session の購読破棄 + presence 解除を完了まで待つ。
   * 未 subscribe は no-op。subscribe 初期化中の中断には options.signal を使う。
   */
  unsubscribe: () => Promise<void>

  /**
   * 自端末の role を presence 上で切り替える。
   * subscribe 中でなければ throw。standalone 時は no-op。
   * state 上の現在 role と同値なら transport 更新もしない。presence 反映ラグの
   * 窓では同値の重複 updateSelf が残り得るが、in-place 同値書き込みで無害
   */
  setRole: (role: PeerRole) => Promise<void>

  /**
   * synced action を dispatch し、その裁定結果を自端末で処理し終えるまで待つ。
   * success / error はいずれも resolve し、全端末での適用完了は保証しない。
   * 未 subscribe は throw する。synced でない action は即 reject する。
   * synced の session で canRequest が false の間も、request にならず解決
   * できないため即 reject する。standalone 中は canRequest を見ず、local に
   * 即時適用した result で resolve する。
   */
  dispatchAndWait: (
    action: TAction,
    options?: { signal?: AbortSignal },
  ) => Promise<Result<TAction>>

  /**
   * 裁定なし高頻度同期チャネル (LWW KV、ADR-0028) の取得。カーソル座標・
   * ドラッグ中座標など「per-key の最新値だけが意味を持つ非永続データ」用で、
   * Redux store を通さない (React binding は consumer 責務)。
   * 同名は同一 handle を返す (options が異なると throw)。handle は session を
   * 跨いで生存し、publish は session 未開始の間 drop、subscribe の登録は
   * session 開始で自動 attach・終了で detach される。
   * channels 未対応 transport では synced session で使えない (fail-fast)
   */
  channel: <TValue>(
    name: string,
    options?: SynquxChannelOptions,
  ) => SynquxChannel<TValue>
}

export const createSynqux = <
  TRoot extends { synqux: SynquxState },
  TSynced extends SynquxSynced<TAction>,
  TAction extends Action,
>(
  config: CreateSynquxConfig<TRoot, TSynced, TAction>,
): Synqux<TRoot, TAction, TSynced> => {
  const { transport } = config
  // 判定器は差し替え可能 (replaceRootReducer)。closure 内の全参照はこの変数経由。
  // host の裁定は「試し実行 → respond (await) → snapshot 保存 (await) → 自端末
  // 適用」と await を跨ぐため、その途中で差し替えると試し実行 (snapshot /
  // determinism の期待値) と実適用の reducer が乖離する。試し実行済みで未適用の
  // 裁定が残る間は差し替えを保留し、全て捌けた時点で反映する
  let rootReducer: Reducer<TRoot> = config.rootReducer
  let pendingRootReducer: Reducer<TRoot> | null = null
  // 値は、登録した裁定 fork の session の世代。前の世代の fork が遅れて終わっても、
  // 次の世代の fork の登録を消さない
  const inflightAdjudications = new Map<RequestEnvelope['id'], number>()
  const settleRootReducer = (): void => {
    if (inflightAdjudications.size === 0 && pendingRootReducer) {
      rootReducer = pendingRootReducer
      pendingRootReducer = null
    }
  }
  const channelEngine = createChannelEngine(transport)
  const instanceMode = config.mode ?? 'synced'
  const canRequest = config.canRequest ?? (() => true)
  const stallAfterMs = config.stallAfterMs ?? 30_000
  const slowThresholdMs = config.slowThresholdMs ?? 1000
  if (!Number.isFinite(slowThresholdMs) || slowThresholdMs < 0) {
    throw new Error('slowThresholdMs must be a non-negative finite number')
  }
  // automations / listeners は差し替え可能 (replaceRules)。閉包内の参照は全て
  // この変数経由。validation は create 時と差し替え時で同じ関数を通す
  const validateAutomations = (
    list: SynquxAutomation<TSynced, TAction>[],
  ): void => {
    const ids = new Set<string>()
    for (const automation of list) {
      if (ids.has(automation.id)) {
        throw new Error(`Duplicate SynquxAutomation id: ${automation.id}`)
      }
      ids.add(automation.id)

      if (
        automation.retryMs !== undefined &&
        (!Number.isFinite(automation.retryMs) || automation.retryMs <= 0)
      ) {
        throw new Error(
          `SynquxAutomation retryMs must be a positive finite number: ${automation.id}`,
        )
      }
    }
  }
  const validateListeners = (
    list: SynquxListener<TSynced, TAction>[],
  ): void => {
    const ids = new Set<string>()
    for (const listener of list) {
      if (ids.has(listener.id)) {
        throw new Error(`Duplicate SynquxListener id: ${listener.id}`)
      }
      ids.add(listener.id)

      if (listener.mode !== 'host-only' && listener.mode !== 'everyone') {
        throw new Error(`Invalid SynquxListener mode: ${String(listener.mode)}`)
      }

      if (
        listener.scope !== undefined &&
        listener.scope !== 'synced' &&
        listener.scope !== 'all'
      ) {
        throw new Error(
          `Invalid SynquxListener scope: ${String(listener.scope)}`,
        )
      }

      if (
        listener.fire !== undefined &&
        listener.fire !== 'applied' &&
        listener.fire !== 'persisted'
      ) {
        throw new Error(`Invalid SynquxListener fire: ${String(listener.fire)}`)
      }
    }
  }
  // requests の rule は consumer の rule と同じ engine に載せる。listener は先頭に
  // 置く。理由: 末尾は reload などの終端 listener の置き場 (ADR-0021 Decision 5)
  let configAutomations = config.automations ?? []
  let configListeners = config.listeners ?? []
  let requests = config.requests ?? []
  const composeAutomations = () => [
    ...configAutomations,
    ...requests.map(
      (request) =>
        request[SYNCED_REQUEST_RULES].automation as SynquxAutomation<
          TSynced,
          TAction
        >,
    ),
  ]
  const composeListeners = () => [
    ...requests.map(
      (request) =>
        request[SYNCED_REQUEST_RULES].listener(
          dispatchToCurrentSession,
        ) as SynquxListener<TSynced, TAction>,
    ),
    ...configListeners,
  ]
  /** perform の結果は開始時の session にだけ流す (unsubscribe 後・別 session では捨てる) */
  const dispatchToCurrentSession = () => {
    const target = session
    if (!target) {
      return null
    }

    // 送信の失敗は記録だけする。結果が届かなければ timeout の aborted が拾う
    return (action: Action) => {
      if (session === target) {
        void Promise.resolve(target.store.dispatch(action)).catch(
          (error: unknown) => console.error(error),
        )
      }
    }
  }
  let automations = composeAutomations()
  let listeners = composeListeners()
  let hasAllScopeListeners = listeners.some(
    (listener) => listener.scope === 'all',
  )
  validateAutomations(automations)
  validateListeners(listeners)
  const instanceLocalSnapshots = (() => {
    if (config.localSnapshots === false) {
      return undefined
    }
    if (config.localSnapshots) {
      return config.localSnapshots
    }
    // core の型環境は WebWorker も含み `window` global を前提にしないため、
    // globalThis 上の browser window を構造型で確認する。
    const browserWindow = (
      globalThis as { window?: { localStorage: typeof localStorage } }
    ).window
    if (browserWindow === undefined) {
      return undefined
    }

    try {
      // localStorage は存在しても SecurityError や容量制限で使用不能な環境がある。
      // create 時に一度だけ実書き込みで確認し、失敗時は永続化なしへ退避する。
      const probeKey = `__synqux_storage_probe__${Math.random().toString(36)}`
      browserWindow.localStorage.setItem(probeKey, probeKey)
      browserWindow.localStorage.removeItem(probeKey)
      return localStorageSnapshotStore()
    } catch {
      return undefined
    }
  })()
  const hostLiveness =
    config.hostLiveness === false
      ? (false as const)
      : {
          heartbeatIntervalMs:
            config.hostLiveness?.heartbeatIntervalMs ?? 30_000,
          staleThresholdMs: config.hostLiveness?.staleThresholdMs ?? 180_000,
        }

  if (hostLiveness !== false) {
    for (const [key, value] of Object.entries(hostLiveness)) {
      if (!Number.isFinite(value) || value <= 0) {
        throw new Error(`hostLiveness.${key} must be a positive finite number`)
      }
    }
    // 1 回の heartbeat 欠落 (書き込み失敗等) で即 demote になる設定は dual-host 窓を
    // 無用に開くだけなので、生成時に拒否する
    if (hostLiveness.staleThresholdMs < hostLiveness.heartbeatIntervalMs * 2) {
      throw new Error(
        'hostLiveness.staleThresholdMs must be at least twice heartbeatIntervalMs',
      )
    }
  }

  // ---------------------------------------------------------------
  // engine 状態の所有権 (SPEC.md「engine 状態の所有権」を正とする)
  // - instance 寿命: waker / hostForkActive / sessionGeneration / phase 通知 dedup 等の機構部品
  // - group 進行: ordering / lastPrunedBeforeSeq (session を跨いで持ち越す。
  //   同一 instance の別 group 再利用は非サポート — subscribe の JSDoc 参照)
  // - session 寿命: SessionSyncState (SubscriptionSession が所有)
  // ---------------------------------------------------------------

  // 処理済みリスト等の順序状態は group 進行としてインスタンス内部に持つ (Decision 3)
  const ordering = createOrdering()
  let lastPrunedBeforeSeq = 0

  // 待機 fork をイベントで起こすシグナル。notify 点は「state 変化 = 再評価に
  // 値する事象」に限る: peer 増減 / request 受信 / 適用完了
  const waker = createWaker()

  const devDeterminismCheck =
    config.devDeterminismCheck ??
    (typeof process !== 'undefined' && process.env.NODE_ENV !== 'production')

  // snapshot policy (ADR-0030)。throttle は instance 寿命 — 保留 run は裁定元
  // session を閉包で捕捉し、session 跨ぎは run 側の同一性検査で無効化する
  const snapshotThrottleMs = config.snapshot?.throttleMs ?? 0
  if (
    !Number.isFinite(snapshotThrottleMs) ||
    snapshotThrottleMs < 0 ||
    snapshotThrottleMs >= PERSISTED_FIRE_TIMEOUT_MS / 2
  ) {
    throw new Error(
      `snapshot.throttleMs must be a finite number in [0, ${String(PERSISTED_FIRE_TIMEOUT_MS / 2)})`,
    )
  }
  const snapshotFlushOn = config.snapshot?.flushOn ?? (() => false)
  const snapshotThrottle = createSnapshotThrottle(snapshotThrottleMs)
  const inspectionsEnabled = config.inspections ?? true

  const formatDivergedValue = (value: unknown): string => {
    const json = JSON.stringify(value)
    const rendered = json === undefined ? 'undefined' : json
    return rendered.length > 200 ? `${rendered.slice(0, 200)}...` : rendered
  }

  /**
   * 決定性検出網: host が試し実行した synced (canonical JSON) を session の控えと
   * 比較する。差分 = reducer が非決定 (Date.now / Math.random 等を読んでいる) 疑い。
   * 自端末が host のときのみ働く best-effort な検出であり、
   * 同期の正しさ自体はこの検査に依存しない
   */
  const verifyDeterminism = (
    id: RequestEnvelope['id'],
    actual: TSynced,
    applied: Pick<RequestEnvelope, 'ballot' | 'seq' | 'responsedBy'>,
    selfId: Peer['id'] | null,
  ): void => {
    const trial = session?.syncState.expectedSyncedByRequest.get(id)

    if (trial === undefined) {
      return
    }

    session?.syncState.expectedSyncedByRequest.delete(id)

    // 適用されたのが自分の裁定でなければ比べない。respond の送信中に別の host の
    // 裁定が適用されると、試し実行とは裁定印 (responsed 等) が違って当然である
    if (
      applied.responsedBy !== selfId ||
      applied.ballot !== trial.ballot ||
      applied.seq !== trial.seq
    ) {
      return
    }

    const expected = trial.synced

    const canonicalActual = canonicalStringify(actual)

    if (expected !== canonicalActual) {
      const divergence = findFirstDivergence(
        JSON.parse(expected),
        JSON.parse(canonicalActual),
      )
      const path = divergence?.path || '(root)'
      const expectedValue = formatDivergedValue(divergence?.expected)
      const actualValue = formatDivergedValue(divergence?.actual)

      console.error(
        `[synqux] Determinism check failed for request ${id}: ` +
          'the state applied locally differs from the host trial run. ' +
          'A synced reducer is probably non-deterministic (Date.now / Math.random / external reads). ' +
          `synced diverged at "${path}": expected ${expectedValue}, actual ${actualValue}`,
      )
    }
  }

  type PendingDispatch = {
    resolve: (result: Result<TAction>) => void
    reject: (reason: unknown) => void
    removeAbortListener: () => void
  }
  type SubscriptionSession = {
    groupId: string
    store: SynquxSubscribeOptions<TRoot>['store']
    mode: SynquxMode
    localSnapshots: SnapshotStore | undefined
    pendingDispatches: Map<string, PendingDispatch>
    /** session 寿命の同期状態。session と共に生まれ、破棄と同時に不可達になる */
    syncState: SessionSyncState
    /** instance method と subscribe の返り値 closure が共有する session 固有 teardown */
    teardown: () => Promise<void>
  }

  // subscribe 後に確定する購読セッション。待機 resolver も session と共に破棄する。
  let session: SubscriptionSession | null = null
  // endSubscriptionSession 後も続く非同期 cleanup を idle と誤認しないため、
  // session とは別に instance 全体で現在の teardown を追跡する。
  let teardownInFlight: Promise<void> | null = null
  // session 確定前の await 中も、同一 instance の並行初期化を同期的に拒否する
  let subscribing = false
  // phase dispatch と外部通知を同じ遷移点へ集約する。sessionEnded が state を先に
  // idle へ戻す cleanup 順でも、通知済み値を基準に idle を一度だけ通知できる。
  let lastNotifiedPhase: SynquxPhase = 'idle'
  const changePhase = (
    store: SynquxSubscribeOptions<TRoot>['store'],
    phase: SynquxPhase,
  ): void => {
    if (lastNotifiedPhase === phase) {
      return
    }

    store.dispatch(synquxActions.phaseChanged(phase))
    lastNotifiedPhase = phase
    try {
      config.onPhaseChanged?.(phase)
    } catch (error) {
      // dataset 更新等の consumer callback が投げても、購読の初期化・cleanup を
      // 中断して phase と実セッションを食い違わせない。
      console.error(error)
    }
  }

  const resultHash = (result: Result): string | undefined =>
    ((result.action as UnknownAction).meta as SynquxActionMeta | undefined)
      ?.hash

  const resolvePendingDispatch = (result: Result | null | undefined): void => {
    if (!session || !result) {
      return
    }

    const hash = resultHash(result)
    if (!hash) {
      return
    }

    const pending = session.pendingDispatches.get(hash)
    if (!pending) {
      return
    }

    session.pendingDispatches.delete(hash)
    pending.removeAbortListener()
    pending.resolve(result as Result<TAction>)
  }

  /**
   * session の世代の番号。session の終了で進める。裁定 fork は起動のときの値を控え、
   * 値が変わったら終わる。session の object で比べないのは、購読の開始と同期に added を
   * 配送する adapter では、fork の起動が session の代入より前になるからである
   */
  let sessionGeneration = 0

  const endSubscriptionSession = (
    subscriptionSession: SubscriptionSession,
  ): void => {
    if (session !== subscriptionSession) {
      return
    }

    session = null
    sessionGeneration += 1
    // 前の世代の fork の登録を捨てる。respond の結果が返らない fork は finally に
    // 来ないので、ここで捨てないと登録が残る。保留中の判定器の差し替えも進める
    hostForkActive.clear()
    inflightAdjudications.clear()
    settleRootReducer()
    // 送信中の裁定は、fork が session の違いで放棄する。発行はここで捨てる
    ordering.abandonIssue()
    const error = new Error('synqux was unsubscribed before dispatch completed')
    for (const pending of subscriptionSession.pendingDispatches.values()) {
      pending.removeAbortListener()
      pending.reject(error)
    }
    subscriptionSession.pendingDispatches.clear()
  }

  // action 適用 middleware から、現在の subscribe session に属する engine だけを
  // 起こす。未 subscribe / unsubscribe 後は no-op に戻して session leak を防ぐ。
  let evaluateAutomationsAfterApply: () => void = () => undefined
  // 起動中の automation engine。replaceRules が rule 群の差し替え後に再起動する
  let automationEngine: { stop: () => void; restart: () => void } | null = null

  /** automations / listeners が共有する presence 由来の host 判定。 */
  const isSelfHost = (root: TRoot): boolean => {
    if (root.synqux.mode === 'standalone') {
      return true
    }

    const { selfId, entities } = root.synqux.connections
    return !!selfId && deriveHostId(Object.values(entities)) === selfId
  }

  /** rule の match を失敗隔離して評価する (throw は不一致扱い)。 */
  const matchesListener = <TListenerAction extends Action>(
    listener: { match: (action: TListenerAction) => boolean },
    action: TListenerAction,
  ): boolean => {
    try {
      return listener.match(action)
    } catch (error) {
      console.error(error)
      return false
    }
  }

  /** effect を失敗隔離して fire-and-forget で起動する。 */
  const runListenerEffect = <TListenerAction extends Action>(
    listener: {
      effect: (
        action: TListenerAction,
        ctx: SynquxListenerContext<TSynced>,
      ) => void | Promise<void>
    },
    action: TListenerAction,
    ctx: SynquxListenerContext<TSynced>,
  ): void => {
    try {
      void Promise.resolve(listener.effect(action, ctx)).catch(
        (error: unknown) => console.error(error),
      )
    } catch (error) {
      console.error(error)
    }
  }

  /**
   * 実適用後かつ live の action だけを配列順に評価する。local action は opt-in
   * rule だけへ渡し、内部 action は consumer の matcher へ公開しない。
   * replay 印のある適用 (既裁定のまま added で届いた envelope) では発火しない —
   * これが replay 非発火の正であり、phase ゲートは防衛線 (ADR-0021 Decision 2)
   */
  const fireListenersAfterApply = (
    root: TRoot,
    action: Action,
    isSynced: boolean,
  ): void => {
    const meta = (action as UnknownAction).meta as SynquxActionMeta | undefined

    if (
      listeners.length === 0 ||
      meta?.replay === true ||
      root.synqux.phase !== 'live' ||
      (!isSynced && !hasAllScopeListeners) ||
      (!isSynced && isSynquxAction(action))
    ) {
      return
    }

    // 1 発火点につき ctx の導出は 1 回だけ行い、全 rule で適用後 state を共有する。
    // fire: 'persisted' でも match / host 判定 / ctx はここ (適用直後) で評価・
    // 捕捉し、遅延するのは effect の実行だけ (ADR-0021 Decision 3)
    const ctx: SynquxListenerContext<TSynced> = {
      synced: config.selectSynced(root),
      self: selectSelf(root),
    }
    const isStandalone = root.synqux.mode === 'standalone'

    for (const listener of listeners) {
      if (!isSynced && listener.scope !== 'all') {
        continue
      }

      if (listener.mode === 'host-only' && !isSelfHost(root)) {
        continue
      }

      let matched: boolean
      let fire: () => void
      if (listener.scope === 'all') {
        matched = matchesListener(listener, action)
        fire = () => runListenerEffect(listener, action, ctx)
      } else {
        // isSyncedAction が保証した境界でだけ domain action へ戻す。
        const syncedAction = action as TAction
        matched = matchesListener(listener, syncedAction)
        fire = () => runListenerEffect(listener, syncedAction, ctx)
      }

      if (!matched) {
        continue
      }

      // local action (scope 'all') は seq も persist も存在しないため
      // 'persisted' でも 'applied' と同義で適用直後に実行する
      if ((listener.fire ?? 'applied') === 'applied' || !isSynced) {
        fire()
        continue
      }

      if (isStandalone) {
        // standalone は persistLocalSnapshot の save 試行 settle 後に実行する。
        // localSnapshots 無効の session は永続化対象がなく適用直後に実行する
        if (session?.localSnapshots) {
          session.syncState.pendingStandalonePersisted.push(fire)
        } else {
          fire()
        }
        continue
      }

      if (session && meta?.ballot !== undefined && meta.seq !== undefined) {
        enqueuePersistedEffect(
          session.syncState,
          { ballot: meta.ballot, appliedSeq: meta.seq },
          fire,
        )
      } else {
        // 裁定印なしの synced 適用は synced session では発生しない想定の防御
        fire()
      }
    }
  }

  /**
   * snapshot checkpoint (ADR-0021 Decision 4): 「裁定時に persist」だけでは host が
   * persist 前に死んだとき誰も snapshot を進める者がいない (reset reload ループの
   * 持続条件)。host は barrier 通過後、自分の local fence が durable watermark を
   * 辞書順で追い越しているとき checkpoint として persistSnapshot を試みる。
   * 到達性は best-effort — 有限回の backoff retry で諦める
   */
  const maybeCheckpoint = (root: TRoot): void => {
    const subscriptionSession = session
    if (
      !subscriptionSession ||
      subscriptionSession.mode !== 'synced' ||
      !subscriptionSession.syncState.barrierPassed ||
      !subscriptionSession.syncState.observedSyncEvidence ||
      subscriptionSession.syncState.checkpointRunning ||
      !isSelfHost(root)
    ) {
      return
    }

    const local = ordering.state()
    // 同値 fence では保存しない (ballot インフレと無駄 write の抑止)。fencing の
    // 同値受理により、追い越しがあるときだけ保存すれば保存地点の単調性は保たれる。
    // appliedSeq 単独比較にしないこと — 旧 ballot の分岐 (appliedSeq だけ先行) で
    // 正史 snapshot を上書きしないため
    if (
      compareFence(
        { ballot: local.ballot, appliedSeq: local.appliedSeq },
        subscriptionSession.syncState.persistedWatermark,
      ) <= 0
    ) {
      return
    }

    subscriptionSession.syncState.checkpointRunning = true
    void (async () => {
      try {
        // barrier 通過後に hosting ballot を確立してから保存する (Decision 4)。
        // 保存内容は評価固定し、retry でも同じ (state, fence) を書く
        ordering.beginHosting()
        const orderingState = ordering.state()
        const synced = config.selectSynced(subscriptionSession.store.getState())

        for (let attempt = 0; ; attempt += 1) {
          if (
            session !== subscriptionSession ||
            !isSelfHost(subscriptionSession.store.getState())
          ) {
            return
          }

          try {
            const saved = await persistSnapshot(synced, orderingState)
            if (saved) {
              // watermark は自 session の state にのみ反映する (旧 task が
              // 新 session を汚染できない構造)
              updatePersistedWatermark(subscriptionSession.syncState, {
                ballot: orderingState.ballot,
                appliedSeq: orderingState.appliedSeq,
              })
            }
            // false = fenced-out (他所でより新しい保存が確定済み) も終了でよい
            return
          } catch (error) {
            console.error(error)
            const delay = CHECKPOINT_RETRY_DELAYS_MS[attempt]
            if (delay === undefined) {
              return
            }
            await new Promise<void>((resolve) => setTimeout(resolve, delay))
          }
        }
      } finally {
        // 自分が捕捉した session の flag だけを畳む (session 独立で越境しない)
        subscriptionSession.syncState.checkpointRunning = false
      }
    })()
  }

  type SubscribeCleanup = () => void | Promise<void>

  /**
   * 初期化と通常 unsubscribe で同じ逆順 cleanup を使う。rollback 時は個々の
   * cleanup 失敗を記録して続行し、呼び出し元が初期化時の元 error を rethrow する。
   */
  const runSubscribeCleanups = async (
    cleanups: readonly SubscribeCleanup[],
    rethrowCleanupFailure: boolean,
  ): Promise<void> => {
    let firstCleanupError: unknown

    for (const cleanup of [...cleanups].reverse()) {
      try {
        await cleanup()
      } catch (error) {
        console.error(error)
        firstCleanupError ??= error
      }
    }

    if (rethrowCleanupFailure && firstCleanupError !== undefined) {
      throw firstCleanupError
    }
  }

  type SubscriptionSessionOptions = Omit<SubscriptionSession, 'teardown'>

  /**
   * teardown Promise を session に閉じ込め、並行呼び出し・stale closure の再実行を
   * 同じ結果へ合流させる。Promise の確定と cleanup 開始の間に await は挟まない。
   */
  const createSubscriptionSession = (
    options: SubscriptionSessionOptions,
    cleanups: readonly SubscribeCleanup[],
  ): SubscriptionSession => {
    let teardownPromise: Promise<void> | null = null
    const teardown = (): Promise<void> => {
      if (!teardownPromise) {
        teardownPromise = runSubscribeCleanups(cleanups, true)
        teardownInFlight = teardownPromise

        const trackedPromise = teardownPromise
        const clearTeardownInFlight = (): void => {
          // stale session の settle が後続 session の追跡を消さないよう、
          // 登録した Promise 自身との identity で守る。
          if (teardownInFlight === trackedPromise) {
            teardownInFlight = null
          }
        }
        // finally() は戻り値に新しい reject を作るため、両経路を同じ
        // handler で購読し、cleanup 失敗時も unhandled rejection を増やさない。
        void trackedPromise.then(clearTeardownInFlight, clearTeardownInFlight)
      }
      return teardownPromise
    }

    return { ...options, teardown }
  }

  /**
   * 「いつ永続化するか」の policy 点 (Decision 11)
   * v1 は移植元踏襲で「受理 request ごと」(host) /「適用 action ごと」(standalone)。
   * throttle 等の変更はこの 2 関数だけを差し替える
   */
  const persistSnapshot = async (
    synced: TSynced,
    orderingState: OrderingState,
  ): Promise<boolean> => {
    if (!session) {
      return false
    }

    const persistingSession = session
    const payload = buildSnapshotPayload({ synced, ordering: orderingState })
    const saved = await transport.saveSnapshot(
      persistingSession.groupId,
      payload,
      {
        ballot: orderingState.ballot,
        appliedSeq: orderingState.appliedSeq,
      },
    )
    if (saved) {
      // 帯域の予測指標なので wire に載る UTF-8 の byte 数で持つ (string.length は
      // UTF-16 code unit 数で、日本語を含む state では過小になる)
      persistingSession.syncState.lastSnapshotBytes =
        UTF8_ENCODER.encode(payload).byteLength
    }
    return saved
  }

  const persistLocalSnapshot = (root: TRoot): void => {
    if (!session || session.mode !== 'standalone' || !session.localSnapshots) {
      return
    }

    // この適用で queue された persisted effect は save 試行の settle 後に実行する
    // (ADR-0021 Decision 3)。effect 同期実行のままでは navigation する effect が
    // save より先に走り、standalone でも保存を kill できてしまうため
    const deferredEffects =
      session.syncState.pendingStandalonePersisted.splice(0)

    const orderingState = ordering.state()
    // 移植元 saveGameState 踏襲で失敗は握りつぶす (standalone 永続化は best effort)
    void Promise.resolve(
      session.localSnapshots.saveSnapshot(
        session.groupId,
        buildSnapshotPayload({
          synced: config.selectSynced(root),
          ordering: orderingState,
        }),
        {
          ballot: orderingState.ballot,
          appliedSeq: orderingState.appliedSeq,
        },
      ),
    )
      .catch((e: unknown) => console.error(e))
      .then(() => {
        for (const fire of deferredEffects) {
          fire()
        }
      })
  }

  // ---------------------------------------------------------------
  // 封筒の直列化・復元 (形状保存問題を core で一度だけ解く)
  // ---------------------------------------------------------------

  const serializeResult = (result: Result): string =>
    JSON.stringify({
      ...result,
      action: {
        ...result.action,
        // 永続化不要 & 重たい root を除去 (undefined は stringify で消える)
        meta: {
          ...((result.action as UnknownAction).meta as SynquxActionMeta),
          root: undefined,
        },
      },
    })

  const parseEnvelope = (envelope: RequestEnvelope): PendingRequest => ({
    id: envelope.id,
    requested: envelope.requested,
    requestedBy: envelope.requestedBy,
    responsedBy: envelope.responsedBy,
    responsed: envelope.responsed,
    ballot: envelope.ballot,
    seq: envelope.seq,
    action: {
      type: envelope.action.type,
      payload:
        envelope.action.payload === undefined
          ? undefined
          : JSON.parse(envelope.action.payload),
      meta: envelope.action.meta,
    },
    result:
      envelope.result === undefined
        ? undefined
        : (JSON.parse(envelope.result) as Result),
  })

  /**
   * result.log の console 出力 (ADR-0008)。出力は synqux の責務で、
   * targets 準拠 (空 = standalone 扱いで無条件出力) で自端末宛てのみ出す
   */
  const emitLog = (root: TRoot, result: Result): void => {
    if (!result.log) {
      return
    }

    const selfId = root.synqux.connections.selfId
    if (
      result.targets.length > 0 &&
      (!selfId || !result.targets.includes(selfId))
    ) {
      return
    }

    if (result.type === 'error') {
      console.error(result.log)
    } else {
      console.log(result.log)
    }
  }

  /**
   * 適用済み synced action が生んだ result の log を出力する。
   * host の試し実行は middleware を通らないため二重出力しない。過去 result の
   * 再出力は「直前 dispatch と同一 hash の result か」で防ぐ
   */
  const emitAppliedResultLog = (root: TRoot, action: UnknownAction): void => {
    const result = config.selectSynced(root).result

    if (!result?.log) {
      return
    }

    const actionHash = (action.meta as SynquxActionMeta | undefined)?.hash
    const resultHash = (
      (result.action as UnknownAction).meta as SynquxActionMeta | undefined
    )?.hash

    if (!actionHash || actionHash !== resultHash) {
      return
    }

    emitLog(root, result)
  }

  // ---------------------------------------------------------------
  // middlewares
  // ---------------------------------------------------------------

  /**
   * synced action の hash / dispatched の欠落を補う fallback (ADR-0024)
   *
   * 正規経路は createSyncedAction が生成時に付与するため、ここを通るのは
   * 素の RTK createAction / 手組み action だけ。field 単位で補完し (既存値は
   * それぞれ尊重)、「reducer に到達する synced action は hash / dispatched を
   * 必ず持つ」不変条件を全経路で成立させる。
   * hash は「適用完了の検知」(内部 entities 破棄) と「result 通知の重複判定」の鍵
   */
  const metaSetterMiddleware: Middleware = () => (next) => (action) => {
    if (!isAction(action) || !config.isSyncedAction(action)) {
      return next(action)
    }

    const meta = (action as UnknownAction).meta as SynquxActionMeta | undefined

    if (typeof meta?.hash === 'string' && typeof meta.dispatched === 'number') {
      return next(action)
    }

    // 同期時、dispatched は request 化の時点でサーバ基準時刻に上書きされる
    return next({
      ...action,
      meta: normalizeSyncedActionMeta(meta),
    })
  }

  /**
   * synced action を横取りして request 化する (移植元 actionRequestMiddleware 相当)
   * ローカル適用せず中断する = 楽観更新をしない。画面に出る state は常に
   * 「同期済み state」であり、画面と判定 state の恒常的なズレが構造上起きない
   */
  const actionRequestMiddleware: Middleware =
    (store) => (next) => async (action) => {
      if (!isAction(action)) {
        return next(action)
      }

      const state = store.getState() as TRoot
      const isSynced = config.isSyncedAction(action)
      const meta = (action as UnknownAction).meta as
        | SynquxActionMeta
        | undefined
      const selfId = state.synqux.connections.selfId
      const shouldRequest =
        state.synqux.mode === 'synced' && !!selfId && !!session

      if (shouldRequest && isSynced && !meta?.requestedBy) {
        // readonly 端末などは request 送信自体を行わない (握りつぶす)
        if (!canRequest(state)) {
          return
        }

        // automation は evaluation path で取得した同一 serverNow を when と request
        // 時刻に使う。通常 dispatch は従来どおりここでサーバ時刻を取得する。
        const requested =
          (
            action as UnknownAction & {
              [AUTOMATION_REQUESTED_AT]?: number
            }
          )[AUTOMATION_REQUESTED_AT] ?? (await transport.serverNow())

        await transport.pushRequest({
          v: SYNQUX_SCHEMA_VERSION,
          groupId: session!.groupId,
          requested,
          requestedBy: selfId!,
          action: {
            type: action.type,
            // undefined 落ち対策で payload は JSON 文字列化して運ぶ
            ...((action as UnknownAction).payload === undefined
              ? {}
              : { payload: JSON.stringify((action as UnknownAction).payload) }),
            meta: {
              ...meta,
              requestedBy: selfId!,
              dispatched: requested,
            },
          },
        })

        // response を待たず中断する。どのみち request は全端末が受信 → dispatch する
        return
      }

      const applied = next(action)

      if (isSynced) {
        // 適用 (同期 dispatch・standalone 双方) が生んだ result.log を出力する
        const root = store.getState() as TRoot
        emitAppliedResultLog(root, action as UnknownAction)
        // 適用直後 (= result がこの action のものである唯一の瞬間) に解決する。
        // listener / automation は同期的に次の action を dispatch し得るため、
        // dispatch から戻った後に result を後読みすると自分の result を取り逃す
        resolvePendingDispatch(config.selectSynced(root).result)
        fireListenersAfterApply(root, action, true)
        evaluateAutomationsAfterApply()
      } else {
        fireListenersAfterApply(store.getState() as TRoot, action, false)
      }

      // standalone session だけが session 固有の localSnapshots 設定へ永続化する。
      if (state.synqux.mode === 'standalone' && isSynced) {
        persistLocalSnapshot(store.getState() as TRoot)
      }

      return applied
    }

  /**
   * request ごとの host 裁定 fork (ADR-0002)
   *
   * 全端末が request ごとに fork を持ち、「自分が host か」を監視し続ける。
   * fork は裁定 response の ack 後も終了せず、request が**適用されるまで**
   * 生存し (v1 の「応答済みまで」から延長)、
   * 自分が host のとき以下を裁定する:
   * - 未裁定の request → 通常の裁定 (試し実行 → seq 採番 → respond)
   * - seq スロットを別 request に取られた確定敗者 (dual-host 窓の産物) → 再裁定
   *
   * NOTE 前 host の「responded 済み・未適用」の in-flight 裁定は再採番しない
   * (誰かが適用済みかもしれず、再採番は適用列の分岐を作る)。直列ゲートで
   * その適用を待ってから次の裁定に進む
   */
  const hostForkActive = new Map<RequestEnvelope['id'], number>()

  /**
   * 昇格直後の水位読み直し (ADR-0029 Decision 3)。load できた snapshot の fence は
   * 耐久化済みの事実 (情報源 (c) と同じ)。読めなくても hosting は止めない —
   * fence 購読と自端末の persist が水位の主経路で、これは昇格時の補強
   */
  const refreshHostWatermark = async (
    target: SubscriptionSession,
  ): Promise<void> => {
    const term = target.syncState.demotions
    try {
      const payload = await transport.loadSnapshot(target.groupId)
      if (payload && session === target) {
        const envelope = parseSnapshotPayload(payload)
        updatePersistedWatermark(target.syncState, {
          ballot: envelope.ordering.ballot,
          appliedSeq: envelope.ordering.appliedSeq,
        })
      }
    } catch (error) {
      console.error(error)
    } finally {
      // 読み直し中に降格していたら完了扱いにしない (次の昇格で再度読み直す)。
      // 降格の後に再昇格していても同じ。読めた snapshot は前の任期の時点のものである
      if (
        session === target &&
        target.syncState.demotions === term &&
        isSelfHost(target.store.getState())
      ) {
        target.syncState.hostWatermarkRefreshed = true
      }
      target.syncState.hostWatermarkRefresh = null
    }
  }

  /**
   * 裁定済み request を changed の受信と同じ経路で取り込む (ADR-0029)。
   * CAS 棄却時の read-back と、ack 後の自己反映 (Amendment) が共有する
   */
  const ingestResponded = (
    target: SubscriptionSession,
    request: PendingRequest,
  ): void => {
    if (!request.responsedBy) {
      return
    }
    target.syncState.replayDeliveredIds.delete(request.id)
    ordering.observe({ ballot: request.ballot, seq: request.seq })
    target.store.dispatch(synquxActions.requestChanged({ request }))
  }

  /** 降格を観測したら次の昇格で水位を読み直す (fork が走っていない間の降格も拾う) */
  const resetHostRefreshIfDemoted = (root: TRoot): void => {
    if (session !== null && !isSelfHost(root)) {
      session.syncState.hostWatermarkRefreshed = false
      session.syncState.demotions += 1
      // 前の任期の ack 待ちは、host の遅延の合図にならない。health timer の判定の
      // 合間に再昇格しても、古い待ちを残さない
      session.syncState.pendingResponds.clear()
    }
  }

  const spawnHostFork = (
    listener: {
      getState: () => unknown
      fork: (fn: () => Promise<void>) => unknown
    },
    id: RequestEnvelope['id'],
  ): void => {
    // fork は起動した世代の session に属する。前の世代の fork が respond の結果を
    // 待ったまま残っていても、次の session は同じ request に新しい fork を起動する
    const generation = sessionGeneration
    if (hostForkActive.get(id) === generation) {
      return
    }
    hostForkActive.set(id, generation)

    listener.fork(async () => {
      try {
        while (true) {
          if (ordering.isApplied(id)) {
            break
          }

          // 裁定時刻 (調査用、ADR-0008)。current 読み取り → 直列ゲート判定 →
          // seq 発行 → 試し実行 → orderingState 評価固定の同期ブロックへ await を
          // 挟まないため、state を読む前に取得しておく (既知の問題①と同じ構図の
          // 予防)。取得失敗時は端末時計で代用する (correctness に不使用)
          const responsed = await transport.serverNow().catch(() => Date.now())

          // session が終わっていたら、fork も終える。teardown は session を消した後で
          // store を片づけるので、その間の store はまだ host に見える。次の session は、
          // 購読で request を受け取り直して、新しい fork を起動する
          // session の終了の途中で起動した fork は、世代が同じでも session が無い
          if (sessionGeneration !== generation || session === null) {
            break
          }

          const current = listener.getState() as TRoot
          const entity = current.synqux.requests.entities[id]
          const responsedBy = current.synqux.connections.selfId

          // 裁定の土台 state と同期的に session を捕捉する。respondRequest の
          // await 中に unsubscribe → 再 subscribe されても、この裁定の後処理
          // (persistSnapshot / watermark) を別 session の group へ持ち込まない
          const adjudicationSession = session

          // entity 消滅 = 適用直後 (hash matcher が破棄済み)。接続切れも同様に離脱
          if (!entity || !responsedBy) {
            break
          }

          // host 昇格するまでは判定を行わない
          if (!selectIsHost(current)) {
            // 次の昇格で耐久化済み水位を読み直す (ADR-0029 Decision 3)
            if (adjudicationSession !== null) {
              adjudicationSession.syncState.hostWatermarkRefreshed = false
            }
            await waker.wait(WAKE_FALLBACK_MS)
            continue
          }

          // 昇格直後は最新 snapshot の fence を読み直す (ADR-0029 Decision 3)。
          // barrier は best-effort (読み直しと裁定は原子的でなく、load 失敗は
          // fail-open)。同一 request の置換は CAS が塞ぎ、別 request との seq 衝突は
          // ADR-0002 の tiebreak / 再裁定 / restore が収束させる
          if (
            adjudicationSession !== null &&
            adjudicationSession.mode !== 'standalone' &&
            !adjudicationSession.syncState.hostWatermarkRefreshed
          ) {
            adjudicationSession.syncState.hostWatermarkRefresh ??=
              refreshHostWatermark(adjudicationSession)
            await adjudicationSession.syncState.hostWatermarkRefresh
            continue
          }

          const responded = entity.seq !== undefined

          if (responded) {
            // 窓より古い過去 → 適用済み扱いで破棄 (responseListener 側も破棄する)
            if (ordering.isBeyondWindow(entity.seq!)) {
              break
            }

            // 確定敗者 (スロットを別 request が消費) だけが再裁定の対象。
            // それ以外の responded は正当な in-flight であり、適用を待つのみ
            const isLoser =
              ordering.isStale(entity.seq!) && !ordering.isApplied(id)

            if (!isLoser) {
              await waker.wait(WAKE_FALLBACK_MS)
              continue
            }
          }

          // 直列裁定ゲート: 自分の発行済み or 他 host の in-flight (未適用の
          // responded) が残る間は、試し実行の土台 state が古いため裁定しない
          const hasInflight = Object.values(
            current.synqux.requests.entities,
          ).some(
            (pending) =>
              pending.seq !== undefined && pending.seq > ordering.appliedSeq(),
          )
          // catch-up barrier (ADR-0029): 群が耐久化済みの位置 (persisted watermark)
          // に自分が追いつくまで裁定しない。裁定 (changed) が未着のまま昇格すると、
          // 未裁定に見える request の再裁定や、既に使われた seq の再発行が起きる。
          // 追いつけない (changed 欠落) 場合は sync health が watermark を gap の
          // 証拠として回復する
          const watermarkSeq =
            adjudicationSession?.syncState.maxPersistedAppliedSeq ?? 0
          if (
            hasInflight ||
            ordering.hasPendingIssue() ||
            ordering.appliedSeq() < watermarkSeq
          ) {
            await waker.wait(WAKE_FALLBACK_MS)
            continue
          }

          // 契約 18 の expected: 未裁定なら null、確定敗者の再裁定なら観測済みの
          // 旧 (ballot, seq)。保存値がこれと違えば他 host の裁定が確定している
          const expected: RespondExpectation =
            entity.ballot !== undefined && entity.seq !== undefined
              ? { ballot: entity.ballot, seq: entity.seq }
              : null

          const ballot = ordering.beginHosting()
          const seq = ordering.issueSeq()

          let successfulAdjudication: {
            next: TRoot
            orderingState: OrderingState
          } | null = null
          let frozenResponse: Readonly<
            Parameters<SynquxTransport['respondRequest']>[1]
          >

          const delivery = {
            requestedBy: entity.requestedBy,
            dispatched: entity.requested,
            ballot,
            seq,
            responsedBy,
            responsed,
          }
          const adjudicatedAction = withDeliveryMeta(
            entity.action as TAction,
            delivery,
          )

          // ここから fork 終了 (自端末適用 or 離脱) まで判定器の差し替えを保留する
          inflightAdjudications.set(id, generation)

          try {
            // reducer が唯一の判定器: rootReducer の試し実行で成否を判定する
            const next = rootReducer(current, adjudicatedAction)
            const result = config.selectSynced(next).result

            // snapshot へ載せる順序状態を ack await の「前」に評価固定する
            // (v1 の既知の問題①と同じ構図の再発防止)
            const orderingState = ordering.stateWith(seq, id)

            // 決定性検出網: 試し実行結果を裁定元 session の控えへ積む。log 専用の
            // error (message なし) は dispatch されず実適用が発生しないため対象外
            if (
              devDeterminismCheck &&
              !(result?.type === 'error' && !result.message)
            ) {
              adjudicationSession?.syncState.expectedSyncedByRequest.set(id, {
                ballot,
                seq,
                synced: canonicalStringify(config.selectSynced(next)),
              })
            }

            // ここが裁定の確定点。以後の transport / snapshot 障害で内容を
            // 差し替えないよう、配信前に response 封筒を凍結する (ADR-0010)
            frozenResponse = Object.freeze({
              ballot,
              seq,
              responsedBy,
              responsed,
              result: result ? serializeResult(result) : null,
            })
            successfulAdjudication = { next, orderingState }
          } catch (e) {
            // reducer throw も正当な拒否裁定として、この時点で内容を確定する
            console.error(e)
            frozenResponse = Object.freeze({
              ballot,
              seq,
              responsedBy,
              responsed,
              result: serializeResult({
                action: adjudicatedAction,
                type: 'error',
                targets: [entity.requestedBy],
                // message なし = log 専用の拒否として dispatch を省略させる
                log: e instanceof Error ? e.message : String(e),
              }),
            })
          }

          let abandonedDelivery = false
          let adoptedStored = false
          const adjudicatedTerm = adjudicationSession?.syncState.demotions
          // ack 待ち時間 (ackMs) の起点。再送を跨いで最初の送信から測る
          const respondStartedAt = performance.now()
          adjudicationSession?.syncState.pendingResponds.set(
            id,
            respondStartedAt,
          )
          while (true) {
            // 裁定した任期が続いているときだけ送る。再送の待機中や ack 待ち中に
            // 降格すると、凍結済みの response は前の任期のものになる。送らずに
            // 放棄し、外側の分岐で host / entity / 適用を再評価する
            if (
              session !== adjudicationSession ||
              adjudicationSession?.syncState.demotions !== adjudicatedTerm ||
              !selectIsHost(listener.getState() as TRoot)
            ) {
              if (session === adjudicationSession) {
                ordering.retractIssue(seq)
                ordering.renewBallot()
              }
              abandonedDelivery = true
              break
            }

            try {
              const outcome = await transport.respondRequest(
                id,
                frozenResponse,
                expected,
              )
              if (!outcome.committed) {
                // 契約 18: 自分が観測していない裁定が保存済み。自分の裁定を捨て、
                // 返ってきた現在値を changed の到着として扱う (read-back)。元の
                // changed が drop 済みでもここで追いつく。session が替わっていたら
                // ordering は新 session の進行なので触らない (発行の巻き戻し禁止)
                adjudicationSession?.syncState.expectedSyncedByRequest.delete(
                  id,
                )
                if (
                  adjudicationSession !== null &&
                  session === adjudicationSession
                ) {
                  ordering.retractIssue(seq)
                  ingestResponded(
                    adjudicationSession,
                    parseEnvelope(outcome.current),
                  )
                }
                adoptedStored = true
              }
              break
            } catch (respondError) {
              console.error(respondError)

              const latest = listener.getState() as TRoot
              const latestEntity = latest.synqux.requests.entities[id]
              const latestSelfId = latest.synqux.connections.selfId
              if (
                ordering.isApplied(id) ||
                !latestEntity ||
                !latestSelfId ||
                !selectIsHost(latest)
              ) {
                // 復帰後に同じ state から再裁定しても決定的に同値となり、
                // 二重発行時は fencing の tiebreak が収束させる (ADR-0002)。
                // session が替わっていたら ordering は新 session の進行なので触らない
                if (session === adjudicationSession) {
                  ordering.retractIssue(seq)
                  // やり直しの裁定を、放棄した response の再送と区別させる
                  ordering.renewBallot()
                }
                abandonedDelivery = true
                break
              }

              await waker.wait(WAKE_FALLBACK_MS)
            }
          }

          // false = 降格の観測で計測から外した respond。遅れて届いた ack を、
          // slow 判定の値に戻さない
          const measured =
            adjudicationSession?.syncState.pendingResponds.delete(id) ?? false

          if (abandonedDelivery || adoptedStored) {
            // fork は終了せず、外側の既存分岐で host / entity / 適用を再評価する
            continue
          }

          // 自分の裁定が commit した respond だけを slow 判定の値にする
          const ackedAt = performance.now()
          const ackMs = ackedAt - respondStartedAt
          if (measured) {
            adjudicationSession?.syncState.ackSamples.push({
              at: ackedAt,
              ackMs,
            })
          }

          // ack = CAS が commit した耐久化済みの確定。server 経由の changed 到着を
          // 待たずに凍結済み response を自己反映し、直列裁定ゲートを解く
          // (ADR-0029 Amendment)。applyLocally: false で失った local echo の代替で、
          // 内容は server の保持値と同一のため幻の echo にならない。後から届く
          // server の changed は適用済みガードが捨てる
          if (adjudicationSession !== null && session === adjudicationSession) {
            ingestResponded(adjudicationSession, {
              ...entity,
              ballot,
              seq,
              responsedBy,
              responsed,
              result:
                frozenResponse.result === null
                  ? undefined
                  : (JSON.parse(frozenResponse.result) as Result),
            })
          }

          // 調査記録 (契約 19): commit 済みで、ack 待ちがしきい値を超えた裁定だけを
          // 残す。正常な裁定を残すと、遅い裁定が大量の記録に埋もれる。失敗は握りつぶす
          if (
            inspectionsEnabled &&
            ackMs > slowThresholdMs &&
            transport.inspectResponse &&
            adjudicationSession !== null &&
            session === adjudicationSession // respond 待機中の再接続で別 group へ書かない
          ) {
            void transport
              .inspectResponse(id, {
                requested: entity.requested,
                responsedBy,
                ballot,
                seq,
                snapshotBytes: adjudicationSession.syncState.lastSnapshotBytes,
                ackMs,
              })
              .catch(console.error)
          }

          // 裁定元 session が生きているときだけ後処理へ進む。respondRequest の
          // await 中に session が替わっていたら、旧 state の保存 (persistSnapshot は
          // 現在の session.groupId へ書く) も watermark 反映も行わない
          if (
            successfulAdjudication &&
            adjudicationSession !== null &&
            session === adjudicationSession
          ) {
            const { next, orderingState } = successfulAdjudication
            const synced = config.selectSynced(next)

            // 保存 + 後処理を 1 つの run にして policy (間引き) へ渡す。保留中に
            // 捨てられるのは古い state だけで、後処理は実際に commit した run の
            // orderingState でのみ走る (trailing の prune 線が snapshot を追い越さない)
            const commitSnapshot = async (): Promise<void> => {
              // 保留中に session が替わっていたら旧 state を書かない (persistSnapshot
              // は現在の session.groupId へ書く)。旧 host の遅延書き込み自体は
              // fence が棄却する (ADR-0011)
              if (session !== adjudicationSession) {
                return
              }

              try {
                const snapshotSaved = await persistSnapshot(
                  synced,
                  orderingState,
                )

                // stale snapshot + prune の組は復元不能を作るため、snapshot が
                // 失敗した場合は同じ try 内の prune まで進めない。fenced-out 時も
                // 自分の prune 線は保存済み snapshot と無関係に先行し得るため、
                // 進むと stale snapshot + 封筒削除の復元不能を自ら作ってしまう。
                // 保存 await 中に session が替わった場合も進めない — pruneRequests は
                // 現在の transport 接続 (= 新 session の group) に束縛されるため、
                // 旧裁定の閾値で無関係な group の requests を削ってしまう
                if (snapshotSaved && session === adjudicationSession) {
                  // persisted watermark の情報源 (a): 自端末の committed resolve
                  // (ADR-0021 Decision 3)。裁定元 session の state にのみ反映する
                  updatePersistedWatermark(adjudicationSession.syncState, {
                    ballot: orderingState.ballot,
                    appliedSeq: orderingState.appliedSeq,
                  })
                  const beforeSeq =
                    orderingState.appliedSeq - APPLIED_WINDOW_SIZE
                  if (
                    beforeSeq > 1 &&
                    beforeSeq > lastPrunedBeforeSeq &&
                    transport.pruneRequests
                  ) {
                    lastPrunedBeforeSeq = beforeSeq
                    // retention は correctness のクリティカルパスではない。失敗時は
                    // 後続 snapshot のより新しい閾値で再試行されるため待たない。
                    void transport.pruneRequests(beforeSeq).catch(console.error)
                  }
                }
              } catch (postProcessError) {
                // 確定済み response は後処理の成否にかかわらず変更しない
                console.error(postProcessError)
              }
            }

            await snapshotThrottle.schedule(commitSnapshot, {
              immediate: snapshotFlushOn(entity.action as TAction),
            })
          }

          // changed の適用完了まで fork を生存させ、敗者化も自ら再裁定する
        }
      } finally {
        // 次の世代の fork の登録は消さない
        if (hostForkActive.get(id) === generation) {
          hostForkActive.delete(id)
        }
        if (inflightAdjudications.get(id) === generation) {
          inflightAdjudications.delete(id)
        }
        settleRootReducer()
      }
    })
  }

  const requestListener = createListenerMiddleware()
  requestListener.startListening({
    actionCreator: synquxActions.requestAdded,
    effect: (action, listener) => {
      spawnHostFork(listener, action.payload.request.id)
      waker.notify() // 新規 request: 直列裁定ゲートの再評価を促す
    },
  })
  // 裁定済みで届いた request (restore / 再配送) にも敗者救済の watch が要るため、
  // changed 側からも host fork を立てる (active set で二重起動はしない)
  requestListener.startListening({
    actionCreator: synquxActions.requestChanged,
    effect: (action, listener) => {
      spawnHostFork(listener, action.payload.request.id)
      waker.notify() // 裁定の到着/更新: seq 待ちと勝者判定の再評価を促す
    },
  })
  // peer 増減で host が変わり得るため、昇格待機中の fork を起こす
  // (migration 回復の主経路。1000ms ポーリングは安全網に格下げ)。
  // live 中の host 昇格でも stale snapshot を解消できるよう、checkpoint も
  // ここで再評価する — 「旧 host が persist 前に死に、live 適用済みの端末が
  // 昇格する」migration では replay 適用が発生しないため、peer 変化が
  // 唯一の評価機会になる (ADR-0021 Decision 4 の Codex レビュー指摘)
  requestListener.startListening({
    actionCreator: synquxActions.peerUpserted,
    effect: (action, listener) => {
      // slow だけの変更は host の導出にも snapshot にも関係しない。ここで checkpoint を
      // 再評価すると、上りが詰まっている host が snapshot の保存を 1 回増やす
      const before = (listener.getOriginalState() as TRoot).synqux.connections
        .entities[action.payload.id]
      if (before && isSlowOnlyChange(before, action.payload)) {
        return
      }

      waker.notify()
      resetHostRefreshIfDemoted(listener.getState() as TRoot)
      maybeCheckpoint(listener.getState() as TRoot)
    },
  })
  requestListener.startListening({
    actionCreator: synquxActions.peerRemoved,
    effect: (_action, listener) => {
      waker.notify()
      resetHostRefreshIfDemoted(listener.getState() as TRoot)
      maybeCheckpoint(listener.getState() as TRoot)
    },
  })

  /**
   * host 裁定済み request を適用する fork (ADR-0002)
   * ここで初めて request.action が全端末に dispatch される
   *
   * 適用規則は「appliedSeq + 1 の seq を持つ envelope を適用」。同一 seq に
   * 複数 request が衝突している場合 (dual-host 窓) は (ballot 降順,
   * responsedBy 辞書順降順) の決定的 tiebreak で勝者を選び、敗者は host の
   * 再裁定 (requestChanged で entity が新しい seq に上書きされる) を待つ
   */
  const responseListener = createListenerMiddleware()
  responseListener.startListening({
    actionCreator: synquxActions.requestChanged,
    effect: (action, listener) => {
      const { id } = action.payload.request

      listener.fork(async () => {
        while (true) {
          // 処理済み (または他 fork が処理中) なら自端末で反映済みのため破棄。
          // isProcessing は同一 changed の同時二重配送による二重 dispatch を防ぐ
          // 処理中ガード (v1 の既知の問題①′対策を継続)
          if (ordering.isApplied(id) || ordering.isProcessing(id)) {
            break
          }

          // 裁定印は再裁定で変わり得るため、fork の起動時 payload ではなく
          // 最新の entity を毎 loop 読み直す
          const current = listener.getState() as TRoot
          const entity = current.synqux.requests.entities[id]

          if (!entity || entity.seq === undefined) {
            // entity 消滅 = 他 fork が適用完了。裁定印なしは routing 上来ない
            break
          }

          const seq = entity.seq

          // 窓より古い過去は正史/敗者の区別記録がなく、適用済み扱いで破棄する
          // (restore 時の全量購読で届く歴史的 envelope はここで落ちる)
          if (ordering.isBeyondWindow(seq)) {
            break
          }

          if (ordering.isStale(seq)) {
            // 正史なら isApplied で break 済み → ここに来るのは dual-host 窓の
            // 敗者。host の再裁定 (新しい seq) を待つ。自分が敗者を先に適用して
            // いた場合は再裁定が来ないので、health が snapshot で照合する
            const rivals = session?.syncState
            if (
              rivals !== undefined &&
              !rivals.checkedRivals.has(id) &&
              !rivals.unresolvedRivals.has(id)
            ) {
              rivals.unresolvedRivals.set(id, {
                nextCheckAt: Date.now() + stallAfterMs,
                attempts: 0,
              })
            }
            await waker.wait(WAKE_FALLBACK_MS)
            continue
          }

          // 先行する seq が未適用のあいだ待機する (順序の線形化)
          if (ordering.shouldWait(seq)) {
            await waker.wait(WAKE_FALLBACK_MS)
            continue
          }

          // seq == appliedSeq + 1: 同一 seq の衝突があれば決定的 tiebreak
          const rivals = Object.values(current.synqux.requests.entities).filter(
            (pending) => pending.seq === seq,
          )
          const winner = rivals.reduce((best, candidate) => {
            const bestKey: [number, string] = [
              best.ballot ?? 0,
              best.responsedBy ?? '',
            ]
            const candidateKey: [number, string] = [
              candidate.ballot ?? 0,
              candidate.responsedBy ?? '',
            ]
            return candidateKey[0] > bestKey[0] ||
              (candidateKey[0] === bestKey[0] && candidateKey[1] > bestKey[1])
              ? candidate
              : best
          })

          if (winner.id !== id) {
            // 自分は敗者候補: 勝者の適用 → 自分の再裁定を待つ
            await waker.wait(WAKE_FALLBACK_MS)
            continue
          }

          // この fork は request 単位の worker であり、entity を所有する「現在の」
          // session の syncState を適用時点で読むのが正 (SPEC.md「engine 状態の
          // 所有権」)。同一 group の再購読で残存 fork が新 session の配送を代行
          // しても、replay 印と決定性控えはその配送を記述するため意味論が一致する
          // (cross-group は id が別で entity に到達しない)。
          // teardown の逆順 cleanup には「session は消えたが entities / phase の
          // 破棄が済んでいない」微小窓があるため、session 不在での適用は行わない —
          // 適用すると replay 印なしの配送になり、抑止すべき listener が発火し得る
          const deliverySyncState = session?.syncState
          if (deliverySyncState === undefined) {
            break
          }

          // 既裁定のまま added で届いた envelope (= この端末にとっての歴史) か。
          // 印は dispatch する action の delivery meta に載せ、listener の
          // replay 非発火判定に使う (ADR-0021 Decision 2)
          const isReplayDelivery = deliverySyncState.replayDeliveredIds.has(id)

          // log 専用の error (message なし) は UI に出すデータがなく、
          // 負荷軽減のため dispatch せず console へ直接出力する (ADR-0008)
          if (entity.result?.type === 'error' && !entity.result.message) {
            emitLog(current, entity.result)
            ordering.markApplied(seq, id)
            deliverySyncState.replayDeliveredIds.delete(id)
            // dispatch しないので、決定性の照合は走らない。試し実行の控えはここで捨てる
            deliverySyncState.expectedSyncedByRequest.delete(id)
            waker.notify() // 適用完了: 次の seq を待つ fork を起こす
            resolvePendingDispatch(entity.result)
            if (isReplayDelivery) {
              maybeCheckpoint(listener.getState() as TRoot)
            }
            break
          }

          // dispatch 直前 (await を挟まず同期的) にガードを立てる。
          // seq 待機 loop 内で立てると fork が死んだとき誰も処理できなくなる
          ordering.beginProcessing(id)

          try {
            const deliveredAction = withDeliveryMeta(entity.action as TAction, {
              requestedBy: entity.requestedBy,
              dispatched: entity.requested,
              responsedBy: entity.responsedBy!,
              responsed: entity.responsed!,
              ballot: entity.ballot!,
              seq: entity.seq!,
              // 印は封筒には書かない端末ローカルの配送経路判定 (ADR-0021)
              ...(isReplayDelivery ? { replay: true } : {}),
            })
            listener.dispatch(deliveredAction)

            // 決定性検出網: 実適用後の synced を host の試し実行結果と照合する。
            // dispatch は同期のため、await を挟まないここでの getState() だけが
            // 「この request 適用直後」の state を正確に指す — 以前は下の entity
            // 消滅待ち (interval poll) の後に読んでいたため、poll の初回判定までに
            // 次の request が適用されると false positive になった
            verifyDeterminism(
              id,
              config.selectSynced(listener.getState() as TRoot),
              entity,
              current.synqux.connections.selfId,
            )

            // dispatch は同期で、成功した時点で適用は確定している。markApplied を
            // ここ (dispatch 直後・await なし) で行い、「entity は消えたが
            // appliedSeq が進んでいない」観測窓を作らない — この窓があると
            // 他 fork が rival 消失を「自分が勝者」と誤認し得る。
            // NOTE dispatch **前**への前倒しは不可 (失敗時に seq が永久欠番になる)
            ordering.markApplied(seq, id)
            deliverySyncState.replayDeliveredIds.delete(id)
            waker.notify() // 適用完了: 次の seq を待つ fork を起こす

            // checkpoint トリガー (b): host 在任中の replay (既裁定 added 由来)
            // 適用直後 (ADR-0021 Decision 4)。barrier の timeout 縮退後に届く
            // backlog にもここで効く
            if (isReplayDelivery) {
              maybeCheckpoint(listener.getState() as TRoot)
            }

            // 内部 entities からの破棄 (同 hash の action 通過) を確認してから
            // fork を終える。通常は dispatch 内で同期完了しており即座に通る
            await waitUntilOrFail(
              () =>
                !(listener.getState() as TRoot).synqux.requests.entities[id],
              { intervalMillis: WAKE_FALLBACK_MS },
            )
          } finally {
            // markApplied 済みなら不要。失敗時も解放し、再配送での retry 余地を残す
            ordering.endProcessing(id)
          }

          break
        }
      })
    },
  })

  // ---------------------------------------------------------------
  // subscribe (受信ルーティング / restore / presence)
  // ---------------------------------------------------------------

  const initializeSubscription = async (
    {
      store,
      groupId,
      role,
      label,
      signal,
      mode: sessionMode = instanceMode,
      localSnapshots: sessionLocalSnapshotsOption,
      seedSynced,
    }: SynquxSubscribeOptions<TRoot, TSynced>,
    cleanups: SubscribeCleanup[],
  ): Promise<() => Promise<void>> => {
    if (store.getState().synqux === undefined) {
      throw new Error(
        'state.synqux is not mounted. Wire sync.reducer (or createSynquxRootReducer) into your root reducer.',
      )
    }

    if (seedSynced !== undefined && sessionMode !== 'standalone') {
      throw new Error(
        "seedSynced is standalone-only: a synced session restores from the transport snapshot (the shared truth), so a per-device seed would fork it. Subscribe with mode: 'standalone' to use seedSynced.",
      )
    }

    changePhase(store, 'subscribing')
    // 失敗 rollback 時に sessionEnded の cleanup がまだ積まれていなくても
    // 'subscribing' のまま取り残さないよう、phase の復帰は独立した cleanup で持つ
    cleanups.push(() => {
      changePhase(store, 'idle')
    })

    /**
     * rule の retry 状態と interval は subscribe session に閉じ込める。
     * 発行時刻は dispatch 前に記録し、同期的な再評価でも同じ rule を二重発行しない。
     */
    const startAutomationEngine = (
      subscriptionSession: SubscriptionSession,
      // replaceRules の再起動では発行時刻を引き継ぎ、retryMs 内の二重発行を避ける
      lastIssuedAt = new Map<string, number>(),
      // validate で止まっている rule id。遷移時 1 回だけ warn するための状態
      suppressedByValidate = new Set<string>(),
    ): void => {
      let active = true

      // replaceRules で消えた rule の抑止状態を捨てる (同 id の再追加で初回 warn が出るように)
      for (const id of suppressedByValidate) {
        if (!automations.some((automation) => automation.id === id)) {
          suppressedByValidate.delete(id)
        }
      }

      const evaluate = async (): Promise<void> => {
        if (!active || session !== subscriptionSession) {
          return
        }

        const beforeTime = store.getState()
        if (!isSelfHost(beforeTime) || !canRequest(beforeTime)) {
          return
        }

        // 1 evaluation path につき時刻取得は 1 回。standalone は transport に
        // 接続しないため端末時刻を使い、全 rule で同じ now を共有する。
        let now: number
        try {
          now =
            subscriptionSession.mode === 'synced'
              ? await transport.serverNow()
              : Date.now()
        } catch {
          // 時刻を得られなければ安全に発行できない。次の path で再試行する。
          return
        }

        if (!active || session !== subscriptionSession) {
          return
        }

        const root = store.getState()
        if (!isSelfHost(root) || !canRequest(root)) {
          return
        }

        const synced = config.selectSynced(root)

        for (const automation of automations) {
          const retryMs = automation.retryMs ?? 1000
          const lastIssued = lastIssuedAt.get(automation.id)

          if (lastIssued !== undefined && now - lastIssued < retryMs) {
            continue
          }

          let shouldIssue: boolean
          try {
            shouldIssue = automation.when(synced, { now })
          } catch (error) {
            console.error(error)
            continue
          }

          if (!shouldIssue) {
            continue
          }

          let action: TAction
          try {
            action = automation.action(synced)
          } catch (error) {
            console.error(error)
            continue
          }

          if (!config.isSyncedAction(action)) {
            console.error(
              `[synqux] Automation "${automation.id}" returned a non-synced action; skipped.`,
            )
            continue
          }

          // 発行前判定 (ADR-0031 Decision 4): host は裁定者でもあるため、ここで
          // 見る synced は直後の裁定で reducer が見る state と同じ。拒否が確定
          // している request を transport に流さない (裁定の二重化ではない)
          let issued = action
          const validate = config.validatorOf?.(action.type)
          if (validate) {
            // pre-check と実 request の meta を揃えるため、ここで stamp した meta を
            // そのまま dispatch する (metaSetter は既存 hash を尊重する)。dispatched
            // は synced では request 化で serverNow に上書きされるが、standalone は
            // そのまま適用されるので pre-check と同じ now を焼く
            const meta = {
              ...normalizeSyncedActionMeta(
                (action as unknown as SyncedAction).meta,
              ),
              dispatched: now,
            }
            issued = { ...action, meta }
            let rejection: ReturnType<typeof validate>
            try {
              rejection = validate(
                synced,
                (action as unknown as SyncedAction).payload,
                {
                  hash: meta.hash,
                  dispatched: now,
                  requestedBy:
                    beforeTime.synqux.connections.selfId ?? undefined,
                },
              )
            } catch (error) {
              console.error(error)
              continue
            }

            if (rejection !== null) {
              // 止まり続ける間は出さず、「発行できる → 止まる」の遷移で 1 回だけ出す
              if (!suppressedByValidate.has(automation.id)) {
                suppressedByValidate.add(automation.id)
                const reason =
                  typeof rejection === 'string'
                    ? rejection
                    : (rejection.log ?? rejection.message?.text ?? action.type)
                console.warn(
                  `[synqux] Automation "${automation.id}" is suppressed by validate: ${reason}`,
                )
              }
              continue
            }
          }
          suppressedByValidate.delete(automation.id)

          lastIssuedAt.set(automation.id, now)
          try {
            // pushRequest の reject を含む非同期失敗は次回 retry に委ねる。
            void Promise.resolve(
              store.dispatch({
                ...issued,
                [AUTOMATION_REQUESTED_AT]: now,
              }),
            ).catch(() => undefined)
          } catch {
            // middleware が同期 throw した場合も engine 自体は止めない。
          }
        }
      }

      const evaluateAfterApply = (): void => {
        void evaluate()
      }
      evaluateAutomationsAfterApply = evaluateAfterApply

      // rule 0 件でも engine は起動しておく (replaceRules で後から増えたとき
      // evaluateAfterApply 経路で評価される)。interval だけ張らない
      const timer =
        automations.length === 0
          ? null
          : setInterval(
              () => void evaluate(),
              Math.min(
                ...automations.map((automation) => automation.retryMs ?? 1000),
              ),
            )

      const stop = (): void => {
        // serverNow await 中の evaluation も、再開時の active 検査で発行を止める。
        active = false
        if (timer !== null) {
          clearInterval(timer)
        }
        if (evaluateAutomationsAfterApply === evaluateAfterApply) {
          evaluateAutomationsAfterApply = () => undefined
        }
        if (automationEngine?.stop === stop) {
          automationEngine = null
        }
      }
      automationEngine = {
        stop,
        restart: () => {
          stop()
          startAutomationEngine(
            subscriptionSession,
            lastIssuedAt,
            suppressedByValidate,
          )
        },
      }

      cleanups.push(() => {
        stop()
        lastIssuedAt.clear()
        suppressedByValidate.clear()
      })
    }

    /**
     * host liveness (ADR-0016): 自分が host の間は heartbeat で生存を可視化し、
     * そうでない間は導出 host の staleness を監視して guest へ demote する。
     * demote は presence の変化として全端末へ配送され、既存の host migration に
     * 合流する — deriveHostId は pool の純粋関数のまま変えない。
     * 評価は heartbeatIntervalMs の周期 tick のみ: staleness は時間経過でしか
     * 進行しないため、イベント駆動の再評価を足しても検知は早まらない
     */
    const startHostLivenessEngine = (
      subscriptionSession: SubscriptionSession,
    ): void => {
      if (hostLiveness === false) {
        return
      }

      let active = true
      // serverNow / demote の await 中に次 tick が重ならないよう同期ガードを立てる
      // (check-then-act の間に await を挟まない、の AGENTS 原則の適用)
      let inFlight = false

      /**
       * 「現在の host をいつから host として観測しているか」の端末ローカル時刻。
       * 一度 host を降りた端末が古い lastSeenAt を持ったまま再昇格した直後に、
       * observer が即 demote する誤検知を防ぐヒステリシス。health timer の
       * Date.now と同様、correctness には使わず判定の猶予にだけ使う
       */
      let observedHostId: string | null = null
      let observedHostSince = 0

      const tick = async (): Promise<void> => {
        if (!active || session !== subscriptionSession || inFlight) {
          return
        }

        const { selfId, entities } = store.getState().synqux.connections
        if (!selfId) {
          return
        }

        const hostId = deriveHostId(Object.values(entities)) ?? null
        if (hostId !== observedHostId) {
          observedHostId = hostId
          observedHostSince = Date.now()
        }
        if (hostId === null) {
          return
        }

        inFlight = true
        try {
          if (hostId === selfId) {
            // 自分が host: 生存を書く。失敗は次 tick の retry に委ねる (automations
            // と同じ政策 — heartbeat が書けない状態が続けば demote されるのが正しい)
            await transport.heartbeat().catch(() => undefined)
            return
          }

          // observer: host の観測開始から閾値経過するまでは判定しない (上記の再昇格
          // 直後ケースと、途中参加直後に古い pool 観で demote するケースの両方を防ぐ)
          if (Date.now() - observedHostSince < hostLiveness.staleThresholdMs) {
            return
          }

          let now: number
          try {
            now = await transport.serverNow()
          } catch {
            return
          }
          if (!active || session !== subscriptionSession) {
            return
          }

          // await 中の pool 変化を拾い直し、host が替わっていたら判定しない
          const currentEntities = store.getState().synqux.connections.entities
          const peers = Object.values(currentEntities)
          if (deriveHostId(peers) !== hostId) {
            return
          }
          const host = currentEntities[hostId]
          if (host === undefined) {
            return
          }

          // lastSeenAt 未記録 (一度も heartbeat していない新 host) は connected 起点
          const lastSeen = Math.max(host.lastSeenAt ?? 0, host.connected)
          if (now - lastSeen <= hostLiveness.staleThresholdMs) {
            return
          }

          // 候補不在ガード: demote しても host 不在の完全停止になるだけなら悪化を
          // 避けて何もしない (次 tick で pool が変わっていれば再評価される)
          const demotedPool = peers.map((peer) =>
            peer.id === hostId ? { ...peer, role: 'guest' as const } : peer,
          )
          if (deriveHostId(demotedPool) === undefined) {
            return
          }

          // 複数 observer の同時 demote は同値書き込みで冪等 (transport 契約 11)。
          // 失敗は握りつぶし、stale が続いていれば次 tick で再評価する
          await transport.demotePeer(hostId).catch(() => undefined)
        } finally {
          inFlight = false
        }
      }

      const timer = setInterval(
        () => void tick(),
        hostLiveness.heartbeatIntervalMs,
      )
      cleanups.push(() => {
        active = false
        clearInterval(timer)
      })
    }

    // ---- standalone: transport に触れず local restore だけ行う ----
    if (sessionMode === 'standalone') {
      const subscriptionSession = createSubscriptionSession(
        {
          groupId,
          store,
          mode: sessionMode,
          localSnapshots:
            sessionLocalSnapshotsOption === false
              ? undefined
              : instanceLocalSnapshots,
          pendingDispatches: new Map(),
          syncState: createSessionSyncState(),
        },
        cleanups,
      )
      session = subscriptionSession
      cleanups.push(() => endSubscriptionSession(subscriptionSession))
      channelEngine.attachSession(sessionMode)
      cleanups.push(() => channelEngine.detachSession())
      store.dispatch(
        synquxActions.sessionStarted({ selfId: null, mode: sessionMode }),
      )
      cleanups.push(() => {
        store.dispatch(synquxActions.sessionEnded())
      })

      if (seedSynced !== undefined) {
        // seed は「新規 session の初期 state」なので localSnapshots は load せず
        // (明示 > 永続)、ordering も新規 session として初期化する — 前 session の
        // 値を引き継ぐと、seed 起点の snapshot に古い ordering が焼かれるほか、
        // synced 復帰時の backlog replay が added guard で破棄されたり
        // 発行高水位の残留で host 裁定が詰まる (reset の doc 参照)。
        // 差し替え自体は通常の restore 経路 (result 除去含む) に合流する
        ordering.reset()
        store.dispatch(
          synquxRestored({ synced: clearRestoredResult(seedSynced) }),
        )

        // seed は session-scoped: teardown で synced subtree を reducer の初期
        // state へ戻す。残すと snapshot 欠損の synced 復帰で seed が正史へ暗黙
        // マージされる (local 分岐のマージは線形化モデルと非互換、ADR-0018)。
        // 初期化済みなら「initial + backlog replay」が正史の再構築になる。
        // probe の type は予約 namespace (synqux/) 配下 — kit が同 prefix の
        // 定義を throw で拒否するため、consumer の case reducer と衝突しない
        cleanups.push(() => {
          store.dispatch(
            synquxRestored({
              synced: config.selectSynced(
                rootReducer(undefined, { type: 'synqux/seedProbe' }),
              ),
            }),
          )
        })
      } else {
        const payload =
          await subscriptionSession.localSnapshots?.loadSnapshot(groupId)
        signal?.throwIfAborted()

        if (payload) {
          const envelope = parseSnapshotPayload(payload)
          ordering.restore(envelope.ordering)
          store.dispatch(
            synquxRestored({ synced: clearRestoredResult(envelope.synced) }),
          )
        }
      }

      startAutomationEngine(subscriptionSession)

      changePhase(store, 'live')

      return subscriptionSession.teardown
    }

    // ---- synced: presence 登録 → restore → requests 購読 ----

    const healthEquals = (left: SynquxHealth, right: SynquxHealth): boolean =>
      left.phase === right.phase &&
      left.expectedSeq === right.expectedSeq &&
      left.maxSeenSeq === right.maxSeenSeq &&
      left.gapSince === right.gapSince

    let unrecoverableNotified = false
    const updateHealth = (health: SynquxHealth): void => {
      const previous = store.getState().synqux.health
      if (healthEquals(previous, health)) {
        return
      }

      store.dispatch(synquxActions.healthChanged(health))
      if (
        !unrecoverableNotified &&
        previous.phase !== 'unrecoverable' &&
        health.phase === 'unrecoverable'
      ) {
        unrecoverableNotified = true
        try {
          config.onUnrecoverable?.()
        } catch (error) {
          // consumer の失敗 UI callback が投げても、購読 teardown や回復処理を
          // 止めず、診断可能な形で console にだけ残す。
          console.error(error)
        }
      }
    }

    // 購読の回復不能な打ち切り (permission denied 等、transport 契約 8、ADR-0012)。
    // 自動 retry しない — rules ミス等は購読し直しても失敗し続けるだけなので、
    // unrecoverable を提示して unsubscribe → 再 subscribe の判断を consumer に委ねる
    let torndown = false
    let fatalHealth: SynquxHealth | null = null
    const handleTransportError = (error: unknown): void => {
      if (torndown || fatalHealth !== null) {
        return
      }

      fatalHealth = {
        phase: 'unrecoverable',
        expectedSeq: ordering.appliedSeq() + 1,
        maxSeenSeq: ordering.maxSeenSeq(),
        gapSince: Date.now(),
      }
      console.error(
        '[synqux] Transport subscription was terminated (permission denied etc). ' +
          'Sync is unrecoverable until unsubscribe / resubscribe.',
        error,
      )

      updateHealth(fatalHealth)
    }

    const { selfId } = await transport.connect({ groupId, role, label, signal })
    cleanups.push(() => transport.disconnect())
    signal?.throwIfAborted()

    const unsubscribePeers = transport.subscribePeers({
      onAdded: (peer) => store.dispatch(synquxActions.peerUpserted(peer)),
      onChanged: (peer) => store.dispatch(synquxActions.peerUpserted(peer)),
      onRemoved: (peer) => store.dispatch(synquxActions.peerRemoved(peer.id)),
      onError: handleTransportError,
    })
    cleanups.push(unsubscribePeers)

    store.dispatch(synquxActions.sessionStarted({ selfId, mode: sessionMode }))
    cleanups.push(() => {
      store.dispatch(synquxActions.sessionEnded())
    })

    // session 寿命の同期状態。session オブジェクト確定前の受信 routing / restore も
    // これを closure で共有し、破棄は session と運命を共にする (手動リセット不要)
    const syncState = createSessionSyncState()
    cleanups.push(() => {
      // state 自体は不可達になるが、待機中の persisted timer だけは資源として畳む
      for (const entry of syncState.pendingPersistedEffects) {
        clearTimeout(entry.timer)
      }
      syncState.pendingPersistedEffects.clear()
    })

    // 復帰端末は snapshot (synced + 順序状態) を復元してから requests を購読する。
    // 途中参加・リロード・host migration をまたいでも状態と順序保証が継続する
    const payload = await transport.loadSnapshot(groupId)
    signal?.throwIfAborted()

    if (payload) {
      const envelope = parseSnapshotPayload(payload)
      ordering.restore(envelope.ordering)
      store.dispatch(
        synquxRestored({ synced: clearRestoredResult(envelope.synced) }),
      )
      // persisted watermark の情報源 (c): load できた snapshot の fence は
      // 耐久化済みの事実 (ADR-0021 Decision 3)
      updatePersistedWatermark(syncState, {
        ballot: envelope.ordering.ballot,
        appliedSeq: envelope.ordering.appliedSeq,
      })
      syncState.observedSyncEvidence = true
    }

    // 初回購読 barrier (ADR-0021 Decision 1) の進行状態。onReady 到達と
    // 「配送済み裁定列の適用完了」の両方を待ってから live へ遷移する
    let initialBacklogReady = false
    let initialBacklogTargetSeq = 0
    let initialOnReadyConsumed = false

    const rejectUnknownSchema = (envelope: RequestEnvelope): boolean => {
      if (envelope.v === SYNQUX_SCHEMA_VERSION) {
        return false
      }

      // wire format の新旧混在は黙って無視せず、明示的に拒否して運用側に知らせる
      console.error(
        `[synqux] Rejected request ${envelope.id}: unsupported schema version ${String(envelope.v)}`,
      )
      return true
    }

    // NOTE after (id 辞書順フィルタ) は使わない: id 順は端末時計依存で
    // 「id は古いが seq は新しい」request を取り逃がすため、全量購読して
    // 適用済み分は seq / 直近窓で破棄する (ADR-0002 Decision 5)。再取得コストは
    // transport の retention 契約 (snapshot 地点より古い requests の prune) で抑える
    const requestHandlers: Parameters<SynquxTransport['subscribeRequests']>[1] =
      {
        onAdded: (envelope) => {
          if (rejectUnknownSchema(envelope)) {
            return
          }

          // この group の envelope を観測した = checkpoint の適格証拠
          // (dedup で破棄される再配送でも証拠にはなる)
          syncState.observedSyncEvidence = true

          // 同一 request の added 重複配送 (遅延ののち重複) を破棄する
          if (!ordering.acceptAdded(envelope.id)) {
            return
          }

          const request = parseEnvelope(envelope)
          ordering.observe({ ballot: request.ballot, seq: request.seq })

          // restore タイミング次第で裁定済み request が added で届く。
          // 裁定済みのものは changed 相当として適用側の待機 loop に回す。
          // 契約 3 強化 (added-before-changed) により「既裁定のまま added で
          // 届いた」= restore・途中参加・再購読の再配送のいずれか (= この端末に
          // とっての歴史) と確定するため、replay と印す (ADR-0021 Decision 2)
          if (request.responsedBy) {
            syncState.replayDeliveredIds.add(request.id)
            store.dispatch(synquxActions.requestChanged({ request }))
            return
          }

          store.dispatch(synquxActions.requestAdded({ request }))
        },

        onChanged: (envelope) => {
          if (rejectUnknownSchema(envelope)) {
            return
          }

          syncState.observedSyncEvidence = true

          const request = parseEnvelope(envelope)

          // host により裁定されたものだけ受け取る
          if (!request.responsedBy) {
            return
          }

          // 契約 3 強化により added より後の changed = 購読後の新裁定
          // (敗者の再裁定など)。replay 印を外して live の発火対象へ戻す
          syncState.replayDeliveredIds.delete(request.id)

          ordering.observe({ ballot: request.ballot, seq: request.seq })
          store.dispatch(synquxActions.requestChanged({ request }))
        },

        onError: handleTransportError,

        onReady: () => {
          // barrier (ADR-0021 Decision 1) は初回購読のみ対象。recovery の再購読
          // (openRequestsSubscription 再呼び出し) の onReady は消費しない
          if (initialOnReadyConsumed) {
            return
          }

          initialOnReadyConsumed = true
          initialBacklogReady = true
          // 「backlog として配送済みの裁定列を適用し終えたか」の到達目標。
          // onReady は buffer flush 後 (契約 12) のためここで観測最大を固定できる
          initialBacklogTargetSeq = ordering.maxSeenSeq()
          waker.notify()
        },
      }

    // 再購読ではこの関数から同じ routing を開き直す。unsubscribe closure も
    // 常に最新の購読を参照し、初回購読だけを解除する leak を避ける。
    const openRequestsSubscription = (): (() => void) =>
      transport.subscribeRequests({}, requestHandlers)

    // 前の session で見た request も、この session の購読で受け取り直す。
    // entities は session の終了で消えるので、guard を残すと未適用の request を失う。
    // 購読の開始と同期に added を配送する adapter があるので、購読の前に初期化する
    ordering.resetAddedGuard()
    let unsubscribeRequests = openRequestsSubscription()
    cleanups.push(() => unsubscribeRequests())

    // persisted watermark の情報源 (b): fence の変更購読 (ADR-0021 Decision 3)。
    // optional — 未実装 adapter では (a)(c) のみが情報源になり、非 host 端末の
    // 'persisted' rule は実質 timeout drop になる (契約 13 に明記済みの縮退)
    if (transport.subscribeSnapshotFence) {
      const unsubscribeFence = transport.subscribeSnapshotFence(
        groupId,
        (fence) => updatePersistedWatermark(syncState, fence),
      )
      cleanups.push(unsubscribeFence)
    }

    let gapStartedAt: number | null = null
    let lastAppliedSeq = ordering.appliedSeq()
    let recoveryStage: 'none' | 'resubscribed' | 'restored' = 'none'
    let stageStartedAt: number | null = null
    let recoveryInFlight = false

    const resetRecovery = (): void => {
      recoveryStage = 'none'
      stageStartedAt = null
      recoveryInFlight = false
    }

    const recoveryHealth = (
      phase: Exclude<SynquxHealth['phase'], 'ok'>,
      applied: number,
      maxSeen: number,
    ): SynquxHealth => ({
      phase,
      expectedSeq: applied + 1,
      maxSeenSeq: maxSeen,
      gapSince: gapStartedAt,
    })

    const subscriptionSession = createSubscriptionSession(
      {
        groupId,
        store,
        mode: sessionMode,
        // synced session は local snapshot を一切参照しないが、session shape を固定する。
        localSnapshots: undefined,
        pendingDispatches: new Map(),
        syncState,
      },
      cleanups,
    )
    session = subscriptionSession
    cleanups.push(() => endSubscriptionSession(subscriptionSession))
    channelEngine.attachSession(sessionMode)
    cleanups.push(() => channelEngine.detachSession())

    /**
     * gap の証拠となる「群が到達した seq」(ADR-0029)。観測済み最大 seq に加え、
     * 耐久化済み水位も数える — 裁定 (changed) が欠落した端末は seq を観測できず、
     * catch-up barrier で止まったままになるため。health と restore の再判定で共有する
     */
    const gapTargetSeq = (): number =>
      Math.max(ordering.maxSeenSeq(), syncState.maxPersistedAppliedSeq)

    /**
     * snapshot の正史で ordering と synced を置換し、未適用の裁定を再評価する。
     * restore と dispatch は await を挟まない同期ブロックにし、待機 fork の
     * 適用と restore が中途半端な ordering/state の組を観測しないようにする
     */
    const applySnapshot = (
      envelope: ReturnType<typeof parseSnapshotPayload>,
    ): void => {
      ordering.restore(envelope.ordering)
      subscriptionSession.syncState.expectedSyncedByRequest.clear()
      store.dispatch(
        synquxRestored({
          synced: clearRestoredResult(envelope.synced),
        }),
      )
      waker.notify()

      // 再裁定 envelope を isApplied 残留で破棄した fork は break 済みで
      // 死んでいる。resubscribe (stage a) は restore (stage b) より前に
      // 走るため、restore で purge しても再処理する主体がいない。
      // 二重 fork は isApplied / isProcessing / entity 消滅 / tiebreak の
      // 既存ガードが吸収するため、未適用の裁定済み entity を再評価する。
      for (const request of Object.values(
        store.getState().synqux.requests.entities,
      )) {
        if (request.seq !== undefined && !ordering.isApplied(request.id)) {
          store.dispatch(synquxActions.requestChanged({ request }))
        }
      }
    }

    const restoreFromLatestSnapshot = async (): Promise<void> => {
      recoveryInFlight = true
      const appliedBeforeLoad = ordering.appliedSeq()

      try {
        const latestPayload = await transport.loadSnapshot(groupId)

        // load 中に unsubscribe されたセッションへ state を dispatch しない。
        if (torndown || session !== subscriptionSession) {
          return
        }

        const applied = ordering.appliedSeq()
        const maxSeen = gapTargetSeq()

        // await 中に欠落 envelope が遅着した場合は自然回復を優先する。
        // 古い snapshot でその進行を上書きしないため、必ず await 後に再判定する。
        if (applied > appliedBeforeLoad || maxSeen <= applied) {
          gapStartedAt = null
          lastAppliedSeq = applied
          resetRecovery()
          updateHealth(OK_HEALTH)
          return
        }

        if (latestPayload) {
          const envelope = parseSnapshotPayload(latestPayload)

          // load できた fence は restore 採否と無関係に耐久化済みの事実
          // (persisted watermark の情報源 (c)、ADR-0021 Decision 3)
          updatePersistedWatermark(subscriptionSession.syncState, {
            ballot: envelope.ordering.ballot,
            appliedSeq: envelope.ordering.appliedSeq,
          })
          subscriptionSession.syncState.observedSyncEvidence = true

          // fencing により同値 snapshot も正史として信頼できる。同値受理は
          // dual-host 早期適用の同 seq 分岐を正史へ引き戻す唯一の手段であり、
          // 健全端末に対しては冪等な restore になる。
          if (envelope.ordering.appliedSeq >= applied) {
            applySnapshot(envelope)
          }
        }

        recoveryStage = 'restored'
        stageStartedAt = Date.now()
      } finally {
        recoveryInFlight = false
      }
    }

    /**
     * 解決しない衝突のうち、いま snapshot で照合するものを返す。
     * - 衝突が stallAfterMs を超えて残った
     * - 衝突が解決しないまま直近適用窓から外れた。後からは判定できない
     * 試した衝突は、次の照合を stallAfterMs の後へ送る
     */
    const takeDueRivals = (now: number): RequestEnvelope['id'][] => {
      const { unresolvedRivals } = syncState
      const entities = store.getState().synqux.requests.entities
      const due: RequestEnvelope['id'][] = []

      for (const [id, rival] of unresolvedRivals) {
        const seq = entities[id]?.seq
        if (
          seq === undefined ||
          ordering.isApplied(id) ||
          !ordering.isStale(seq)
        ) {
          // 適用、再裁定、破棄のどれかで解決した
          unresolvedRivals.delete(id)
          continue
        }
        if (
          now >= rival.nextCheckAt ||
          (rival.attempts === 0 && ordering.isBeyondWindow(seq))
        ) {
          rival.attempts += 1
          rival.nextCheckAt = now + stallAfterMs
          due.push(id)
        }
      }

      return due
    }

    /**
     * 解決しない衝突を、snapshot で照合する。裁定印ではどちらが正史かを
     * 決められない。snapshot が自端末と同じ地点で同じ synced なら、自端末は
     * 健全で、衝突は敗者である。違えば、自端末が敗者を先に適用しているので
     * restore する。snapshot が自端末より古い間は判定できないので、試し直す
     */
    let rivalCheckInFlight = false
    const checkRivalsAgainstSnapshot = async (
      ids: RequestEnvelope['id'][],
    ): Promise<void> => {
      rivalCheckInFlight = true
      const { unresolvedRivals, checkedRivals } = syncState
      const settle = (): void => {
        for (const id of ids) {
          unresolvedRivals.delete(id)
          checkedRivals.add(id)
        }
      }

      try {
        const latestPayload = await transport.loadSnapshot(groupId)
        if (torndown || session !== subscriptionSession) {
          return
        }

        const envelope = latestPayload
          ? parseSnapshotPayload(latestPayload)
          : null
        const applied = ordering.appliedSeq()

        // 判定できない: snapshot が無いか古い、gap の回復が動いている、自分の
        // 裁定が ack 待ちである。ack 待ちの裁定は、置換の前の state を snapshot へ
        // 保存してしまう
        if (
          envelope === null ||
          envelope.ordering.appliedSeq < applied ||
          gapTargetSeq() > applied ||
          recoveryInFlight ||
          ordering.hasPendingIssue()
        ) {
          for (const id of ids) {
            if (
              (unresolvedRivals.get(id)?.attempts ?? 0) >= RIVAL_CHECK_LIMIT
            ) {
              unresolvedRivals.delete(id)
              checkedRivals.add(id)
            }
          }
          return
        }

        updatePersistedWatermark(subscriptionSession.syncState, {
          ballot: envelope.ordering.ballot,
          appliedSeq: envelope.ordering.appliedSeq,
        })

        // 健全な端末の state は置換しない。置換は result を消す
        const healthy =
          envelope.ordering.appliedSeq === applied &&
          canonicalStringify(clearRestoredResult(envelope.synced)) ===
            canonicalStringify(
              clearRestoredResult(config.selectSynced(store.getState())),
            )
        if (!healthy) {
          applySnapshot(envelope)
          // 置換で、ほかの衝突の判定も済んだ
          for (const id of unresolvedRivals.keys()) {
            checkedRivals.add(id)
          }
          unresolvedRivals.clear()
        }
        settle()
      } finally {
        rivalCheckInFlight = false
      }
    }

    // host の respond の遅延を presence の slow で全端末へ知らせる。host かどうかで
    // 分けない: 非 host は値を持たないので false になり、host でなくなった端末も
    // 窓が空になった時点で自分で false へ戻す
    // null = presence 上の値が不明 (書き込みの失敗後)。次の tick で必ず書き直す
    let reportedSlow: boolean | null = false
    let slowUpdateInFlight = false
    const evaluateSlow = (): void => {
      // 単調時計で測る。端末時計の変更で、遅延の誤検知や見逃しを起こさない
      const now = performance.now()
      const { ackSamples, pendingResponds } = syncState
      while (ackSamples[0] && now - ackSamples[0].at > SLOW_WINDOW_MS) {
        ackSamples.shift()
      }

      let maxAckMs = 0
      for (const sample of ackSamples) {
        maxAckMs = Math.max(maxAckMs, sample.ackMs)
      }
      // host でない端末は ack 待ちを持たない (降格の観測で捨てる)。peer の変更を
      // 経ない降格の取りこぼしを、ここでも拾う
      if (!isSelfHost(store.getState() as TRoot)) {
        pendingResponds.clear()
      }
      for (const startedAt of pendingResponds.values()) {
        maxAckMs = Math.max(maxAckMs, now - startedAt)
      }

      const slow = maxAckMs > slowThresholdMs
      // 書き込み中は次を出さない (結果は次の tick で再評価する)
      if (slow === reportedSlow || slowUpdateInFlight || torndown) {
        return
      }

      slowUpdateInFlight = true
      void (async () => {
        try {
          await transport.updateSelf({ slow })
          reportedSlow = slow
        } catch (error) {
          // 失敗した書き込みが presence に届いたかは分からない
          reportedSlow = null
          console.error(error)
        } finally {
          slowUpdateInFlight = false
        }
      })()
    }

    /**
     * envelope の在否ではなく ordering の進行だけを見る。dual-host の敗者を先に
     * 適用した stall では、再裁定 envelope が entities に残ったままになるため。
     * Date.now はヒステリシスと診断表示にしか使わず、適用順の correctness は
     * 引き続き host 採番 seq だけで決まるため端末時計で十分。
     */
    const healthTimer = setInterval(() => {
      // gap の判定は途中で return するので、slow の判定を先に行う
      evaluateSlow()

      const applied = ordering.appliedSeq()

      // transport 購読の打ち切りは gap の有無と無関係に回復不能 (ADR-0012)。
      // gap なし (maxSeen <= applied) の ok 巻き戻しより先に判定する
      if (fatalHealth !== null) {
        updateHealth(fatalHealth)
        return
      }

      const maxSeen = gapTargetSeq()
      const now = Date.now()

      // gap がある間は、下の回復が同じ restore まで進むので任せる
      if (maxSeen <= applied && !recoveryInFlight && !rivalCheckInFlight) {
        const dueRivals = takeDueRivals(now)
        if (dueRivals.length > 0) {
          void checkRivalsAgainstSnapshot(dueRivals).catch(console.error)
        }
      }

      if (applied > lastAppliedSeq || maxSeen <= applied) {
        gapStartedAt = null
        resetRecovery()
        lastAppliedSeq = applied
        updateHealth(OK_HEALTH)
        return
      }
      lastAppliedSeq = applied

      if (maxSeen > applied && gapStartedAt === null) {
        gapStartedAt = now
      }

      if (gapStartedAt === null || now - gapStartedAt < stallAfterMs) {
        updateHealth(OK_HEALTH)
        return
      }

      if (recoveryStage === 'none') {
        // stalled は consumer が検知できる遷移状態とし、次 heartbeat で (a) を始める。
        if (store.getState().synqux.health.phase !== 'stalled') {
          updateHealth(recoveryHealth('stalled', applied, maxSeen))
          return
        }

        // (a) は配送欠落を全量再配送で治す段階。added dedup を先に reset
        // しなければ、まさに取り直したい envelope 自体を握りつぶしてしまう。
        ordering.resetAddedGuard()
        unsubscribeRequests()
        unsubscribeRequests = openRequestsSubscription()
        recoveryStage = 'resubscribed'
        stageStartedAt = now
        updateHealth(recoveryHealth('recovering', applied, maxSeen))
        return
      }

      if (store.getState().synqux.health.phase === 'unrecoverable') {
        updateHealth(recoveryHealth('unrecoverable', applied, maxSeen))
        return
      }

      updateHealth(recoveryHealth('recovering', applied, maxSeen))

      if (
        recoveryStage === 'resubscribed' &&
        !recoveryInFlight &&
        !rivalCheckInFlight &&
        stageStartedAt !== null &&
        now - stageStartedAt >= stallAfterMs
      ) {
        // (b) は isApplied ガードで再配送が効かない dual-host 早期適用を、
        // 正史 snapshot へ置換して治す段階。
        void restoreFromLatestSnapshot().catch((error: unknown) => {
          console.error(error)
          if (session === subscriptionSession) {
            recoveryStage = 'restored'
            stageStartedAt = Date.now()
          }
        })
        return
      }

      if (
        recoveryStage === 'restored' &&
        stageStartedAt !== null &&
        now - stageStartedAt >= stallAfterMs
      ) {
        // 1 gap エピソード 1 巡で止める。無限 retry は transport 障害時の
        // 帯域消費と consumer の reload loop を作るだけで、correctness を増さない。
        updateHealth(recoveryHealth('unrecoverable', applied, maxSeen))
      }
    }, HEALTH_CHECK_INTERVAL_MS)
    cleanups.push(() => clearInterval(healthTimer))

    // 間引きで保留中の snapshot を、session と接続が生きているうちに transport へ
    // 書き込み依頼する (ADR-0030)。host が普通に退室したときに最新の復帰点を残す
    // ため。完了は待たない (従来の裁定ごと保存も teardown は待っていない。offline の
    // firebase は set が settle せず teardown を塞ぐ)。失敗は run 内で握りつぶす
    cleanups.push(() => snapshotThrottle.flush())

    // 最後に push = 逆順 teardown の先頭で立つ。以後に遅れて届く transport の
    // onError が、破棄済み session の store へ health を書き込むのを防ぐ
    cleanups.push(() => {
      torndown = true
    })

    // 初回購読 barrier (ADR-0021 Decision 1): onReady 到達と backlog の適用完了を
    // 有界に待つ。live の意味論を「barrier までに観測した裁定列を適用済み」へ復元し、
    // automations / host-liveness が catch-up 途中の state を評価しないよう engine
    // 起動も live 遷移の後ろに置く。timeout 縮退後の gap は health / recovery が治す
    const barrierDeadline = Date.now() + INITIAL_BACKLOG_TIMEOUT_MS
    while (
      !(initialBacklogReady && ordering.appliedSeq() >= initialBacklogTargetSeq)
    ) {
      const remaining = barrierDeadline - Date.now()
      if (remaining <= 0) {
        break
      }
      await waker.wait(Math.min(remaining, WAKE_FALLBACK_MS))
      signal?.throwIfAborted()
    }
    syncState.barrierPassed = true

    changePhase(store, 'live')
    startAutomationEngine(subscriptionSession)
    startHostLivenessEngine(subscriptionSession)

    // checkpoint トリガー (a): barrier 通過時点で host なら、stale snapshot を
    // 追いつき済みの自分の state で解消する (ADR-0021 Decision 4)
    maybeCheckpoint(store.getState())

    return subscriptionSession.teardown
  }

  const subscribe = async (
    options: SynquxSubscribeOptions<TRoot, TSynced>,
  ): Promise<() => Promise<void>> => {
    if (teardownInFlight) {
      throw new Error(
        'synqux is still unsubscribing. Await unsubscribe completion before subscribing again.',
      )
    }

    if (session || subscribing) {
      throw new Error('synqux is already subscribed')
    }

    // check-then-act の間に await を挟まず、初期化中であることを先に確定する。
    subscribing = true
    const cleanups: SubscribeCleanup[] = []

    try {
      // 既に abort 済みの場合も subscribe 失敗政策の対象にするため、共通の
      // rollback / onSubscribeFailed 経路へ入れてから初期化を始める。
      options.signal?.throwIfAborted()
      return await initializeSubscription(options, cleanups)
    } catch (error) {
      // ordering.restore 済みでも次回の全量 restore が完全置換するため rollback
      // しない。その他の副作用は逆順に片付け、cleanup 失敗より元 error を優先する。
      await runSubscribeCleanups(cleanups, false)
      if (config.onSubscribeFailed) {
        try {
          config.onSubscribeFailed(error)
        } catch (callbackError) {
          // consumer の失敗遷移が投げても、手続き購読へ返す元の失敗を変えない。
          console.error(callbackError)
        }
      } else {
        console.error(
          '[synqux] subscribe failed and no onSubscribeFailed is configured. The device may be left silently unconnected.',
          error,
        )
      }
      throw error
    } finally {
      subscribing = false
    }
  }

  const unsubscribe = (): Promise<void> => {
    if (subscribing) {
      return Promise.reject(
        new Error(
          'synqux subscription is still initializing. Abort initialization with the subscribe options signal.',
        ),
      )
    }

    return session?.teardown() ?? teardownInFlight ?? Promise.resolve()
  }

  const dispatchAndWait = (
    action: TAction,
    options?: { signal?: AbortSignal },
  ): Promise<Result<TAction>> => {
    const subscriptionSession = session
    if (!subscriptionSession) {
      throw new Error(
        'synqux is not subscribed. Call subscribe() before dispatchAndWait().',
      )
    }
    if (!config.isSyncedAction(action)) {
      return Promise.reject(
        new Error('dispatchAndWait requires a synced action'),
      )
    }

    const root = subscriptionSession.store.getState()
    const shouldRequest =
      root.synqux.mode === 'synced' && !!root.synqux.connections.selfId
    if (shouldRequest && !canRequest(root)) {
      return Promise.reject(
        new Error('dispatchAndWait cannot dispatch while canRequest is false'),
      )
    }

    const signal = options?.signal
    if (signal?.aborted) {
      return Promise.reject(signal.reason)
    }

    const source = action as UnknownAction
    const sourceHash = (source.meta as SynquxActionMeta | undefined)?.hash
    const hash =
      typeof sourceHash === 'string' && sourceHash !== ''
        ? sourceHash
        : generateActionHash()

    // 同一 hash の待機中再発行 = 同一 action オブジェクトの再 dispatch。
    // 機構は重複排除しない (ADR-0024) ため、silent な resolver 上書きにせず
    // 明示的に reject して「creator を呼び直す」契約へ誘導する
    if (subscriptionSession.pendingDispatches.has(hash)) {
      return Promise.reject(
        new Error(
          `dispatchAndWait is already pending for hash "${hash}". ` +
            'Re-dispatching the same action object is not deduplicated — call the action creator again.',
        ),
      )
    }
    const meta = source.meta as SynquxActionMeta | undefined
    const dispatchedAction = {
      ...source,
      meta: {
        ...meta,
        hash,
        // meta setter は既存 hash を尊重して素通しするため、standalone でも通常の
        // dispatch と同じ形になるよう dispatched もここで補う。
        dispatched: meta?.dispatched ?? Date.now(),
      },
    } as unknown as TAction

    return new Promise<Result<TAction>>((resolve, reject) => {
      const onAbort = (): void => {
        const pending = subscriptionSession.pendingDispatches.get(hash)
        if (!pending) {
          return
        }
        subscriptionSession.pendingDispatches.delete(hash)
        pending.removeAbortListener()
        reject(signal?.reason)
      }
      const removeAbortListener = (): void =>
        signal?.removeEventListener('abort', onAbort)

      subscriptionSession.pendingDispatches.set(hash, {
        resolve,
        reject,
        removeAbortListener,
      })
      signal?.addEventListener('abort', onAbort, { once: true })

      try {
        // request 経路の push failure は次の transport 回復を待つ契約であり、
        // dispatchAndWait 自体の reject 理由にはしない。consumer は AbortSignal で
        // 待機期限を選べる。
        void Promise.resolve(
          subscriptionSession.store.dispatch(dispatchedAction),
        ).catch(() => undefined)
      } catch {
        // middleware の同期 throw も同様に resolver を維持し、abort/unsubscribe
        // だけを reject 理由とする。
      }
    })
  }

  const setRole = async (role: PeerRole): Promise<void> => {
    if (!session) {
      throw new Error(
        'synqux is not subscribed. Call subscribe() before setRole().',
      )
    }
    if (session.mode === 'standalone') {
      return
    }

    // state 上の自 peer が既に目標 role なら transport へ書かない (冪等、ADR-0014 追補)。
    // 自 peer が presence 反映前で state に居ない間は比較材料がないため素通しで更新する
    const self = selectSelf(session.store.getState())
    if (self && (self.role ?? 'player') === role) {
      return
    }

    await transport.updateSelf({ role })
  }

  return {
    // 実行順: meta 付与 → (fork 系) → request 化。listener 2 つは actionRequest より
    // 前段に置き、内部 action (requestAdded/Changed) の匹配を request 化と分離する
    middlewares: [
      metaSetterMiddleware,
      requestListener.middleware,
      responseListener.middleware,
      actionRequestMiddleware,
    ],
    reducer: synquxReducer,
    // 委譲 echo: store に配線される関数は不変のまま、差し替えは委譲先だけ変える
    rootReducer: (state, action) => rootReducer(state, action),
    replaceRootReducer: (next) => {
      pendingRootReducer = next
      settleRootReducer()
    },
    replaceRules: (next) => {
      // 全部を先に検証してから差し替える (一部だけ入れ替わる中途半端を作らない)
      const previous = { configAutomations, configListeners, requests }
      configAutomations = next.automations ?? configAutomations
      configListeners = next.listeners ?? configListeners
      requests = next.requests ?? requests
      const nextAutomations = composeAutomations()
      const nextListeners = composeListeners()
      try {
        validateAutomations(nextAutomations)
        validateListeners(nextListeners)
      } catch (error) {
        ;({ configAutomations, configListeners, requests } = previous)
        throw error
      }
      if (next.listeners || next.requests) {
        listeners = nextListeners
        hasAllScopeListeners = listeners.some(
          (listener) => listener.scope === 'all',
        )
      }
      if (next.automations || next.requests) {
        automations = nextAutomations
        // engine は session の live 遷移後にだけ存在する。未起動なら次の起動が新 rule 群を読む
        automationEngine?.restart()
      }
    },
    subscribe,
    unsubscribe,
    dispatchAndWait,
    setRole,
    channel: <TValue>(name: string, options?: SynquxChannelOptions) =>
      channelEngine.channel(name, options) as SynquxChannel<TValue>,
  }
}

/**
 * restore した synced state の result は復元しない (移植元 loadGameState の
 * clearResultFromGameState 踏襲)。result は transient な通知であり、
 * リロード時に過去の toast を再生してしまうのを防ぐ
 */
const clearRestoredResult = (synced: unknown): unknown => ({
  ...(synced as SynquxSynced),
  result: null,
})
