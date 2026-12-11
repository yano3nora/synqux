import type { RequestEnvelope } from './types.js'

/**
 * 順序判定モジュール — host 採番 seq 版 (ADR-0002)
 *
 * 「次に適用すべきか・適用済みか・裁定してよいか」の判定と順序状態の管理を
 * ここへ隔離する。ADR-0001 Decision 10 の保険どおり、push id 辞書順 + prev
 * チェーン (v1) からの差し替えはこのモジュールの置き換えで完結している。
 *
 * 状態は 3 つ:
 * - appliedSeq: ここまでの seq を適用済み (全端末の適用規則は「appliedSeq+1 を適用」)
 * - epoch: 自分が host として裁定するときの世代番号 (fencing)
 * - 直近適用窓 (seq → request id): restore 後に「過去の正史」と「dual-host の
 *   敗者 (再裁定待ち)」を区別するための有限記録
 */

/** snapshot 封筒へ載せる直近適用窓のサイズ。敗者救済が届く範囲でもある */
export const APPLIED_WINDOW_SIZE = 200

export type OrderingState = {
  epoch: number
  appliedSeq: number
  /** 直近 APPLIED_WINDOW_SIZE 件の { seq: requestId } */
  applied: Record<number, RequestEnvelope['id']>
}

export type Ordering = {
  /**
   * snapshot の正史へ復元する (TASK-260719):
   * - appliedSeq / appliedWindow / appliedIds: snapshot で完全置換
   * - maxSeenEpoch: fencing を後退させないよう観測最大を維持
   * - myEpoch: beginHosting の世代、myIssuedSeq / maxObservedSeq: 発行高水位・観測最大として維持
   * - seenAddedIds: 再購読の責務、processing: 同期的処理ガードとして維持
   */
  restore(state: OrderingState): void

  /**
   * 新規 session の起点として順序状態を初期化する (subscribe の seedSynced 用)。
   * restore が同一購読中の snapshot 回復用に維持する transient 群
   * (seenAddedIds / myIssuedSeq / maxObservedSeq / myEpoch / processing) も含めて初期値へ戻す —
   * 引き継ぐと synced 復帰時の backlog replay が added guard で破棄されたり、
   * 発行高水位の残留 (hasPendingIssue) で host 裁定が詰まる。
   * maxSeenEpoch だけは維持する (fencing を後退させない)
   */
  reset(): void

  /** snapshot 封筒へ永続化する状態 */
  state(): OrderingState

  appliedSeq(): number

  /** 観測済み最大 seq と自分の発行高水位の max (gap 検知・購読 barrier の目標)。ADR-0029 */
  maxSeenSeq(): number

  /**
   * 受信 envelope の裁定印を報告する (epoch/seq の観測最大値の追跡)。
   * own は自分が裁定した envelope の印。自分の裁定の観測では世代を進めない
   */
  observe(stamp: { epoch?: number; seq?: number; own?: boolean }): void

  /**
   * host として裁定を始める。観測済み最大 epoch を跨ぐ世代番号を確定して返す
   * (すでに自 epoch が最大なら維持)。transport に原子カウンタは要求しない —
   * 衝突時の決定性は responsedBy tiebreak が担う (ADR-0002 Decision 2)
   */
  beginHosting(): number

  /**
   * 保存済み snapshot の fence の epoch を報告する。他の host が checkpoint だけで
   * 進めた世代は envelope に現れないため、次の採番でこの値も跨ぐ。
   * 採番にだけ使い、state() の epoch (適用・復元で確定した側) には混ぜない —
   * 未復元の状態が新しい世代を名乗ると、checkpoint が正史を上書きできてしまう
   */
  observeFence(epoch: number): void

  /**
   * host の任期を終える (降格の観測)。次の beginHosting は、この任期の epoch も
   * 跨いだ新しい世代になる。任期ごとに epoch を分け、前の任期と区別できるようにする
   */
  endHosting(): void

  /**
   * 裁定の採番。直列裁定 (自分の発行済み seq が全て適用されてから次を発行) を
   * 前提とするため appliedSeq + 1 を返す。前提が破れていれば throw (バグ検出)
   */
  issueSeq(): number

  /** 自分の発行した seq が未適用のあいだ true (host は次の裁定を待つ) */
  hasPendingIssue(): boolean

  /**
   * 発行の取り消し (respondRequest が throw したときの復旧用)
   * 永続化に成功していた場合は同一 seq の二重発行 = 衝突になり得るが、
   * それは fencing の tiebreak が収束させる。発行済みが残って host が
   * 永久停止するより軽症、という判断。
   * 取り消すのは、seq が現在の発行と一致するときだけ。前の任期の respond が遅れて
   * 失敗したときに、別の request の新しい発行を取り消さない
   */
  retractIssue(seq: number): void

  /** 現在の任期の epoch。host として裁定を始めていなければ null */
  hostingEpoch(): number | null

  /** 「この request を適用した後」の snapshot 用順序状態 (ack await 前に評価固定する) */
  stateWith(seq: number, id: RequestEnvelope['id']): OrderingState

  /** この端末で適用済みの request か (セッション内メモリ + 復元した直近窓) */
  isApplied(id: RequestEnvelope['id']): boolean

  /** まだ適用できない (先行 seq が未適用の) 裁定か */
  shouldWait(seq: number): boolean

  /** 適用済み位置以前の seq か (正史 or dual-host 敗者。区別は isApplied で行う) */
  isStale(seq: number): boolean

  /**
   * 窓より古い stale か。ここまで古いと正史/敗者の区別記録がなく、
   * 敗者だとしても救済対象外として適用済み扱いで破棄する (ADR-0002 Decision 4)
   */
  isBeyondWindow(seq: number): boolean

  /** 適用完了の記録。appliedSeq を進め、直近窓へ id を積む */
  markApplied(seq: number, id: RequestEnvelope['id'], epoch?: number): void

  /** transport の added 重複配送ガード (request id ベース) */
  acceptAdded(id: RequestEnvelope['id']): boolean

  /** requests 再購読の全量再配送だけを受け直すため、added の受信履歴を破棄する */
  resetAddedGuard(): void

  /**
   * 同期的な処理中ガード (既知の問題①′の対策、v1 から継続)
   * dispatch 直前 (await を挟まず同期的) に立て、markApplied 後 finally で解放する。
   * prev/seq の待機 loop 内で立ててはいけない (fork が死ぬと誰も処理できなくなる)
   */
  isProcessing(id: RequestEnvelope['id']): boolean
  beginProcessing(id: RequestEnvelope['id']): void
  endProcessing(id: RequestEnvelope['id']): void
}

export const createOrdering = (): Ordering => {
  let appliedSeq = 0
  let myEpoch: number | null = null
  let maxSeenEpoch = 0
  /** 他の host の裁定で観測した最大 epoch。同じ epoch の衝突を次の裁定で跨ぐために持つ */
  let maxForeignEpoch = 0
  /** 保存済み snapshot の fence で観測した最大 epoch。採番の下限にだけ使う */
  let maxFenceEpoch = 0
  /**
   * 適用・復元で確定した状態の epoch。host でない間の state() はこれを名乗る。
   * maxSeenEpoch (未適用の裁定の観測を含む) を名乗らせると、裁定が欠けた端末の
   * checkpoint が、保存済みの新しい snapshot を古い状態で上書きできてしまう
   */
  let appliedEpoch = 0
  /** 観測済み最大 seq (他 host の裁定を含む)。gap の証拠なので retract で消さない */
  let maxObservedSeq = 0
  /** 自分の発行高水位。retractIssue はこれだけを戻す (ADR-0029) */
  let myIssuedSeq = 0

  /** 直近適用窓。snapshot restore でも埋まる */
  const appliedWindow = new Map<number, RequestEnvelope['id']>()
  /** セッション内で適用した (または窓で復元した) request id */
  const appliedIds = new Set<RequestEnvelope['id']>()
  const seenAddedIds = new Set<RequestEnvelope['id']>()
  const processing = new Set<RequestEnvelope['id']>()

  const trimWindow = (): void => {
    for (const seq of appliedWindow.keys()) {
      if (seq <= appliedSeq - APPLIED_WINDOW_SIZE) {
        const id = appliedWindow.get(seq)
        appliedWindow.delete(seq)
        // 窓から溢れた id は isApplied 判定からも外す (メモリの無限成長防止)。
        // 以後は isBeyondWindow が「適用済み扱いで破棄」を引き受ける
        if (id !== undefined) {
          appliedIds.delete(id)
        }
      }
    }
  }

  return {
    /**
     * snapshot の正史へ復元する (TASK-260719):
     * - appliedSeq / appliedWindow / appliedIds: snapshot で完全置換
     * - maxSeenEpoch: fencing を後退させないよう観測最大を維持
     * - myEpoch: beginHosting の世代、myIssuedSeq / maxObservedSeq: 発行高水位・観測最大として維持
     * - seenAddedIds: 再購読の責務、processing: 同期的処理ガードとして維持
     */
    restore(state) {
      appliedSeq = state.appliedSeq
      appliedEpoch = state.epoch
      maxSeenEpoch = Math.max(maxSeenEpoch, state.epoch)
      appliedWindow.clear()
      appliedIds.clear()

      for (const [seq, id] of Object.entries(state.applied)) {
        appliedWindow.set(Number(seq), id)
        appliedIds.add(id)
      }
    },

    reset() {
      appliedSeq = 0
      appliedEpoch = 0
      myEpoch = null
      maxObservedSeq = 0
      myIssuedSeq = 0
      appliedWindow.clear()
      appliedIds.clear()
      seenAddedIds.clear()
      processing.clear()
    },

    state() {
      const applied: Record<number, RequestEnvelope['id']> = {}
      for (const [seq, id] of appliedWindow) {
        applied[seq] = id
      }

      return { epoch: myEpoch ?? appliedEpoch, appliedSeq, applied }
    },

    appliedSeq() {
      return appliedSeq
    },

    maxSeenSeq() {
      return Math.max(maxObservedSeq, myIssuedSeq)
    },

    observe(stamp) {
      if (stamp.epoch !== undefined) {
        maxSeenEpoch = Math.max(maxSeenEpoch, stamp.epoch)
        if (!stamp.own) {
          maxForeignEpoch = Math.max(maxForeignEpoch, stamp.epoch)
        }
      }
      if (stamp.seq !== undefined) {
        maxObservedSeq = Math.max(maxObservedSeq, stamp.seq)
      }
    },

    beginHosting() {
      // 自分より新しい世代を観測していたら、その世代を跨いで自分の世代を進める。
      // 初回昇格・migration 直後・dual-host 窓からの復帰がすべてこの 1 行に畳まれる
      // 同じ epoch を跨ぐのは、他の host が使ったときだけ (dual-host 窓の衝突)。
      // 自分の裁定の観測で進めると、host が替わらなくても裁定ごとに世代が増える
      if (
        myEpoch === null ||
        myEpoch < maxSeenEpoch ||
        myEpoch <= maxForeignEpoch ||
        myEpoch < maxFenceEpoch
      ) {
        myEpoch = Math.max(maxSeenEpoch, maxFenceEpoch) + 1
      }

      return myEpoch
    },

    observeFence(epoch) {
      maxFenceEpoch = Math.max(maxFenceEpoch, epoch)
    },

    endHosting() {
      if (myEpoch !== null) {
        maxSeenEpoch = Math.max(maxSeenEpoch, myEpoch)
        myEpoch = null
      }
    },

    issueSeq() {
      if (myIssuedSeq > appliedSeq) {
        // 直列裁定の前提: 発行済みが未適用のうちは次を発行しない (呼び出し側バグ)
        throw new Error(
          `issueSeq called with pending issue (applied=${String(appliedSeq)}, issued=${String(myIssuedSeq)})`,
        )
      }

      myIssuedSeq = appliedSeq + 1
      return myIssuedSeq
    },

    hasPendingIssue() {
      return myIssuedSeq > appliedSeq
    },

    retractIssue(seq) {
      // 自分の発行だけを畳む。観測済み seq (gap の証拠) は残す
      if (myIssuedSeq === seq) {
        myIssuedSeq = appliedSeq
      }
    },

    hostingEpoch() {
      return myEpoch
    },

    stateWith(seq, id) {
      const applied: Record<number, RequestEnvelope['id']> = {}
      for (const [windowSeq, windowId] of appliedWindow) {
        if (windowSeq > seq - APPLIED_WINDOW_SIZE) {
          applied[windowSeq] = windowId
        }
      }
      applied[seq] = id

      return {
        epoch: myEpoch ?? appliedEpoch,
        appliedSeq: Math.max(appliedSeq, seq),
        applied,
      }
    },

    isApplied(id) {
      return appliedIds.has(id)
    },

    shouldWait(seq) {
      return seq > appliedSeq + 1
    },

    isStale(seq) {
      return seq <= appliedSeq
    },

    isBeyondWindow(seq) {
      return seq <= appliedSeq - APPLIED_WINDOW_SIZE
    },

    markApplied(seq, id, epoch) {
      appliedSeq = Math.max(appliedSeq, seq)
      appliedEpoch = Math.max(appliedEpoch, epoch ?? 0)
      appliedWindow.set(seq, id)
      appliedIds.add(id)
      trimWindow()
    },

    acceptAdded(id) {
      if (seenAddedIds.has(id)) {
        return false
      }

      seenAddedIds.add(id)
      return true
    },

    resetAddedGuard() {
      seenAddedIds.clear()
    },

    isProcessing(id) {
      return processing.has(id)
    },

    beginProcessing(id) {
      processing.add(id)
    },

    endProcessing(id) {
      processing.delete(id)
    },
  }
}
