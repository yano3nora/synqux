/**
 * synqux - Client-host realtime sync for Redux apps
 *
 * 設計は docs/ADR-0001-design.md、同期仕様は docs/SPEC-0001-requests-sync.md、
 * 公開 API の境界と理由は docs/SPEC-0002-public-api.md を参照。
 */
export const SYNQUX_VERSION = '0.22.1'

// 共有語彙 (契約型)
export * from './core/types.js'

// action identity と consumer 型語彙 (ADR-0024 / ADR-0025 / ADR-0026)
// createSyncedAction / createSyncedSlice は defineSynqux の戻りからのみ提供する
// (registry 登録のため。定義非経由の creator は「作れるのに同期されない」抜け道になる)
export {
  generateActionHash,
  type CreateSyncedAction,
  type SyncedRejection,
  type SyncedValidate,
  type LocalAction,
  type SyncedAction,
  type SyncedActionHash,
  type SyncedActionMeta,
} from './core/action.js'
export { defineSynqux, type SynquxTypes } from './core/define-synqux.js'

// host の外部 I/O を伴う request (ADR-0032)。createSyncedRequest は defineSynqux の
// 戻りからのみ提供する (createSyncedAction と同じく registry 登録のため)
export type {
  CreateSyncedRequest,
  InflightRequest,
  InflightState,
  SyncedRequest,
  SyncedRequestAborted,
  SyncedRequestDefinition,
  SyncedRequestResolved,
  WithInflight,
} from './core/synced-request.js'

// locals slice の型付け (ADR-0027)
// TRoot は配線フェーズの生成物のため defineSynqux からは配らない —
// consumer が RootState 導出後に buildCreateLocalSlice<TRoot, TMeta>() で束縛する
export {
  buildCreateLocalSlice,
  type CreateLocalSlice,
  type LocalActionOf,
  type LocalMatcherBuilder,
  type LocalSliceCaseReducers,
  type LocalValidate,
  type LocalReducerBuilder,
  type LocalUnknownAction,
  type WithLocalMeta,
} from './core/local-slice.js'

// channels — 裁定なし高頻度同期チャネル (ADR-0028)。handle は instance の
// synqux.channel() から取得する。ここで配るのは型のみ
export {
  type SynquxChannel,
  type SynquxChannelHandlers,
  type SynquxChannelOptions,
} from './core/channels.js'

// セットアップ層
export {
  createSynqux,
  type CreateSynquxConfig,
  type Synqux,
  type SynquxAutomation,
  type SynquxHostLiveness,
  type SynquxListener,
  type SynquxListenerContext,
  type SynquxSnapshotPolicy,
  type SynquxSubscribeOptions,
} from './core/create-synqux.js'
// HMR 一式の片割れ (instance 保持)。replaceReducers と対で使う (TASK-260904)
export { keepAcrossHmr, type HotContextLike } from './core/hmr.js'
export {
  createSynquxRootReducer,
  type SynquxRootState,
} from './core/root-reducer.js'
export { localStorageSnapshotStore } from './core/local-storage.js'

// primitive 方式 (helper が合わない consumer の脱出口) 用の内部 slice
export {
  synquxReducer,
  synquxRestored,
  type PendingRequest,
  type SynquxHealth,
  type SynquxPhase,
  type SynquxState,
} from './core/slice.js'

// ゲーム開発者層: reducer ヘルパーと読み取り selector
// (isMySucceededResult は defineSynqux の戻りからのみ提供する — syncedKey
//  束縛が必要なため。creators と同じ整理。ADR-0026)
export { isDeliveredSyncedAction, isSynquxAction } from './core/matchers.js'
export {
  generateResult,
  isResultForPeer,
  isSucceededResult,
  withDefaultResult,
  withErrorResult,
  withResult,
  withTransaction,
} from './core/results.js'
export {
  selectIsHost,
  selectIsLive,
  selectIsHostSlow,
  selectIsSyncStalled,
  selectIsSyncUnrecoverable,
  selectPeers,
  selectSelf,
  selectSelfId,
  selectSelfRole,
  selectSyncHealth,
  selectSyncPhase,
} from './core/selectors.js'
