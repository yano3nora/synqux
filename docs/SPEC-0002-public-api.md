# SPEC: 公開 API 境界

- Status: **Accepted (2026-07-05 レビュー反映済み)**。本書を正として Phase 1 の実装に入る
- 根拠: `ADR-0001-design.md` Decision 3 / 7 / 8 / 10 / 11、`ADR-0019-instance-unsubscribe.md`、移植元 (社内 repo) の現物コード
- 実装が進んで型定義が実体化したら、詳細シグネチャはコード (d.ts) を正とし、本書は「境界の線引きと理由」を保守する

## 設計コンセプト

移植元で「firebase 依存 (`subscribe-*.ts` / `create-request.ts` / `update-game-state.ts`)」と「consumer アプリ依存 (`GameState` / `isGameDomainAction` / rootReducer)」だった箇所をすべて注入に変え、core を「順序保証つき request/response ステートマシン」だけにする。モジュール変数 (`REVISIONS` / `REQUESTS` / `unsubs`) はインスタンス内部状態へ移す。

語彙の対応 (移植元 → synqux): `game` → synced (consumer が key 名を決める) / `gameId` → `groupId` / `Connection` → `Peer` (公開語彙のみ、封筒内部は connection のまま)。

## A1: 公開型シグネチャ

```ts
// ============================================================
// 共有語彙 (synqux main entry)
// ============================================================

export type PeerRole = 'player' | 'dedicated' | 'guest'

/** 同期グループ内の接続端末。読み取り専用で公開する (Decision 7) */
export type Peer = {
  id: string
  groupId: string
  /** transport のサーバ基準時刻。host 導出の全端末合意に使うため端末時計は使わない */
  connected: number
  /**
   * 端末の役割 (排他)。省略時 'player'
   * - player: 通常端末。dedicated 不在時、最新接続の player が host になる
   * - dedicated: ゲームに常駐するプロセス (lambda 等) を強制的に host にし、
   *   安定進行・無人進行を担う。存在時は最新接続の dedicated が host になる
   *   (移植元の agent 相当。dedicated server 文化からの命名)
   * - guest: host 選定から除外される参加者。request 発行は制限しない
   */
  role?: PeerRole
  /** 端末の識別ラベル (移植元で agent が持っていた process id 相当)。host 導出には使わない */
  label?: string
  /** この端末の respond の ack 待ち時間が slowThresholdMs を超えているか。host の値を selectIsHostSlow が読む */
  slow?: boolean
}

/** Result.message の型契約 (ADR-0008)。拡張は consumer が generics で行う */
export type ResultMessage = { text: string }

/**
 * reducer (唯一の判定器) が書き、host が読む成否判定結果
 * 拒否された request は state に痕跡を残せないため、result が失敗 feedback の
 * 唯一のチャネル。通知は message (UI 表示、表示は consumer 責務) と
 * log (console 出力、synqux が出力) の 2 系統 (ADR-0008)
 */
export type Result<
  TAction extends Action = Action,
  TMessage extends ResultMessage = ResultMessage,
> = {
  action: TAction
  type: 'error' | 'success'
  /** UI 表示想定データ。undefined なら画面通知なし。error かつ message なしは
      「log 専用の拒否」として dispatch 自体が省略される */
  message?: TMessage
  /** 通知先 peer id。standalone 時は [] で無条件表示 */
  targets: Peer['id'][]
  /** console 出力。synqux が type に応じて console.log / error へ targets 準拠で出力 */
  log?: string
}

/**
 * consumer の synced state への型契約 (Decision 7)
 * 移植元 GameState と違い revisions は含まない — 順序状態は synqux が
 * snapshot 封筒側で管理する (Decision 11)
 */
export type SynquxSynced<
  TAction extends Action = Action,
  TMessage extends ResultMessage = ResultMessage,
> = {
  result: Result<TAction, TMessage> | null
}

/** 端末ローカルの seq gap 検知・自動回復状態 */
export type SynquxHealth = {
  phase: 'ok' | 'stalled' | 'recovering' | 'unrecoverable'
  expectedSeq: number | null
  maxSeenSeq: number | null
  gapSince: number | null
}

export type SynquxPhase = 'idle' | 'subscribing' | 'live'

/**
 * synqux が action に載せる meta の契約 (wire 語彙、全 optional)
 * consumer が reducer で常用する型は SyncedActionMeta (ADR-0024 / 0025)。
 * synced reducer がゲーム判定に使ってよいのは hash / requestedBy / dispatched。
 * response 系は dual-host 窓で候補ごとに異なり得るため診断専用
 */
export type SynquxActionMeta = {
  /** request 経路を通った action に付与。actionRequest middleware の素通し判定を兼ねる */
  requestedBy?: Peer['id']
  /** transport サーバ基準の request 登録時刻 (RequestEnvelope.requested と同値) */
  dispatched?: number
  /** 裁定した host */
  responsedBy?: Peer['id']
  /** transport サーバ基準の裁定時刻 */
  responsed?: number
  /** 裁定の試行ごとに進む番号 */
  ballot?: number
  /** host が採番した適用順連番 */
  seq?: number
  /**
   * synced action の公開一意識別子 (ulid、ADR-0024)。封筒で運ばれ全端末同値。
   * consumer は同期 state の識別子 (record key 等) に使ってよい。
   * 辞書順は端末内生成順の目安で、端末間の適用順の正は seq
   */
  hash?: string
  /** locals reducer にのみ付与される直前実行結果 (createSynquxRootReducer)。synced には渡らない */
  root?: unknown
}

// ============================================================
// action identity と consumer 型語彙 (ADR-0024 / ADR-0025)
// ============================================================

/** synced action の公開一意識別子 (ulid、26 文字 Crockford base32) */
export type SyncedActionHash = string

/** hash (ulid) を直接採番する (通常は createSyncedAction が内部で行う) */
export function generateActionHash(): SyncedActionHash

/**
 * synced reducer が受ける action の meta (consumer の常用型)
 * hash / dispatched は required。root は locals reducer でのみ実在する
 */
export type SyncedActionMeta<TRoot = unknown> = Omit<SynquxActionMeta, 'root'> &
  Required<Pick<SynquxActionMeta, 'hash' | 'dispatched'>> & { root?: TRoot }

/** synced action 型 (createSyncedAction の生成物)。payload 横断の注釈用 */
export type SyncedAction<P = any, TRoot = unknown> = PayloadAction<P> & {
  meta: SyncedActionMeta<TRoot>
}

/** locals slice の reducers で PayloadAction<P> の代わりに使う注釈型 */
export type LocalAction<P = void, TRoot = unknown, TMeta extends object = object> =
  PayloadAction<P> & { meta?: { root?: TRoot } & TMeta }

/**
 * 拒否条件 (ADR-0031)。null なら適用できる。
 * synced は「その case reducer が見る state」と payload、裁定時は meta を受ける
 * (UI / テストの事前判定は meta を渡さない。時刻の条件は meta が無ければ通す)。
 * 拒否は withErrorResult の option と同じ形 (SyncedRejection)。string は { log } の短縮形。
 * TMessage は TState の Result 束縛から逆引きする。
 * local は root (TRoot) と payload を受け、result が無いので string のみ。
 * どちらも pure で軽く保つ (UI が毎 render 呼ぶ)
 */
export type SyncedRejection<TMessage extends ResultMessage = ResultMessage> =
  | string
  | { message?: TMessage; log?: string }
export type SyncedValidate<TState, P> = (
  state: TState,
  payload: P,
  meta?: SyncedActionMeta,
) => SyncedRejection<MessageOf<TState>> | null
export type LocalValidate<TRoot, P> = (root: TRoot, payload: P) => string | null

/**
 * locals slice 用 createSlice factory (ADR-0027)。runtime は RTK createSlice
 * への委譲で、extraReducers の builder に「locals reducer には meta.root が渡る」
 * 契約を型として与える (meta.root は交差ではなく**置換**で TRoot 型付け)。
 * reducers は plain / { prepare, reducer } に加えて `{ validate?, mutate, prepare? }`
 * 記法 (ADR-0031) を受ける: 生成 reducer は validate(meta.root, payload) が理由を
 * 返せば state を変えずに返し、null なら mutate を適用する。validate を持つ case は
 * meta.root を required にし、無ければ throw する (単体テストは createTestRootState
 * で root を付ける)。生成 creator は `validate` (LocalValidate<TRoot, P>) を持つ。
 * builder は RTK ActionReducerMapBuilder の宣言 subset: addCase (creator / type
 * 文字列) / addMatcher (guard / boolean) / addDefaultCase。addAsyncThunk 非対応。
 * TRoot (RootState) は配線フェーズの生成物のため defineSynqux からは配らない —
 * consumer がセットアップ層で 1 回だけ束縛し、LocalAction 注釈型は
 * LocalActionOf で束縛済み factory から逆引きする (供給点は束縛 1 箇所)。
 * TMeta のフィールドは synqux が実在を保証しない (注入するのは root のみ)
 * ため、middleware 等で常時付与しない限り optional で宣言すること:
 *   export const createLocalSlice = buildCreateLocalSlice<RootState, TMeta>()
 *   export type AppLocalAction<P = void> = LocalActionOf<typeof createLocalSlice, P>
 */
export function buildCreateLocalSlice<TRoot = unknown, TMeta extends object = object>(): CreateLocalSlice<TRoot, TMeta>
export type LocalActionOf<C, P = void> // 束縛済み CreateLocalSlice → LocalAction<P, TRoot, TMeta>

/**
 * synqux の**定義フェーズ** (ADR-0026)。**1 app 1 回だけ呼ぶ** — 定義は creator
 * registry を持ち、呼ぶたび独立した registry になるため、creator と配線 factory
 * は必ず同じ定義の戻りから取る。`defineSynqux({ syncedKey })` が key literal の
 * 値推論を、`.withTypes<T>()` (純粋な型 cast) が型束縛を担う 2 段チェーン。
 * **withTypes は 1 回だけ** — 束縛後の定義に withTypes は存在せず chain の
 * 再束縛は型で封じられる。base を変数に残した別 domain 型での再束縛も禁止
 * (同一 registry へ矛盾した型 view が付くため。ADR-0026 Decision 4)。
 *
 * - createSyncedSlice: RTK createSlice の synced 版 (`{ name, initialState,
 *   reducers, extraReducers? }` のサブセット互換)。**slice が定義する (= reducers
 *   ブロックの) case は全て synced action になる** — 合成 prepare が生成時 stamp を
 *   行い `${name}/${key}` を registry へ登録する。plain case reducer と
 *   { prepare, reducer } と `{ validate?, mutate, prepare? }` (ADR-0031) の 3 記法
 *   (RTK 2.x callback creators は非対応)。validate 記法は `result` を持つ state
 *   (SynquxSynced) の slice 専用で、生成 reducer は validate(state, payload, meta) が
 *   拒否を返せば `withErrorResult(state, action, rejection)` で拒否し (string は
 *   `{ log }` に展開)、null なら mutate を適用する。生成 creator は `validate` (SyncedValidate<TState, P>)
 *   を持ち、UI と bot が同じ関数で判定する。payload は prepare → validate 第 2 引数
 *   → mutate の action 注釈の順に推論する。
 *   extraReducers は RTK 本来の「他所で定義された action への追従」で保証の対象外
 *   (synced かどうかは追従先 creator の定義が決める。synced state を変える case を
 *   synced action にだけ書くのは synced reducer 全般の doc 契約)。
 *   name 'synqux' (と 'synqux/' 配下) は予約のため throw
 * - createSyncedAction: RTK createAction の主要 2 overload (payload / prepare)
 *   互換の synced 版 (slice 外・横断 action 用)。生成時に hash / dispatched を
 *   stamp し、戻り型に meta: SyncedActionMeta が乗り、type を registry へ登録する
 *   (定義 = 同期対象の宣言)。synced action の定義経路は createSyncedSlice と
 *   これのみ (standalone export はない)。
 *   ⚠️ 同一 action オブジェクトの再 dispatch は禁止 (機構は重複排除しない)
 *   `synqux/` 予約 prefix の type は定義時に throw で拒否する (内部 action の
 *   registry 汚染防止)。
 *   第 3 overload `createSyncedAction(type, { validate?, mutate, prepare? })`
 *   (ADR-0031) は creator に `validate` (SyncedValidate<T['synced'], P>) と
 *   `reducer` を生やす。配線は consumer が `builder.addCase(creator, creator.reducer)`
 *   と明示する (自動配線しない)
 * - createSyncedRequest: host が外部 I/O をして結果を synced action にする request
 *   (ADR-0032)。`{ key, request?, resolve, abort?, timeoutMs, perform }` から
 *   `${key}/requested` / `resolved` / `aborted` の 3 creator (validate / mutate 記法)
 *   と `reducer` (3 action の addCase) を作り、registry に登録する。
 *   synced state は `inflight: InflightState` を持つこと (持たなければ型エラー)。
 *   requested は同じ key の処理中を拒否し、resolved / aborted は台帳の id と
 *   一致しなければ拒否する。配線は `createSynqux({ requests })`
 * - isSyncedAction: registry 由来の判定述語。配線フェーズが内部で接続するため
 *   通常は触らない (primitive 方式で core へ直接渡す場合に使う)。登録は creator
 *   定義モジュールの import 副作用なので creator の lazy import は禁止 (配達
 *   action の判定漏れ)。
 *   narrow 先は T['synced'] の Result 束縛から推論した domain action union。
 *   実行時は type 文字列照合のみ (creator.match と同じ契約): meta の実在は
 *   metaSetter fallback の不変条件が保証し、union との整合は「登録 creator の
 *   action ⊆ union」という synced state 型宣言の既存義務に依存する
 * - syncedKey: synced subtree の mount key (config の echo)。primitive 方式で
 *   createSynquxRootReducer へ直接渡す場合に使う
 * - isSucceededResult / isMySucceededResult: 「直前に適用された synced action が
 *   成功したか」の state 述語 (TASK-260825。旧 isSucceededAction /
 *   isMySucceededAction matcher の置換)。
 *   isSucceededResult(synced) は synced domain のデータのみで判定するため
 *   synced reducer (extraReducers matcher) でも locals でも呼べる (決定的)。
 *   isMySucceededResult(root) は selfId / mode という端末ローカル情報が必要な
 *   ため root を受ける — root を持たない synced reducer では物理的に呼べず、
 *   locals / listener 専用が signature で保証される (決定性境界)。
 *   result と action の対応付けが保証されるのは同一 rootReducer chain 内のみ
 *   (pre-stamp + 直列実行 + result-action 契約の 3 点)。synced action の
 *   addCase / isSyncedAction matcher の中で呼ぶこと (手書き hash 照合は不要)。
 *   isMySucceededResult の提供経路はこの定義の戻りのみ (syncedKey 束縛が必要)
 * - **createSynqux (配線フェーズ)**: transport と素材 (synced reducer / locals) を
 *   受けて instance を返す。rootReducer / selectSynced / isSyncedAction の接続は
 *   内部化され、root 型は SynquxRootState<TKey, TSynced, TLocals> として導出される
 *   — consumer の RootState は `ReturnType<typeof synqux.rootReducer>` で得る
 *   (手書き root と SynquxState import は不要)。group を跨ぐときは instance を
 *   作り直す契約 (core と同じ) のため factory。戻りの instance は core の Synqux
 *   に加えて素材単位の `replaceReducers({ synced, locals })` を持つ (core の
 *   replaceRootReducer を配線と同じ手順で包んだもの。dev の HMR で reducer module
 *   が再評価されたとき、instance と store を生かしたまま判定器を差し替える口。
 *   素材の型は配線 config と同じで、root の形は配線時のまま。TASK-260904)
 * - generateResult / withResult / withErrorResult / withTransaction の束縛済み版
 *
 * creators の meta.root は型付けない (any) — root は配線フェーズまで未知で、
 * 型は読み手の LocalAction<P, 導出RootState> 注釈が与える (addCase の注釈 idiom
 * を壊さないため)。部分 root (`{ synqux } & Record<TKey, TSynced>`) を使うのは
 * isMySucceededResult の root 引数のみ (実引数の完全 root は構造的部分型で
 * 代入可能。ADR-0026 Decision 5)
 */
export const defineSynqux: <TKey extends string>(config: {
  /**
   * root 内の synced state の mount key。key の命名は consumer の領域のため
   * 定義に一度だけ教える (供給点はここだけ)。root state は配線フェーズが
   * この key + locals から導出する
   */
  syncedKey: TKey
}) => SynquxDefinition<SynquxTypes, TKey> // .withTypes<T>() で domain 型を束縛

export type SynquxTypes = {
  synced: SynquxSynced<any, any>
  message?: ResultMessage
}

// synqux/testing 追加分
/** 予約 slice (state.synqux) を初期値で埋めた root state fixture を組む */
export function createTestRootState<TRoot extends { synqux: SynquxState }>(
  locals: Omit<TRoot, 'synqux'>,
  synqux?: Partial<SynquxState>, // shallow merge (1 段のみ)
): TRoot

// ============================================================
// createSynqux (セットアップ層、Decision 3)
// ============================================================

export type CreateSynquxConfig<
  TRoot extends { synqux: SynquxState },
  TSynced extends SynquxSynced<TAction>,
  TAction extends Action,
> = {
  transport: SynquxTransport
  /** 何を request 化するか。consumer の synced domain action の判定述語 */
  isSyncedAction: (action: Action) => action is TAction
  /** host が試し実行する判定器。通常 createSynquxRootReducer の返り値を渡す */
  rootReducer: Reducer<TRoot>
  /** 試し実行結果から result を読む位置。通常 createSynquxRootReducer の返り値を渡す */
  selectSynced: (root: TRoot) => TSynced
  /** subscribe 時の既定 mode。既定 'synced' */
  mode?: 'synced' | 'standalone'
  /** seq gap が継続したと判定するヒステリシス ms。既定 30,000。correctness には使わない */
  stallAfterMs?: number
  /**
   * host の respond の ack 待ち時間 (ackMs) を「遅い」と判定するしきい値 ms。既定 1,000。
   * 超えている間、host は presence の slow を true にする。inspections も超えた裁定だけを残す
   */
  slowThresholdMs?: number
  /** readonly 端末などで request 送信自体を抑止する hook (移植元 scenes.readonly 相当)。既定 () => true */
  canRequest?: (root: TRoot) => boolean
  /**
   * host だけが評価する自動 dispatch rule 表 (ADR-0015)。非ユーザー起点 dispatch
   * (状態 watcher / タイマー / retry) の統一 API。標準 middleware 経路で request 化
   * されるため canRequest に従う。standalone session でも local に適用する
   */
  automations?: SynquxAutomation<TSynced, TAction>[]
  /**
   * action type から validate 記法の `validate` を引く (ADR-0031)。定義の配線
   * フェーズが registry から渡す。automations engine は発行前に
   * validate(synced, payload, { hash, dispatched: now, requestedBy: selfId }) を
   * 評価し、理由が返れば request を発行しない (lastIssuedAt も更新しない)。
   * 裁定は従来どおり reducer の試し実行のみ。primitive 方式では省略 (pre-check なし)
   */
  validatorOf?: (type: string) => SyncedValidate<TSynced, unknown> | undefined
  /**
   * 適用済み action に反応する live 配信専用 rule 表 (ADR-0017 / ADR-0020)。
   * scope 省略時は synced action のみ、'all' は local action も評価する (synqux
   * 内部 action は除外)。host-only / everyone の発火主体、restore replay の除外、
   * effect 失敗の隔離を engine が担う。effect は冪等にし、dispatch しないこと
   */
  listeners?: SynquxListener<TSynced, TAction>[]
  /**
   * host の外部 I/O を伴う request (ADR-0032)。engine が request ごとに timeout の
   * automation (`now >= requestedAt + timeoutMs` で aborted) と perform の host-only
   * listener (requested の適用で perform し、resolved / aborted を開始時の session へ
   * dispatch) を作り、consumer の automations の後ろ・listeners の前に並べる。
   * rule id は `synqux/request/${key}/timeout` と `synqux/request/${key}/perform`
   */
  requests?: SyncedRequest<TSynced>[]
  /**
   * host 生存監視 (ADR-0016)。host は heartbeatIntervalMs (既定 30,000) ごとに
   * presence の lastSeenAt をサーバ時刻で更新し、他端末は staleThresholdMs
   * (既定 180,000) を超えて沈黙した host を guest へ降格して migration を促す。
   * false で無効化。既定値は TASK-260812 の実測に基づき、staleThresholdMs は
   * heartbeatIntervalMs の 2 倍未満を生成時に拒否する (誤降格防止)
   */
  hostLiveness?: SynquxHostLiveness | false
  /**
   * standalone session の synced state 永続化先。
   * browser では省略時に localStorageSnapshotStore() を使い、false で無効化する。
   * SnapshotStore 注入で差し替え可能
   */
  localSnapshots?: SnapshotStore | false
  /** 購読 phase の実遷移通知。同値遷移では呼ばない */
  onPhaseChanged?: (phase: SynquxPhase) => void
  /** subscribe の rollback 後に失敗を通知。callback の throw は握りつぶす */
  onSubscribeFailed?: (error: unknown) => void
  /** unrecoverable へ遷移した瞬間の通知。unsubscribe まで一度だけ */
  onUnrecoverable?: () => void
}

/** host 生存監視の設定 (ADR-0016)。既定 30,000 / 180,000 */
export type SynquxHostLiveness = {
  /** host が lastSeenAt を touch する間隔 ms */
  heartbeatIntervalMs?: number
  /** これを超えて heartbeat の無い host を降格する ms */
  staleThresholdMs?: number
}

/**
 * 自動 dispatch rule (ADR-0015)。host である端末だけが評価・発行する。
 * engine は exactly-once を保証しない (dual-host 窓で二重発行があり得る) ため、
 * action は ADR-0007 の idempotent / rejects-repeat 契約を満たすこと。
 * action が validate 記法の creator 由来なら、engine は発行前に validate を見て
 * 拒否される request を流さない (ADR-0031)。validate で止めた事実は rule ごとに
 * 「発行できる → 止まる」の遷移時 1 回だけ console.warn する (止まり続ける間は出さない)
 */
export type SynquxAutomation<TSynced, TAction extends Action> = {
  /** rule の識別子。重複は createSynqux が throw。retryMs は正の有限数のみ許容 */
  id: string
  /**
   * 「今この action が必要か」。synced とサーバ時刻 (standalone は端末時計) のみ
   * 読める — locals 遮断は host のローカル state が群の判定へ混入する事故の型レベル排除。
   * 契約: action が適用されたら false に戻ること (自己終了)。true の間 retryMs おきに再発行
   */
  when: (synced: TSynced, ctx: { now: number }) => boolean
  action: (synced: TSynced) => TAction
  /** 再発行間隔 ms。既定 1000 */
  retryMs?: number
}

/**
 * 適用済み action に反応する live 配信専用 listener (ADR-0017 / ADR-0020 / ADR-0021)。
 * scope 'all' は local action でも発火するが synqux 内部 action では発火しない。
 * restore replay (既裁定のまま added で届いた envelope の適用) では発火しない —
 * replay 印 (ADR-0021 Decision 2) が正で、phase (live) gate は防衛線。
 * scope によらず replay / live / host gate を適用し、throw / rejection は握りつぶす。
 * exactly-once は保証しないため effect は冪等にし、effect から dispatch しないこと
 */
type SynquxListenerBase = {
  /** rule の識別子。重複は createSynqux が throw */
  id: string
  /** host 端末だけで発火するか、適用した全端末で発火するか */
  mode: 'host-only' | 'everyone'
  /**
   * effect の実行タイミング (ADR-0021)。既定 'applied' は適用直後。'persisted' は
   * 「この適用の裁定印 (ballot, seq) 以上の snapshot 耐久化」を観測してから実行する。
   * alert / location.reload 等スレッドを止める effect は 'persisted' が必須
   * (詳細な契約と保証の範囲は SynquxListener の JSDoc / SPEC-0001 を参照)
   */
  fire?: 'applied' | 'persisted'
}

/** effect が読める適用後 context。dispatch と locals は渡さない */
export type SynquxListenerContext<TSynced> = {
  /** 適用後の synced state */
  synced: TSynced
  /** 自端末の presence peer (role ゲート用)。echo 未着・未接続は null。role 省略は既定 'player' として扱う */
  self: Peer | null
}

export type SynquxListener<TSynced, TAction extends Action> =
  SynquxListenerBase &
    (
      | {
          scope?: 'synced'
          match: (action: TAction) => boolean
          effect: (action: TAction, ctx: SynquxListenerContext<TSynced>) => void | Promise<void>
        }
      | {
          scope: 'all'
          match: (action: Action) => boolean
          effect: (action: Action, ctx: SynquxListenerContext<TSynced>) => void | Promise<void>
        }
    )

export type SynquxSubscribeOptions<TRoot, TSynced = never> = {
  store: { dispatch: Dispatch; getState: () => TRoot }
  groupId: string
  role?: Peer['role']
  label?: Peer['label']
  /** session の mode。instance の既定値を上書き */
  mode?: 'synced' | 'standalone'
  /** この standalone session に限り永続化を無効化 */
  localSnapshots?: false
  /**
   * standalone session の初期 synced state (tutorial 等の使い捨て session 用)。
   * restore 経路で synced subtree を全量差し替える (result は除去)。
   * standalone 限定 — synced session の正史は transport snapshot のため
   * mode 'synced' との併用は subscribe を reject する。指定時は localSnapshots を
   * load しない (明示 > 永続 =「seed 起点の新規セーブ開始」の意味論)。
   * seed は session-scoped: unsubscribe (teardown) で synced subtree は reducer の
   * 初期 state へ戻る (残すと snapshot 欠損の synced 復帰で seed が正史へ暗黙
   * マージされるため。ordering も session 開始時に新規化される)
   */
  seedSynced?: TSynced
  /** 初期化の中断。低レベル API では省略時に無期限待機 */
  signal?: AbortSignal
}

export type Synqux<TRoot, TAction = Action, TSynced = never> = {
  /**
   * store 構築時に prepend する middleware 群 (順序保証のため配列で提供)
   * [meta setter (hash/dispatched), actionRequest, requestListener, responseListener]
   */
  middlewares: Middleware[]

  /**
   * 予約 key `state.synqux` に mount する内部 slice (primitive 方式用)
   * createSynquxRootReducer 利用時は自動で組み込まれるので触らない
   */
  reducer: Reducer<SynquxState>

  /**
   * store 構築用の rootReducer。config の echo ではなく「現在の判定器へ委譲する
   * 安定関数」で、参照は instance 生涯で不変 (replaceRootReducer 後も委譲先だけ変わる)。
   * これを configureStore に配線していれば、裁定側 (host 試し実行) と適用側 (store)
   * が構造的に同じ reducer を使う
   */
  rootReducer: Reducer<TRoot>

  /**
   * 判定器を instance を生かしたまま差し替える (TASK-260904)。以後の host 試し実行 /
   * standalone の seed teardown / rootReducer echo が next を使う。用途は dev の HMR
   * (reducer module の再評価) で、session・順序状態・middlewares・automations・
   * listeners は据え置き。root の形 (syncedKey / locals の key) を変える差し替えは
   * 対象外 (instance を作り直す)。store 側の replaceReducer は新 slice 初期化目的で任意。
   * host として試し実行済み・未適用の裁定が残る間は反映を保留し、捌けた時点で反映する
   * (host 自身の試し実行の結果 = snapshot / determinism の期待値と、host 自身の実適用を
   * 同世代に保つ)。保証は host ローカルに限る — 各端末は配達された response をその時点の
   * 自分の reducer で適用するため、差し替え窓を跨ぐ request は端末間で世代がずれ得る
   * (端末ごとに反映される hot-swap の本質的な skew。determinism check は host 自身の
   * 試し実行と適用の比較なのでこの skew は検出できない — 挙動を変える編集を跨いだ
   * 疑いがあれば reload で正史へ復帰する dev 前提)。最後に渡した next だけが反映される
   */
  replaceRootReducer(next: Reducer<TRoot>): void

  /**
   * automations / listeners / requests を instance を生かしたまま差し替える (dev の HMR 用、TASK-260905)。
   * 省略した側は据え置き。validation は createSynqux と同じで、失敗は throw し何も差し替えない。
   * automations は session が live なら engine を再起動する (rule id ごとの発行時刻は引き継ぎ、
   * retryMs 内の再発行を避ける。再起動直後に when を満たす rule が発行され得るのは
   * rejects-repeat 契約 ADR-0007 の範囲内)。listeners は次の適用から新 rule 群で発火する
   * (fire: 'persisted' で待機中の効果は捕捉済みの旧 closure が 1 回走る)。
   * requests は両方の rule 群を作り直す (ADR-0032)。
   * middlewares / transport は据え置き (consumer 側で full reload に落とす)
   */
  replaceRules(next: {
    automations?: SynquxAutomation<TSynced, TAction>[]
    listeners?: SynquxListener<TSynced, TAction>[]
    requests?: SyncedRequest<TSynced>[]
  }): void

  /**
   * presence 登録 → snapshot restore → requests 購読を開始する
   * standalone 時は transport に触れず localSnapshots から restore する
   * 返り値で購読破棄 + presence 解除。初期化中・購読中・teardown 中の再 subscribe は throw
   * (teardown 中は unsubscribe の完了を await してから再試行する)
   */
  subscribe: (options: SynquxSubscribeOptions<TRoot, TSynced>) => Promise<() => Promise<void>>

  /**
   * 現在の session を破棄する。未 subscribe は no-op、初期化中は throw
   * (中断は subscribe options の signal を使う)。返り値 closure と teardown を single-flight 共有 (ADR-0019)
  */
  unsubscribe(): Promise<void>

  /** 自端末の role を presence 上で in-place 更新する。未 subscribe は throw、standalone は no-op */
  setRole(role: PeerRole): Promise<void>

  /**
   * dispatch し、自端末でその action (hash) の裁定結果の処理が完了した時点で
   * Result を resolve する (ADR-0015、BACKLOG P1 の格上げ)。success / error (拒否) とも
   * resolve で返し、reject は signal abort / unsubscribe のみ。契約は「自端末適用まで」—
   * 全端末への適用完了は分散システム上保証できない。timeout は提供せず consumer が
   * AbortSignal.timeout() 等で選ぶ (ADR-0012 と同じ政策)。未 subscribe は throw、
   * 非 synced action / canRequest false (request 化されず解決不能) は即 reject。
   * standalone 中は local 即時適用の result で即 resolve
   */
  dispatchAndWait(action: TAction, options?: { signal?: AbortSignal }): Promise<Result<TAction>>

  /**
   * 裁定なし高頻度同期チャネル (LWW KV、ADR-0028)。カーソル座標・ドラッグ中座標
   * など「per-key の最新値だけが意味を持つ非永続データ」用で、Redux store を
   * 通さない (React binding は consumer 責務)。同名は同一 handle (options 相違は
   * throw)。handle は session を跨いで生存し、publish は session 未開始の間 drop、
   * subscribe の登録は session 開始で自動 attach。publish は per-key throttle
   * (leading + trailing、既定 70ms)。channels 未対応 transport は synced session
   * で fail-fast。ゲームの正誤判定に使う値は synced へ明示 commit する (consumer 規約)
   */
  channel<TValue>(name: string, options?: SynquxChannelOptions): SynquxChannel<TValue>

}

export type SynquxChannelOptions = {
  cleanup?: 'disconnect' | 'none'  // 'disconnect' = publish 元の切断で自動削除 (既定 'none')
  throttleMs?: number              // per-key throttle (既定 70)。0 で無効化
}

export type SynquxChannel<TValue> = {
  publish(key: string, value: TValue): void        // fire-and-forget。window 中は最新値へ coalesce
  remove(key: string): Promise<void>               // 全端末へ onRemoved を配送
  subscribe(handlers: SynquxChannelHandlers<TValue>): Unsubscribe  // 購読時に既知 entry を一括配送
}

export type SynquxChannelHandlers<TValue> = {
  onChanged(key: string, value: TValue): void  // upsert 通知 (LWW のため added/changed は非区別)
  onRemoved(key: string): void
}

export function createSynqux<TRoot, TSynced, TAction>(
  config: CreateSynquxConfig<TRoot, TSynced, TAction>,
): Synqux<TRoot, TAction, TSynced>

// ============================================================
// keepAcrossHmr (HMR 一式の片割れ、TASK-260904)
// ============================================================

/**
 * bundler の hot context の data に singleton (instance / store) を保持し、module
 * 再評価を跨いで同じものを返す。hot が undefined (本番 / HMR 無効) なら毎回 create。
 * replaceReducers と対で使う (保持しなければ差し替え先がなく、差し替えなければ
 * 保持した instance が旧 reducer のまま)。差し替えられるのは reducer のみで、
 * reducer は replaceReducers、automations / listeners は replaceRules で差し替え、
 * middlewares / transport の module 変更は consumer 側 (bundler の server hook 等) で
 * full reload に落とす (hot.invalidate() は importer へ伝播し直すだけで、self-accept の
 * 配線 module で止まり full reload にならない)。
 * synqux 固有の知識を持たない汎用 util だが、consumer の HMR 定型を README で説明する
 * 代わりに一式として配る (責務超過は承知の上、private 寄りライブラリとして許容)。
 * bundler 固有型は import せず `{ data }` の構造型で受ける (Vite の ViteHotContext は
 * data: any のためそのまま渡る)。前提は Vite の import.meta.hot のみ — webpack の
 * module.hot は data が初回 undefined で引き継ぎも dispose 経由のため対象外
 */
export type HotContextLike = { data: Record<string, unknown> } | undefined
export function keepAcrossHmr<T>(hot: HotContextLike, key: string, create: () => T): T

// ============================================================
// createSynquxRootReducer (Decision 8)
// ============================================================

/**
 * 実行順: synqux 内部 slice → synced (meta.root なし) → locals (宣言順、meta.root 付き)
 * locals は「適用後の synced state」と「自分より前の locals」を meta.root で読める
 * (移植元 store.ts の直列 rootReducer と同一セマンティクス)
 *
 * 返り値を createSynqux config へ spread するだけで配線が終わる:
 *   createSynqux({ transport, ...createSynquxRootReducer({ isSyncedAction, ... }) })
 *
 * consumer 側の注意: RTK serializableCheck に ignoredActionPaths: ['meta.root'] が必要
 */
export function createSynquxRootReducer<
  TSyncedKey extends string,
  TAction extends Action,
  TSynced extends SynquxSynced,
  TLocals extends Record<string, unknown>,
>(config: {
  /** synced reducer の前段で default success を stamp する対象 action */
  isSyncedAction: (action: Action) => action is TAction
  /**
   * synced subtree の mount key。定義 (defineSynqux) の syncedKey を
   * そのまま渡す (primitive 方式)。'synqux' は予約 (内部 slice mount) のため throw
   */
  syncedKey: TSyncedKey
  /**
   * 仕様: 同期対象 reducer は構造上ちょうど 1 つ。複数ドメインを同期したい
   * consumer は 1 つの合成 reducer / slice に畳み、result を top-level へ写す
   * (実例: demo/slice.ts)。判断メモ 4 を参照
   */
  synced: Reducer<TSynced>
  /** 宣言順に直列実行される端末ローカル slice 群 */
  locals: { [K in keyof TLocals]: Reducer<TLocals[K]> }
}): {
  rootReducer: Reducer<{ synqux: SynquxState } & Record<TSyncedKey, TSynced> & TLocals>
  selectSynced: (root: Record<TSyncedKey, TSynced>) => TSynced
  /** config に渡した型ガードと同一参照。createSynqux への spread 用 */
  isSyncedAction: (action: Action) => action is TAction
}

/** primitive 方式 (helper が合わない consumer の脱出口) 用に内部 slice reducer も単体 export */
export const synquxReducer: Reducer<SynquxState>

// ============================================================
// primitive 方式の正式契約 (2026-07-20 正式化、TASK-260720-primitive-contract)
// ============================================================

/**
 * snapshot restore の合図として core が dispatch する action。
 *
 * primitive 方式 (手書き rootReducer) の契約:
 * 1. `synquxReducer` を予約 key `state.synqux` に mount する (位置は固定)
 * 2. rootReducer で本 action を match し、synced subtree を `payload.synced` で
 *    全量差し替える (createSynquxRootReducer 利用時は自動で処理される)
 * 3. synced domain action では synced reducer の前段で `withDefaultResult` を
 *    必ず呼び、今回の action 自身の default success を stamp する (ADR-0013)
 * 4. 【危険・禁止】consumer が自分で dispatch しないこと — request 経路を通らない
 *    state 差し替えは自端末にしか起きず、他端末と静かに desync する。
 *    dispatch する主体は core (subscribe 時の restore / 回復時の再 restore) のみ。
 *    consumer が触れてよいのは match (+ 自前 rootReducer のテストでの再現) まで
 */
export const synquxRestored: PayloadActionCreator<{ synced: unknown }>

/**
 * 受信済み・適用未完了 request の内部表現 (`SynquxState.requests.entities` の値)。
 * `SynquxState` を公開する以上、構成型として公開が必要になるもの。
 * consumer が読み書きする想定はない (request 語彙はゲーム開発者層に出さない)
 */
export type PendingRequest

// ============================================================
// reducer ヘルパー (ゲーム開発者層、Decision 7)
// ============================================================

// 命名: generate* は Result object を作り、with* は state を返す (state が
// 第 1 引数に来るため名前に state prefix は持たない。TASK-260825 で rename)。
//
// 【result-action 契約 (ADR-0013 Amendment)】withResult / withErrorResult /
// generateResult に渡す action は**適用中の action そのもの**であること。
// 封筒 (result.action) の hash / requestedBy の同一性は result 述語や
// dispatchAndWait の照合が依存する。別 action を積むのは consumer のバグで
// あり、synqux は機構で防御しない (ADR-0024 の再 dispatch 契約と同じ姿勢)

/** synced reducer の実行前に action 自身の default success result を immutable に載せる */
export function withDefaultResult<TSynced, TAction, TMessage extends ResultMessage = ResultMessage>(
  state: TSynced,
  action: TAction,
): TSynced

/**
 * validation 失敗時に draft へ error result を積んで返す。immer 前提 (Decision 9)
 * message 省略時は action.type を log とした「log 専用の拒否」になる (ADR-0008)
 */
export function withErrorResult<TSynced, TAction, TMessage extends ResultMessage = ResultMessage>(
  state: TSynced,
  action: TAction,
  option?: { message?: TMessage; log?: string },
): TSynced

export function withResult<TSynced, TAction, TMessage extends ResultMessage = ResultMessage>(state: TSynced, result: ...): TSynced

/** callback 内の変更を一括適用し、error 時は domain 変更を巻き戻して error result だけを残す */
export function withTransaction<TSynced, TAction, TMessage extends ResultMessage = ResultMessage>(
  state: TSynced,
  mutate: (draft: TSynced) => void,
): TSynced

export function generateResult<TAction, TMessage extends ResultMessage = ResultMessage>(props: ...): Result<TAction, TMessage>

// ============================================================
// result 述語 (ゲーム開発者層、Decision 8 / ADR-0013 / TASK-260825)
// ============================================================

/**
 * 「直前に適用された synced action が成功したか」の state 述語。
 * result null (初期状態・restore 直後) は false。synced domain のデータのみで
 * 判定するため synced reducer (extraReducers matcher) でも locals でも呼べる。
 * result と action の対応付けが保証されるのは同一 rootReducer chain 内のみ
 * (pre-stamp + 直列実行 + result-action 契約) — synced action の addCase /
 * isSyncedAction matcher の中で呼ぶこと (手書き hash 照合は不要)。
 * synced matcher 内では chain 途中の暫定値のため、follow-up は先頭ガード
 * `if (!isSucceededResult(state)) return` で「失敗時 domain 不変」を守る。
 * isMySucceededResult (上記 + 依頼元が自端末か。standalone は成功時 true) は
 * 端末ローカル情報 (selfId / mode) が必要なため defineSynqux の戻りからのみ
 * 提供され、root を受ける — synced reducer では物理的に呼べない (決定性境界)
 */
export function isSucceededResult(synced: Pick<SynquxSynced, 'result'>): boolean

/** prefix を consumer に露出せず、listener / middleware から内部 action を除外する */
export function isSynquxAction(action: Action): boolean

// host 裁定後に request 経路から配達された action の判定。
// response 系 meta は診断専用で、synced reducer のゲーム判定には使わない
// synced domain の判定は consumer の isSyncedAction と組み合わせる
export function isDeliveredSyncedAction(
  action: Action,
): action is Action & {
  meta: SynquxActionMeta & Required<
    Pick<
      SynquxActionMeta,
      | 'requestedBy'
      | 'dispatched'
      | 'responsedBy'
      | 'responsed'
      | 'ballot'
      | 'seq'
    >
  >
}

/** Result.targets の [] = 全員、それ以外 = peer id 宛て、という意味論を一元化する */
export function isResultForPeer(
  result: Pick<Result, 'targets'> | null | undefined,
  peerId: Peer['id'] | null,
): boolean

// ============================================================
// 読み取り selector (ゲーム開発者層、Decision 7)
// state.synqux が予約 key のため instance 不要の静的関数として提供できる
// ============================================================

export function selectIsHost(root: { synqux: SynquxState }): boolean  // standalone 時は常に true
export function selectIsHostSlow(root: { synqux: SynquxState }): boolean  // host の respond が遅れているか。standalone 時は常に false
export function selectPeers(root: { synqux: SynquxState }): Peer[]
export function selectSelfId(root: { synqux: SynquxState }): Peer['id'] | null
export function selectSelf(root: { synqux: SynquxState }): Peer | null
export function selectSelfRole(root: { synqux: SynquxState }): PeerRole | null  // role 省略は player
export function selectSyncPhase(root: { synqux: SynquxState }): SynquxPhase  // replay と live の区別
export function selectIsLive(root: { synqux: SynquxState }): boolean
export function selectSyncHealth(root: { synqux: SynquxState }): SynquxHealth
export function selectIsSyncStalled(root: { synqux: SynquxState }): boolean
export function selectIsSyncUnrecoverable(root: { synqux: SynquxState }): boolean

// NOTE: selectLatestResult は提供しない (レビューで廃止決定)
// result は consumer 自身の synced state の所有物であり SynquxSynced 契約で型も見えるため
// `(s) => s.game.result` と直接読めばよい。「情報は隠さない」方針とも整合する。
// react の useLatestResult / useMyLatestResult も ADR-0022 で廃止し、直読み原則へ一本化した —
// 「自分宛てか」は isResultForPeer + selectSelfId の typed selector で表現する:
//   const selectMyLatestResult = (state: RootState) =>
//     isResultForPeer(state.game.result, selectSelfId(state)) ? state.game.result : null
```

### `state.synqux` 内部 state (書き込み禁止・語彙は非公開)

```ts
/** 型自体は export するが、中身への直接アクセスは selector 経由のみサポート */
export type SynquxState = {
  /** subscribe の初期 restore 中か、ライブ配信へ移ったか。自動回復中は live のまま */
  phase: 'idle' | 'subscribing' | 'live'
  mode: 'synced' | 'standalone'
  health: SynquxHealth
  connections: {
    selfId: Peer['id'] | null
    entities: Record<Peer['id'], Peer>
  }
  requests: {
    /** 未適用 request の置き場。適用完了 (hash 一致の synced action 通過) で破棄 */
    entities: Record<string, RequestEnvelope>
  }
}
```

- session の実効 mode は `synqux.mode` に保持し、subscribe 中は固定する。`connections.isNotFoundGame` / `connections.agent` は consumer 固有のため core から除外 (agent 相当は subscribe の `role: 'dedicated'` + `label` オプションへ)
- prev チェーン / revisions / 処理中ガードは redux state にすら置かず、インスタンス内部の順序判定モジュール (Decision 10) に持つ。ゲーム開発者から語彙ごと見えない

### `synqux/react` (ゲーム開発者層)

```ts
// Provider・読み取り hooks はなし (ADR-0022 / ADR-0023 で廃止)。読み取りは core
// selectors を consumer の typed useAppSelector へ渡す (`useAppSelector(selectIsHost)`)。
// result は typed selector で直読みする (上記 NOTE)
/** react consumer の購読開始の canonical な入口。groupId 未確定時は開始しない */
export function useSynquxSubscription<
  TRoot extends { synqux: SynquxState },
  TSynced = never,
>(
  synqux: Pick<Synqux<TRoot, never, TSynced>, 'subscribe'>,
  options: Omit<SynquxSubscribeOptions<TRoot, TSynced>, 'store' | 'groupId'> & {
    groupId?: string
  },
): SynquxPhase
```

`store` は `useStore()` から取得する。`state.synqux.phase !== 'idle'` を排他に使うため、
StrictMode や同一 store の多重 mount でも subscribe は二重発火しない。signal 省略時は
30 秒 timeout を補う。失敗遷移は `createSynqux` の `onSubscribeFailed` で設定する。

- peerDependencies: `react` / `react-redux` (optional peer、`synqux/react` を使うときのみ)

### `synqux/testing` (Decision 4)

```ts
/**
 * 決定的 in-memory 同期バックエンド。1 つの hub を複数の仮想端末 (transport) が共有する
 * fault injection は明示操作で行う (時間依存にしない)
 */
export function createMemoryHub(): {
  /** 仮想端末 1 台ぶんの transport を生成する。simulation では端末数ぶん作る */
  createTransport(): SynquxTransport

  /** 障害注入: 配送制御を test 側が握る。to 省略時は全端末が対象 */
  faults: {
    duplicate(target: { requestId; to?; event?: 'added' | 'changed' }): void  // 次の該当配送を 2 回にする (①′の再現に使う)
    delay(target: { requestId; to?; event? }): { release(): void }           // 配送保留 → 任意時点で解放 (順序入れ替え・遅延)
    drop(target: { requestId; to?; event? }): void                           // 次の該当配送を破棄
    holdAck(requestId): { release(): void }  // respondRequest の ack 解決だけ保留 (local echo は先に届く。①の再現に使う)
    disconnect(peerId): void                 // 端末側の disconnect() を経ない切断 (presence cleanup → onRemoved 発火)
  }

  /** テストの assert 用の覗き窓 (requests / snapshots / peers の生データ) */
  inspect: { ... }
}

/** result を除く domain state について、action の二重適用が冪等か検証する */
export function verifyActionIdempotency<TSynced, TAction>(config: {
  reducer: Reducer<TSynced>
  state: TSynced   // 前提 state (arrange 済みのもの)
  action: TAction
}): { idempotent: boolean; single: TSynced; double: TSynced }

/**
 * CI 組込み用の repeat contract 検査。mode 省略時は 'idempotent'
 * idempotent: set 型 / rejects-repeat: execute-once 型 / repeatable: 明示的な検査除外
 */
export function assertActionIdempotency<TSynced, TAction>(config: {
  reducer: Reducer<TSynced>
  state: TSynced
  action: TAction
  mode?: 'idempotent' | 'rejects-repeat' | 'repeatable'
}): void
```

`idempotent` は top-level の `result` を `null` に正規化した domain state の一致を指す。`rejects-repeat` は初回が error でないこと、2 回目で domain state が変わらないこと、2 回目が error になることを検査する。`repeatable` は無限実行型をレビュー済みとして table に残す no-op である。**2 回目の適用は hash / dispatched を再生成した「同じ意図の別 request」として行う** (ADR-0007 Amendment。同一 request の二重適用は同期機構が防ぐため検査対象ではない)。1 回目は未付与の meta を補完し、焼き込み済みの hash / dispatched は尊重する。

NOTE: 専用の `createSimulation` ハーネスは**公開しない** (実装時決定)。複数端末 simulation は「`createMemoryHub()` + consumer 自身の store 構築 + fake timers」の組合せで成立し、専用ラッパーは consumer の store 設定を再発明させるだけだった。書き方の実例は本 repo の `src/core/create-synqux.test.ts` / `src/core/host-migration.test.ts` を参照。

## A2: Transport interface

```ts
/**
 * 同期インフラの抽象 (Decision 2 / 11)
 *
 * 【契約 — adapter 実装者向け】
 * 1. pushRequest の id 採番は「group 内で一意かつ不変」であること。順序性は要求しない —
 *    適用順は host 採番の seq だけが担う (ADR-0002)。firebase push id のような
 *    挿入順辞書順単調 id は要件を満たす一例 (after オプション対応の前提)
 * 2. respondRequest は永続化 ack で resolve すること (楽観 resolve 禁止)。書き込みは
 *    expected との CAS (契約 18、ADR-0029)。詳細列挙は src/core/types.ts
 * 3. 配送は at-least-once。重複・遅延・順序入れ替えは core 側が吸収するので
 *    adapter で頑張って直列化しなくてよい (素朴に流す)
 * 4. 【retention 契約】pruneRequests は「数値 seq < beforeSeq」のみ requests から
 *    取り除く (物理削除または logs への退避)。seq なし (未裁定) は取り除かない。snapshot 地点との整合は core が
 *    prune 線を適用窓の外に揃えることで保証する (ADR-0005)
 * 5. connect した peer の切断時、onRemoved が全端末で発火すること (onDisconnect 相当の
 *    presence cleanup を adapter が保証する)。切断から復帰した adapter は presence を
 *    自動復元し、connected は初回値を維持して host 序列を変えないこと (ADR-0006)
 */
/**
 * 不透明文字列の snapshot KV (Decision 11)。封筒構築・直列化は core の責務
 * transport の snapshot API と standalone の localSnapshots が同一契約を共有する
 */
export type SnapshotStore = {
  saveSnapshot(key: string, payload: string): Promise<void> | void
  loadSnapshot(key: string): Promise<string | null> | string | null
}

/** localStorage 実装の SnapshotStore (standalone 用の既定実装。ブラウザ環境のみ) */
export function localStorageSnapshotStore(): SnapshotStore

export type SynquxTransport = SnapshotStore & {
  /** presence 登録。selfId は transport が採番する。signal の abort は presence を残さず reject (契約 8, ADR-0012) */
  connect(options: { groupId: string; role?: Peer['role']; label?: Peer['label']; signal?: AbortSignal }): Promise<{ selfId: string }>
  disconnect(): Promise<void>
  /**
   * id / connected を維持して presence を更新し、全 peer 購読へ onChanged を配送する (契約 9, ADR-0014)。
   * patch に無い属性は変えない
   */
  updateSelf(patch: { role?: PeerRole; slow?: boolean }): Promise<void>
  /** 自 peer の lastSeenAt をサーバ時刻で touch する (契約 10, ADR-0016) */
  heartbeat(): Promise<void>
  /** 対象 peer の role を 'guest' へ書き換える。対象不在は no-op (契約 11, ADR-0016) */
  demotePeer(id: Peer['id']): Promise<void>

  /** サーバ基準時刻 (firebase: .info/serverTimeOffset 補正)。meta.dispatched / requested 用 */
  serverNow(): Promise<number>

  subscribePeers(handlers: {
    // 配送する値は Peer 形状 (string の id と number の connected を持つ) に限る。adapter 自身の
    // update 系書き込みが削除済みレコードへ再生成し得る部分 object 等の契約外形状は drop する
    // (契約 17。全契約の正は src/core/types.ts の SynquxTransport doc)
    onAdded(peer: Peer): void
    onChanged(peer: Peer): void
    onRemoved(peer: Peer): void
    onError?(error: unknown): void  // 購読の回復不能な打ち切りの通知 (契約 8, ADR-0012)。渡されたら発火は adapter の義務
  }): Unsubscribe

  pushRequest(envelope: Omit<RequestEnvelope, 'id'>): Promise<{ id: string }>

  /**
   * host の裁定を request へ焼き込む。(ballot, seq) が適用順の正になる (ADR-0002)。
   * expected (caller が観測している response の (ballot, seq)。未裁定なら null) と
   * 保存済み response を原子的に比較し、一致するときだけ書く CAS (契約 18、ADR-0029)。
   * 不一致なら書かずに現在の封筒を返す。判定は core の acceptsResponse を使う
   */
  respondRequest(
    id: string,
    patch: { ballot: number; seq: number; responsedBy: Peer['id']; responsed: number; result: string | null },
    expected: { ballot: number; seq: number } | null,
  ): Promise<{ committed: true } | { committed: false; current: RequestEnvelope }>

  /** 数値 seq < beforeSeq だけを requests から取り除く。未実装でも correctness は不変 */
  pruneRequests?(beforeSeq: number): Promise<void>

  /**
   * 裁定到達の調査記録 (契約 19)。optional。core は ackMs が slowThresholdMs を超えた裁定だけを渡す。request とは別の場所へ plain write し、
   * responsed をサーバ採番時刻で付ける (端末時計・transaction 内の解決値は不可)。
   * requests 購読へイベントを流さない。prune 対象外。失敗は reject してよく core が握りつぶす
   */
  inspectResponse?(id: string, record: { requested: number; responsedBy: Peer['id']; ballot: number; seq: number; snapshotBytes: number; ackMs: number }): Promise<void>

  subscribeRequests(
    options: { after?: string },  // NOTE: core は v2 (seq 順序) では使わない。prune 済み transport 向けに残置 (ADR-0002 Decision 5)
    handlers: {
      onAdded(envelope: RequestEnvelope): void
      onChanged(envelope: RequestEnvelope): void
      onError?(error: unknown): void  // 購読の回復不能な打ち切りの通知 (契約 8, ADR-0012)
    },
  ): Unsubscribe

  // channels (契約 14-16、ADR-0028)。3 つ揃えて optional — correctness に関与しない
  // 拡張機能で、未対応 adapter でも同期自体は成立する (channels 使用時のみ fail-fast)
  publishChannel?(channel: string, key: string, payload: string, options: { cleanup: 'disconnect' | 'none' }): Promise<void>
  removeChannelValue?(channel: string, key: string): Promise<void>
  subscribeChannel?(channel: string, handlers: {
    onChanged(key: string, payload: string): void  // 購読開始時に既存 entry を一括配送
    onRemoved(key: string): void
    onError?(error: unknown): void
  }): Unsubscribe
}

// NOTE: transport インスタンスは connect で指定した 1 グループに束縛される
// (groupId を毎回渡さない)。詳細シグネチャの正は src/core/types.ts
```

### firebase セマンティクスでの机上検証 (adapter 実装可能性の確認)

| interface | firebase RTDB での実装 | 移植元の対応物 |
| --- | --- | --- |
| `connect` / presence | 匿名 auth + `.info/connected` 常駐監視 + `onDisconnect().remove()`。切断後の復帰では同じ id / 初回 `connected` で自動再登録 | `subscribe-connections.ts` / `register-connection.ts` |
| `updateSelf` | 自 presence ref への `update()`。session に更新値を保持し、切断復帰時も同じ role / slow で再登録。patch にある属性だけを書き、`slow: false` は key を消す | `toggleGuestConnection` 相当 |
| `heartbeat` | 自 presence ref へ `update({ lastSeenAt: serverTimestamp() })`。再登録時も serverTimestamp で焼き直す | なし (ADR-0016 で新設) |
| `demotePeer` | 対象 presence ref の存在確認後に `update({ role: 'guest' })` (update は消えた path を再生成するため。競合で生まれる {role} だけの孤児は guest role のため host 候補にならず不活性) | なし (ADR-0016 で新設) |
| `serverNow` | `.info/serverTimeOffset` 補正 | `currentServerTimestamp()` |
| `pushRequest` | `push()` (push id = 挿入順辞書順単調・端末時計依存) | `create-request.ts` |
| `respondRequest` | `runTransaction()` で expected と保存済み response を比較して node 全体を書く (`applyLocally: false`、abort 時は現在値を返す。契約 18、ADR-0029)。ack で resolve | `response-to-request.ts` |
| `pruneRequests` | `orderByChild('seq').endBefore(beforeSeq)` で取得し、seq なしをコード側で除外。既定は root-level multi-path `update()` で `logs/{groupId}/requests` へ原子的に退避 (ADR-0033)、`archivePrunedRequests: false` で requests から物理削除 | なし |
| `subscribeRequests` | `onChildAdded` / `onChildChanged` + `orderByKey().startAfter(after)` | `subscribe-requests.ts` / `game-requests-query.ts` |
| `saveSnapshot` | `set(ref, payload)` (payload は文字列なので undefined 落ち・空配列消失が起きない) | `update-game-state.ts` |
| `inspectResponse` | `logs/{groupId}/inspections/{requestId}` へ `set({ ...record, responsed: serverTimestamp() })`。購読中の request node には書かない (サーバ採番値は推定値と確定値で changed を二重配送する)。契約 19、ADR-0030 | なし (移植元は暫定措置として同型の `inspections/` を後付け) |
| `publishChannel` / `subscribeChannel` | `channels/{groupId}/{channel}/{key}` へ `set()` (cleanup 'disconnect' は set より先に `onDisconnect().remove()` を確定)。購読は `onChildAdded` / `onChildChanged` を onChanged へ畳み、`onChildRemoved` を onRemoved へ | `cursor-self.tsx` / `cursor-other.tsx` (RTDB 直書き) の一般化 (ADR-0028) |

移植元で `subscribe-requests.ts` (firebase 層) に置かれていた at-least-once 対応 (added 重複破棄・裁定済み added の changed 振り分け) は、**core の受信ルーティングへ移した** (どの transport でも起きうる普遍的な問題のため)。prev チェーン由来の対応 (prevKey 補完等) は seq 化 (ADR-0002) で不要になり消滅

## A3: 封筒 wire format

```ts
export const SYNQUX_SCHEMA_VERSION = 4  // v2 = host 採番 seq (ADR-0002)、v3 = result 構造化 + responsed (ADR-0008)、v4 = epoch を ballot に改名

/**
 * transport を流れる request 封筒
 * payload / result を core が JSON 文字列化してから push する —
 * 「RTDB が undefined を落とす・空配列を消す」形状保存問題を core で一度だけ解く
 * (移植元 create-request.ts の payload stringify 踏襲、Decision 11 と同じ原理)
 */
export type RequestEnvelope = {
  v: number                 // SYNQUX_SCHEMA_VERSION。不一致は「検出して明示的に拒否」(Decision 10)
  id: string                // transport 採番 (group 内で一意・不変。順序は seq が担う)
  groupId: string
  action: {
    type: string
    payload?: string        // JSON 文字列。core が push 時に直列化 / 受信時に parse
    meta?: SynquxActionMeta // root は含まない (generateResult で除去、移植元踏襲)
  }
  requested: number         // serverNow() 基準
  requestedBy: Peer['id']
  responsedBy?: Peer['id']  // host の裁定済みマーク。これの有無が added/changed の実質の区別
  responsed?: number        // serverNow() 基準の裁定時刻 (ADR-0008)。調査用で correctness には使わない
  ballot?: number            // 裁定の試行ごとに進む番号 (fencing、ADR-0002)。同一 seq 衝突の tiebreak
  seq?: number              // host 採番の適用順連番 (response 時に焼き込み)。順序の正
  result?: string           // Result の JSON 文字列
}

/** snapshot 封筒 (core が構築・直列化し、transport には不透明文字列で渡る) */
type SnapshotEnvelope<TSynced> = {
  v: number                     // SYNQUX_SCHEMA_VERSION
  synced: TSynced
  ordering: {
    ballot: number
    appliedSeq: number
    applied: { [seq: number]: string }  // 直近 200 件の seq → request id 窓 (ADR-0002 Decision 4)
  }
}
```

- canonical JSON 化: key を辞書順 sort した決定的 stringify + undefined プロパティ除去。どの transport でも snapshot が同一バイト列になり、export 解析手順 (SPEC の Trouble Shooting) が infra 非依存になる
- 永続化 policy は「受理 request ごと」(移植元踏襲)。core 内の 1 箇所に隔離し将来の throttle に備える (Decision 11)

## subpath exports 一覧

| subpath | 主な export | 対象 |
| --- | --- | --- |
| `synqux` | `createSynqux` / `createSynquxRootReducer` / `keepAcrossHmr` (HMR 一式の片割れ: hot.data への instance 保持。`replaceReducers` と対、TASK-260904) / `synquxReducer` / `synquxRestored` / reducer helpers / `generateActionHash` / `defineSynqux` (定義フェーズ。creator registry / 配線 factory を持ち、`createSyncedAction` / `createSyncedSlice` / `createSyncedRequest` / `isMySucceededResult` はこの戻りからのみ提供、ADR-0026 / ADR-0032) / `buildCreateLocalSlice` (locals slice の meta.root 型付け。TRoot が配線フェーズ生成物のため定義非経由の standalone、ADR-0027) / `isDeliveredSyncedAction` / `isSynquxAction` / `isResultForPeer` / `isSucceededResult` / peer・phase・health selectors / `localStorageSnapshotStore` / `acceptsResponse` (transport 契約 18 の CAS 判定。adapter 実装者向け、ADR-0029) / 契約型 (`SyncedActionMeta` / `SyncedAction` / `LocalAction` / `LocalActionOf` / `SyncedValidate` / `SyncedRejection` / `LocalValidate` / `LocalSliceCaseReducers` (validate / mutate 記法の型、ADR-0031) / `CreateSyncedRequest` / `SyncedRequest` / `SyncedRequestDefinition` / `SyncedRequestResolved` / `SyncedRequestAborted` / `InflightRequest` / `InflightState` / `WithInflight` (ADR-0032) / `SyncedActionHash` / `SynquxChannel` / `SynquxChannelOptions` / `SynquxChannelHandlers` / `SynquxSnapshotPolicy` / `InspectionRecord` 含む。channel handle 自体は instance の `synqux.channel()` から取得、ADR-0028) | セットアップ層 + reducer ヘルパー + consumer 型語彙 |
| `synqux/react` | `useSynquxSubscription` のみ (読み取りは core selectors を typed useAppSelector へ。ADR-0022 / ADR-0023) | ゲーム開発者層 |
| `synqux/testing` | `createMemoryHub` / `verifyActionIdempotency` / `assertActionIdempotency` / `createTestRootState` | consumer CI / 本 repo の simulation test |
| `synqux/firebase` | `firebaseTransport(db, options?: { archivePrunedRequests?: boolean })` | Phase 2 で実装 |

隠蔽の確認 (Decision 7): ゲーム開発者層 (`synqux/react` + reducer ヘルパー + selector) に request / prev / revisions の語彙は一切出ない。`RequestEnvelope` / `SynquxTransport` は adapter 実装者 (= 我々) 向けで、セットアップ層のドキュメントに隔離する。

## 移植元から意図的に落とすもの・consumer に残すもの

| 項目 | 扱い |
| --- | --- |
| `LAST_RESET` (ゲームデータリセット → 全端末 alert + reload) | v1 core に**含めない**。UI 都合 (alert / reload) と密結合のため。テンプレ置換 (Phase 2) で必要性が確定したら transport のオプションイベントとして追加検討 |
| `reproduce` (requests JSON replay 復旧ツール) | Phase 1 スコープ外 (合意済み) |
| `connections.isNotFoundGame` / `getAgentIdFromQuery` | consumer 責務 (エラー画面遷移・query 読み取りはアプリ都合) |
| result の toast 表示 (`result-notifier`) | consumer 責務。synced state の result 直読み (typed selector) + `Result.message` (拡張は TMessage generics) で材料は提供 (ADR-0008 / ADR-0022) |
| `loadGameState` / `saveGameState` (standalone の localStorage 永続化) | **取り込む** (レビュー決定)。`localSnapshots?: SnapshotStore | false` として一般化し、封筒・直列化・policy 点を transport の snapshot と共有する。browser の省略時は `localStorageSnapshotStore()`、`false` で無効化する。restore 時の result 除去 (移植元 `clearResultFromGameState`) も踏襲 |
| `@yano3nora/ts-utils` (`sleepTimer` / `waitUntilOrFail`) | **dependencies に含める** (レビュー決定: 作者が同一のため内製化は二重管理になる)。public npm + ライセンス整合が publish (Phase 2) の前提条件 |
| `debugRevisions` (console.log デバッグ action) | 落とす。simulation test で代替 |

## 確定にあたっての判断メモ (2026-07-05 レビュー反映済み)

1. **selector を静的関数にできた**: `state.synqux` が予約 key のため instance なしで `selectIsHost` 等を提供できる。ゲーム開発者が instance に触れない Decision 7 の層分けがそのまま成立する
2. **`selectLatestResult` は廃止** (レビュー決定): result は consumer 自身の synced state の所有物で直読みできるため、setup 層 re-export の迂回ごと削除。react の `useLatestResult` のみ提供 (その後 ADR-0022 で `useLatestResult` / `useMyLatestResult` / `SynquxProvider` も廃止し、typed selector 直読みへ一本化)
3. **createSynquxRootReducer の返り値を config へ spread する形**で、ADR が山場と呼んだ「rootReducer × selectSynced × isSyncedAction × consumer State 型」の接続点を 1 箇所に畳んだ。primitive 方式は `synquxReducer` + `synquxRestored` の match + `withDefaultResult` + 手書き rootReducer + 手動 `selectSynced` で成立する (契約の正式化は 2026-07-20、result stamp の追加は ADR-0013。上記「primitive 方式の正式契約」と公開 surface 回帰テスト `src/index.test.ts` を参照)
4. **synced slice は 1 つに限定 — 仕様として確定 (2026-07-18)**。当初は「v1 暫定・複数対応は必要になってから」だったが、host の成否判定 (result の読み取り位置) と snapshot の単位が単一 subtree に固定されることが同期機構の単純さの源泉であり、複数エントリ対応は判定・復元の分割という複雑さだけを持ち込むため採らない。複数ドメインは consumer が合成 reducer / 1 slice に畳み、result を top-level へ写す (実例: demo/slice.ts。当初は Record 1 エントリの runtime throw で守っていたが、kit への syncedKey 集約で `syncedKey + synced: Reducer` の構造保証になった)
5. **`agent` / `guest` → `role: 'player' | 'dedicated' | 'observer'` へ改名** (レビュー決定): 排他 enum にすることで「agent かつ guest」という不正状態を型で排除。dedicated は「常駐プロセスを強制 host にして安定進行・無人進行を担う」ユースケース由来 (dedicated server 文化)。process id は `label` へ分離
   - その後 `observer` → `guest` へ再改名した (TASK-260811 / ADR-0014)。observer は readonly を暗示する一方、role の実際の作用は host 適格性だけであり、request 発行を制限しないため
6. **`canRequest` hook を追加** (移植元の readonly 端末対応の一般化)。これがないとテンプレ置換 (Phase 2) が成立しないため
7. **standalone の local 永続化を責務に含める** (レビュー決定): config の `localSnapshots?: SnapshotStore | false` として snapshot 機構と統合。browser では既定で localStorage へ保存し、`false` で無効化する。subscribe の `localSnapshots: false` は session 単位で read/write とも無効化する。保存は「適用 synced action ごと」で host の snapshot 永続化と同じ policy 点を通る
