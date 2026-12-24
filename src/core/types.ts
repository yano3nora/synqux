import type { Action } from '@reduxjs/toolkit'

/**
 * 永続化する封筒 (request / snapshot) の形式バージョン
 *
 * 将来の wire format 変更時に新旧混在を「検出して明示的に拒否」するためのフィールド
 * (ADR-0001 Decision 10)。互換性のない変更を入れるときは必ず increment すること
 */
export const SYNQUX_SCHEMA_VERSION = 4

export type Unsubscribe = () => void

/**
 * 端末の役割 (排他)。省略時 'player' として扱う
 *
 * - player: 通常端末。dedicated 不在時、最新接続の player が host になる
 * - dedicated: ゲームに常駐するプロセス (lambda 等) を強制的に host にし、
 *   安定進行・無人進行を担う (移植元の agent 相当)
 * - guest: host 選定から除外される参加者 (移植元の guest)。request 発行は
 *   制限しない — readonly が必要なら consumer が UI 層で dispatch を抑止する
 */
export type PeerRole = 'player' | 'dedicated' | 'guest'

/** 同期グループ内の接続端末。consumer へは読み取り専用で公開する */
export type Peer = {
  id: string
  groupId: string

  /**
   * 接続時刻。host 導出 (最新接続の dedicated、いなければ最新接続の player) の
   * 全端末合意に使うため、端末時計ではなく transport のサーバ基準時刻であること
   */
  connected: number

  role?: PeerRole

  /** 端末の識別ラベル (dedicated の process id 等)。host 導出には使わない */
  label?: string

  /**
   * host 生存確認の最終 heartbeat 時刻 (サーバ基準時刻)。host の間だけ
   * 定期更新される。未記録 (一度も host になっていない) の stale 判定は
   * connected を起点にする (ADR-0016)
   */
  lastSeenAt?: number

  /**
   * この端末の respond の ack 待ち時間が、しきい値 (`slowThresholdMs`) を
   * 超えているか。意味を持つのは host の値だけで、`selectIsHostSlow` が読む。
   * host の上りの詰まりを全端末へ知らせる
   */
  slow?: boolean
}

/**
 * Result.message の型契約 (ADR-0008)
 *
 * text 以外のフィールド (表示時間・severity 等) は consumer が generics で拡張する。
 * JSON 直列化して封筒で運ぶため、値は JSON-serializable であること
 */
export type ResultMessage = { text: string }

/**
 * reducer (唯一の判定器) が書き、host が読む成否判定結果
 *
 * consumer の synced reducer は validation 失敗時に state を変えず result へ
 * error を積む。host は rootReducer を試し実行してこの type で受理・拒否を判定する
 *
 * 拒否された request は state に痕跡を残せない (reducer は error 時 state 不変)
 * ため、result が失敗 feedback を UI へ届ける唯一のチャネルになる (ADR-0008)。
 * 通知チャネルは 2 系統: message (UI 表示、表示自体は consumer 責務) と
 * log (console 出力、synqux が出力する)
 */
export type Result<
  TAction extends Action = Action,
  TMessage extends ResultMessage = ResultMessage,
> = {
  /** 対応する action。meta.hash で「既に通知した result か」を判定できる */
  action: TAction

  type: 'error' | 'success'

  /**
   * UI 表示想定データ。undefined なら画面通知なし。
   * error かつ message なしの result は「log 専用の拒否」として action の
   * dispatch 自体が省略される (連打・遅延で弾かれた操作のノイズ抑制)
   */
  message?: TMessage

  /** 通知先 peer id。standalone 時は [] で無条件表示 */
  targets: Peer['id'][]

  /**
   * console 出力メッセージ。synqux が type に応じて console.log / console.error
   * へ出力する (targets 準拠)。デバッグ・運用ログ用途で UI には出さない
   */
  log?: string
}

/**
 * consumer の synced state への型契約 (ADR-0001 Decision 7)
 *
 * 移植元 GameState と異なり revisions は含まない — 処理済み順序は synqux が
 * snapshot 封筒側 (SnapshotEnvelope.ordering) で管理する (Decision 11)
 */
export type SynquxSynced<
  TAction extends Action = Action,
  TMessage extends ResultMessage = ResultMessage,
> = {
  result: Result<TAction, TMessage> | null
}

/**
 * synqux が action に載せる meta の契約 (wire 語彙、全 optional)
 *
 * consumer が reducer で常用する型は SyncedActionMeta (hash / dispatched が
 * required、ADR-0024) — 本型は封筒・診断・adapter 実装者向けの語彙。
 *
 * synced reducer がゲーム判定に使ってよいのは hash / requestedBy / dispatched。
 * response 系は host の試し実行と実配達へ同値を注入するが、dual-host 窓では裁定
 * 候補ごとに異なり得るため、middleware / listener / DevTools / log での診断専用。
 * root は locals reducer 専用で、synced reducer には渡らない。
 */
export type SynquxActionMeta = {
  /** request 経路を通った action に付与。request 化済み action の素通し判定を兼ねる */
  requestedBy?: Peer['id']

  /** transport サーバ基準の request 登録時刻 (RequestEnvelope.requested と同値) */
  dispatched?: number

  /** 裁定した host。診断専用で、synced reducer のゲーム判定には使わない */
  responsedBy?: Peer['id']

  /** transport サーバ基準の裁定時刻。診断専用 */
  responsed?: number

  /** 裁定の試行ごとに進む番号。同期順序の診断用 */
  ballot?: number

  /** host が採番した適用順連番。同期順序の診断用 */
  seq?: number

  /**
   * synced action の公開一意識別子 (ulid、ADR-0024)。封筒で運ばれ全端末同値に
   * なるため、consumer は同期 state の識別子 (record key 等) に使ってよい。
   * synqux 内部では適用完了の検知・result 通知の重複判定の鍵。
   * 辞書順は端末内生成順の目安であり、端末間の適用順の正は seq
   */
  hash?: string

  /**
   * 既裁定のまま added で届いた envelope の適用 (= restore・途中参加・再購読の
   * 再配送。その端末にとっての歴史)。listener の replay 非発火判定に使う
   * 端末ローカルの配送経路判定で、封筒には書かない (ADR-0021 Decision 2)
   */
  replay?: boolean

  /** 直前 reducer 通過後の root state (createSynquxRootReducer が locals にのみ付与) */
  root?: unknown
}

/**
 * transport を流れる request 封筒
 *
 * payload / result は core が JSON 文字列化してから push する — 「ストレージが
 * undefined を落とす・空配列を消す」形状保存問題を core で一度だけ解くため
 * (Decision 11 と同じ原理。移植元 create-request.ts の payload stringify 踏襲)
 */
export type RequestEnvelope = {
  /** SYNQUX_SCHEMA_VERSION。不一致は検出して明示的に拒否する */
  v: number

  /** transport 採番。group 内で一意・不変であること (順序は seq が担う、transport 契約 1) */
  id: string

  groupId: string

  action: {
    type: string

    /** JSON 文字列。core が push 時に直列化 / 受信時に parse する */
    payload?: string

    /** root は含まない (直列化前に core が除去する) */
    meta?: SynquxActionMeta
  }

  /** serverNow() 基準の依頼時刻 */
  requested: number

  requestedBy: Peer['id']

  /** host の裁定済みマーク。この有無が「判定待ち / 適用待ち」の実質の区別 */
  responsedBy?: Peer['id']

  /**
   * serverNow() 基準の裁定時刻 (ADR-0008)。requested との差で「依頼から裁定
   * までの遅延」を export だけで調査できる。correctness には使わない
   */
  responsed?: number

  /**
   * 裁定の試行ごとに進む番号 (fencing、ADR-0002)。host の任期の番号ではない。
   * dual-host 窓で同一 seq が衝突したとき
   * (ballot 降順, responsedBy 辞書順降順) の決定的 tiebreak で勝者を決める
   */
  ballot?: number

  /**
   * host 採番の適用順連番 (response 時に焼き込む、ADR-0002)
   * transport のイベント順序も request id (端末時計) も信頼せず、全端末が
   * 「appliedSeq + 1 の seq を適用する」規則で適用順を線形化する
   */
  seq?: number

  /** Result の JSON 文字列 (core が直列化) */
  result?: string
}

/**
 * core が構築・直列化する snapshot 封筒 (Decision 11)
 *
 * transport / SnapshotStore には canonical JSON 文字列として渡るため、
 * この型が現れるのは core 内部と export 解析 (Trouble Shooting) のみ
 */
export type SnapshotEnvelope<TSynced> = {
  /** SYNQUX_SCHEMA_VERSION。不一致は検出して明示的に拒否する */
  v: number

  synced: TSynced

  /**
   * 順序判定モジュールの永続状態 (ADR-0002)
   * 適用順の ground truth は封筒に焼かれた seq 自体が担うため、ここは
   * カウンタ + 直近適用窓のみ (v1 の revisions 配列の無限成長を解消)
   */
  ordering: {
    ballot: number
    appliedSeq: number
    /** 直近 N 件の { seq: requestId }。restore 後の正史/敗者の判別に使う */
    applied: Record<number, RequestEnvelope['id']>
  }
}

/**
 * 不透明文字列の snapshot KV (Decision 11)
 *
 * 封筒構築と canonical JSON 直列化は core の責務で、store 実装は payload を
 * parse せず fence と並べて保存する。transport の snapshot API と standalone
 * mode の localSnapshots が本契約を共有する
 */
/** respondRequest が封筒へ焼く response フィールド */
export type RespondPatch = {
  ballot: number
  seq: number
  responsedBy: Peer['id']
  /** serverNow() 基準の裁定時刻 (ADR-0008)。そのまま封筒へ焼く */
  responsed: number
  /** 直列化済み result。null は「result なし」(既存値の除去)。undefined は不可 (firebase が throw する) */
  result: NonNullable<RequestEnvelope['result']> | null
}

/**
 * respondRequest の CAS 条件 (契約 18): caller が観測している response の
 * (ballot, seq)。未裁定として観測しているなら null
 */
export type RespondExpectation = { ballot: number; seq: number } | null

/**
 * respondRequest の結果。committed: false は「保存済み response が expected と
 * 不一致」で、adapter は何も書かず現在の封筒を返す (core はこれを裁定の到着と
 * して扱う = read-back)
 */
export type RespondOutcome =
  | { committed: true }
  | { committed: false; current: RequestEnvelope }

/**
 * 契約 18 の判定 (adapter 共通の純粋関数)。stored は保存済み封筒の response 部分。
 * 1. 未裁定 (seq なし) なら expected === null のときだけ受理
 * 2. 裁定済みなら expected が保存値と一致するときだけ受理 (敗者の再裁定)
 * 3. 同一 (ballot, seq, responsedBy) の再送は冪等として受理 (ADR-0010 Decision 2)
 */
export const acceptsResponse = (
  stored: Pick<RequestEnvelope, 'ballot' | 'seq' | 'responsedBy'>,
  patch: Pick<RespondPatch, 'ballot' | 'seq' | 'responsedBy'>,
  expected: RespondExpectation,
): boolean => {
  if (stored.seq === undefined || stored.ballot === undefined) {
    return expected === null
  }
  if (
    expected !== null &&
    stored.ballot === expected.ballot &&
    stored.seq === expected.seq
  ) {
    return true
  }
  return (
    stored.ballot === patch.ballot &&
    stored.seq === patch.seq &&
    stored.responsedBy === patch.responsedBy
  )
}

export type SnapshotFence = { ballot: number; appliedSeq: number }

/**
 * 裁定到達の調査記録 (契約 19、ADR-0030)。host が respond の commit 後に
 * transport へ渡し、adapter がサーバ採番の `responsed` を付けて永続化する。
 * `responsed - requested` が「request 登録から裁定のサーバ到着まで」で、
 * host の上り socket の待ちを含む。correctness には使わない
 */
export type InspectionRecord = {
  /** 封筒の requested (serverNow 基準の request 登録時刻) */
  requested: number
  responsedBy: Peer['id']
  ballot: number
  seq: number
  /** 直前に commit した snapshot payload の byte 数 (未保存なら 0)。帯域の予測用 */
  snapshotBytes: number
  /** respond の最初の送信から commit の ack までの端末内の経過時間 ms */
  ackMs: number
}

export type SnapshotStore = {
  /**
   * payload を不透明なまま fence と共に保存する条件付き書き込み。
   * 比較と保存は CAS / transaction で原子的に行い、保存済み fence より
   * 辞書順で低い書き込みは正常系として棄却し false を返す。同値は受理する。
   * fence を別引数にするのは adapter に payload を parse させないため。
   */
  saveSnapshot(
    key: string,
    payload: string,
    fence: SnapshotFence,
  ): Promise<boolean> | boolean
  loadSnapshot(key: string): Promise<string | null> | string | null
}

/**
 * 同期インフラの抽象 (ADR-0001 Decision 2 / 11)
 *
 * 【adapter 実装者への契約】
 * 1. pushRequest の id 採番は「group 内で一意かつ不変」であること。順序性は要求
 *    しない — 適用順は host 採番の seq だけが担う (ADR-0002)。firebase push id の
 *    ような挿入順辞書順単調 id は要件を満たす一例 (after オプション対応の前提)
 * 2. respondRequest は永続化 ack で resolve すること (楽観 resolve 禁止)。
 *    なお変更イベント (onChanged) が ack より先に届くこと (local echo) は許容される
 * 3. 配送は at-least-once でよい。重複・遅延・順序入れ替えは core が吸収するので
 *    adapter 側で直列化を頑張らなくてよい (観測したまま素朴に流す)。
 *    ただし 1 点だけ強化 (ADR-0021): 【added-before-changed】同一購読内では、
 *    同一 child について added が changed より先に配送されること。adapter は
 *    SDK の性質に頼らず能動的に保証する (added 未配送の child の changed は
 *    buffer し、added 配送後に flush する)。これにより「既裁定のまま added で
 *    届いた envelope = その端末にとっての歴史 (restore / 途中参加 / 再配送)」が
 *    契約上確定し、core の restore replay 非発火判定の根拠になる
 * 4. 【retention】最新 snapshot 地点より新しい requests を保持しなければならない。
 *    requests を prune する transport (TTL 等) はこの線より過去のみ削除できる
 * 5. connect した peer の切断時 (プロセス死・ネットワーク断を含む)、全端末で
 *    onRemoved が発火すること (onDisconnect 相当の presence cleanup を保証する)
 * 6. connect / serverNow 以外のメソッドは connect 完了後にのみ呼ばれる。
 *    transport インスタンスは connect で指定された 1 グループに束縛される
 * 7. saveSnapshot は保存済み fence と原子的に比較し、(ballot, appliedSeq) が
 *    辞書順で低い書き込みを false で棄却する。同値は冪等な再書き込みとして受理する
 * 8. 【失敗通知 (ADR-0012)】購読が回復不能に打ち切られたら (permission denied 等)、
 *    当該 handlers の onError を必ず発火すること (optional なのは caller 都合であり、
 *    渡された onError の発火は adapter の義務。core は常に渡す)。発火後、その購読への
 *    配送は保証されない。一時的な切断は adapter / SDK の自動再接続で吸収し、
 *    onError にしないこと。
 *    connect は options.signal の abort で速やかに reject し、登録済み presence を
 *    残さないこと (省略時は接続確立まで無期限に待ってよい)
 * 9. 【updateSelf】自 peer の presence を in-place 更新すること。id / connected は
 *    不変であること。patch に無い属性 (role / slow) は変えないこと。更新は全端末の subscribePeers へ onChanged として配送し、
 *    切断復帰時の presence 再登録 (契約 5 / ADR-0006) は更新後の値で行うこと
 * 10.【heartbeat】自 peer の lastSeenAt をサーバ基準時刻で更新し、onChanged として
 *    全端末へ配送すること。他の presence 属性は変更しない
 * 11.【demotePeer】対象 peer の role を 'guest' へ書き換え、onChanged として全端末へ
 *    配送すること。自 peer 以外へ書き込む唯一のメソッドであり、非敵対クライアント
 *    前提 (ADR-0009) の範囲で stale host の降格 (ADR-0016) にのみ使う。
 *    対象 peer が既に存在しない場合は throw せず no-op で resolve すること
 *    (複数 observer の同時 demote / 切断との競合を冪等に収束させる)
 * 12.【onReady (ADR-0021)】subscribeRequests は、購読開始時の既存 requests の
 *    一括配送 (契約 3 の buffer flush を含む) を完了したら handlers の onReady を
 *    呼ぶこと。1 購読につき高々 1 回。unsubscribe 後は初回配送・onReady とも
 *    発火しない。一括取得の失敗は onError へ転送する (契約 8 と同じ扱い)。
 *    onReady を呼ばない旧 adapter でも動作するが、core の初回購読 barrier が
 *    timeout (有界) まで待つぶん subscribe の完了が遅くなる
 * 13.【subscribeSnapshotFence (ADR-0021)】optional。snapshot の fence だけを
 *    購読し、変更を handler へ配送する。配送してよいのは server 確定値のみ
 *    (楽観 local echo の配送は禁止。firebase は saveSnapshot の transaction を
 *    applyLocally: false で実行して echo 自体を作らない)。購読開始時に保存済み
 *    fence があれば初期値として配送してよい。重複・逆順配送は core が単調 max で
 *    吸収する。未実装の adapter では、非 host 端末の listener `fire: 'persisted'`
 *    が実質 timeout drop になる (縮退挙動)
 * 14.【channels (ADR-0028)】publishChannel / removeChannelValue /
 *    subscribeChannel は 3 つ揃えて optional。(channel, key) ごとの
 *    last-write-wins な KV で、requests の裁定・順序・snapshot/restore の対象外。
 *    配送は at-least-once でよく、中間値の coalesce (最新値への間引き) を許すが、
 *    最後に publish された値は最終的に配送すること。subscribeChannel は購読開始
 *    時に既存 entry を onChanged で一括配送すること。payload は core が直列化
 *    済みの不透明文字列で、adapter は parse しない。
 *    publishChannel が内部 await (予約登録等) を跨ぐ場合は、書き込み前に接続
 *    session の同一性を再検査し、disconnect 後の後着 write を作らないこと
 *    (drop してよい — LWW のため次の publish が上書きする)。
 *    publishChannelMany は単独で optional。複数 key を 1 回の書き込みで反映し、
 *    購読者への配送は key ごとのままとする。cleanup と session 再検査の規則は
 *    publishChannel と同じ。未実装の adapter では core が publishChannel を
 *    key ごとに呼んで代替する
 * 15.【channel cleanup (ADR-0028)】cleanup 'disconnect' で publish された
 *    (channel, key) は、publish した接続の切断 (disconnect() 呼び出し・
 *    プロセス死・ネットワーク断) で削除し、onRemoved を全端末へ配送すること。
 *    同一 key へ複数接続が publish した場合の削除タイミングは未定義 —
 *    過去のどの publisher の切断でも削除され得る (firebase は全 publisher の
 *    onDisconnect 予約が残るため)。**'disconnect' channel の key は
 *    publisher-unique (典型は selfId) が必須契約**。
 *    cleanup 'none' は session を跨いで transport 上に残る (物理削除は
 *    connections / requests と同じく consumer の data lifecycle)
 * 16.【channel onError】subscribeChannel の回復不能な打ち切りは契約 8 と同様に
 *    onError で通知すること。channel の配送喪失は sync の correctness に影響
 *    しないため、core は診断ログに留めて sync health へは載せない
 * 17.【peers 形状保証】subscribePeers が配送する値は Peer 形状 (少なくとも
 *    string の id と number の connected を持つ) に限る。adapter 自身の update 系
 *    書き込み (heartbeat / demotePeer) が削除済みレコードへ再生成し得る部分
 *    object 等、契約外形状は配送せず drop すること — id を欠く peer が core へ
 *    届くと entities の key が 'undefined' になり、connected を欠くと host 導出の
 *    sort が NaN で壊れる。残骸の物理削除は契約 11 と同じく data lifecycle
 *    (consumer 責務) に含まれる
 * 18.【respond CAS (ADR-0029)】respondRequest は expected (caller が観測している
 *    response の (ballot, seq)。未裁定なら null) と保存済み response を原子的に
 *    比較し、一致するときだけ書き込んで `{ committed: true }` を返すこと。
 *    不一致なら何も書かず (changed も配送せず) `{ committed: false, current }`
 *    で現在の封筒を返すこと。同一 (ballot, seq, responsedBy) の再送は冪等として
 *    受理する。判定は `acceptsResponse` を使うこと。これにより「未裁定として
 *    観測した caller は保存済み response を置換できない」不変条件を storage が
 *    保証し、遅れた端末の host 昇格による確定済み裁定の上書きを防ぐ。
 *    NOTE: 昇格時の catch-up barrier (ADR-0029 Decision 3) は best-effort で、
 *    昇格直後の loadSnapshot と契約 13 (fence 配送) で耐久化済み水位を知る。
 *    契約 13 未実装・購読停止中は昇格後の水位更新が止まる (CAS の不変条件は不変)
 * 19.【inspectResponse (ADR-0030)】optional。裁定の調査記録 (InspectionRecord) を
 *    request とは別の場所へ plain write し、`responsed` をサーバ採番時刻で付けること
 *    (端末時計・transaction 内の解決値は不可 — 測りたいのは socket の待ちを含む
 *    サーバ到着時刻)。requests 購読へイベントを流してはならない (購読中 node に
 *    サーバ採番値を書くと推定値と確定値で changed が二重配送される)。失敗は
 *    reject してよく、core は握りつぶす。prune の対象外で、物理削除は consumer の
 *    data lifecycle (契約 15 の 'none' と同じ)
 */
export type SynquxTransport = SnapshotStore & {
  /** presence 登録。selfId は transport が採番する */
  connect(options: {
    groupId: string
    role?: PeerRole
    label?: Peer['label']
    /** 接続確立待ちの中断 (契約 8)。offline 起動の無期限待機を consumer 判断で打ち切る */
    signal?: AbortSignal
  }): Promise<{ selfId: Peer['id'] }>

  /** presence 解除。完了後は同じ transport instance で再 connect できること */
  disconnect(): Promise<void>

  /** 自 peer の presence 属性を in-place 更新する (契約 9) */
  updateSelf(patch: { role?: PeerRole; slow?: boolean }): Promise<void>

  /** 自 peer の lastSeenAt をサーバ基準時刻で touch する (契約 10、ADR-0016) */
  heartbeat(): Promise<void>

  /** 対象 peer の role を 'guest' へ書き換える (契約 11、ADR-0016) */
  demotePeer(id: Peer['id']): Promise<void>

  /** サーバ基準時刻 (firebase: .info/serverTimeOffset 補正相当) */
  serverNow(): Promise<number>

  /**
   * 接続端末プールの購読。購読開始時に既存 peer ぶんの onAdded が発火すること
   */
  subscribePeers(handlers: {
    onAdded(peer: Peer): void
    onChanged(peer: Peer): void
    onRemoved(peer: Peer): void
    /** 購読の回復不能な打ち切り (permission denied 等) の通知 (契約 8) */
    onError?(error: unknown): void
  }): Unsubscribe

  /** request の追記 push。封筒の直列化 (payload / result) は core 側で済んでいる */
  pushRequest(
    envelope: Omit<RequestEnvelope, 'id'>,
  ): Promise<{ id: RequestEnvelope['id'] }>

  /**
   * host の裁定を request へ焼き込む。(ballot, seq) が適用順の正になる (ADR-0002)。
   * 書き込みは expected との CAS (契約 18、ADR-0029): 保存済み response が
   * expected と一致するときだけ書き、不一致なら書かずに現在値を返す
   */
  respondRequest(
    id: RequestEnvelope['id'],
    patch: RespondPatch,
    expected: RespondExpectation,
  ): Promise<RespondOutcome>

  /**
   * 適用窓より古い requests の削除 (retention、ADR-0005)。optional —
   * 未実装の transport では prune されないだけで correctness に影響しない。
   * 契約: 「数値 seq を持ち seq < beforeSeq の envelope」だけを削除する。
   * seq なし (未裁定) は削除しない。削除イベントの配送は不要
   */
  pruneRequests?(beforeSeq: number): Promise<void>

  /**
   * requests の変更購読
   *
   * - after 指定時は「id が after より後の requests」のみを対象とする
   *   (orderByKey().startAfter 相当)。挿入順で辞書順単調な id を持つ transport
   *   (firebase push id 相当) でのみ意味を持つ。NOTE: core は v2 (seq 順序) では
   *   使わない — id 順は端末時計依存で「id は古いが seq は新しい」request を
   *   取り逃がすため、全量購読して seq で破棄する (ADR-0002 Decision 5)。
   *   オプション自体は将来の prune 済み transport 向けに残す
   * - 購読開始時、対象の既存 requests は onAdded で一括配送されること。配送順は
   *   問わない — core が seq で線形化し、responsedBy 付きで added に届くケースの
   *   振り分けも core が行う
   */
  subscribeRequests(
    options: { after?: RequestEnvelope['id'] },
    handlers: {
      onAdded(envelope: RequestEnvelope): void
      onChanged(envelope: RequestEnvelope): void
      /** 購読の回復不能な打ち切り (permission denied 等) の通知 (契約 8) */
      onError?(error: unknown): void
      /** 購読開始時の既存 requests の一括配送完了の通知 (契約 12、ADR-0021) */
      onReady?(): void
    },
  ): Unsubscribe

  /**
   * snapshot fence の変更購読 (契約 13、ADR-0021)。optional —
   * listener `fire: 'persisted'` の watermark 情報源で、correctness には使わない
   */
  subscribeSnapshotFence?(
    key: string,
    handler: (fence: SnapshotFence) => void,
  ): Unsubscribe

  /**
   * 裁定の調査記録の永続化 (契約 19、ADR-0030)。optional —
   * 遅延の事後調査用で、correctness には使わない
   */
  inspectResponse?(
    id: RequestEnvelope['id'],
    record: InspectionRecord,
  ): Promise<void>

  /**
   * channel への LWW 書き込み (契約 14-15、ADR-0028)。payload は core 直列化済み
   * の不透明文字列。cleanup 'disconnect' は自接続の切断で値を自動削除する
   */
  publishChannel?(
    channel: string,
    key: string,
    payload: string,
    options: { cleanup: ChannelCleanup },
  ): Promise<void>

  /**
   * 複数 key の LWW 書き込み (契約 14-15)。entries は key → payload。
   * 未実装なら core が publishChannel を key ごとに呼ぶ
   */
  publishChannelMany?(
    channel: string,
    entries: Readonly<Record<string, string>>,
    options: { cleanup: ChannelCleanup },
  ): Promise<void>

  /** channel 値の明示削除 (契約 14)。全端末へ onRemoved を配送する */
  removeChannelValue?(channel: string, key: string): Promise<void>

  /**
   * channel の変更購読 (契約 14、16)。購読開始時に既存 entry を onChanged で
   * 一括配送すること。added / changed の区別は LWW では無意味のため設けない
   */
  subscribeChannel?(
    channel: string,
    handlers: ChannelValueHandlers,
  ): Unsubscribe
}

/**
 * channel 値の削除タイミング (ADR-0028)
 *
 * - 'disconnect': publish した接続の切断で自動削除 (カーソル等の presence 連動値)
 * - 'none': session を跨いで transport 上に残る (ドラッグ座標等)。物理削除は
 *   consumer の data lifecycle
 */
export type ChannelCleanup = 'disconnect' | 'none'

/** transport adapter が受ける channel 購読 handler (payload は不透明文字列) */
export type ChannelValueHandlers = {
  onChanged(key: string, payload: string): void
  onRemoved(key: string): void
  /** 購読の回復不能な打ち切りの通知 (契約 16) */
  onError?(error: unknown): void
}
