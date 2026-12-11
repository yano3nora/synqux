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
 * - ballot: 裁定の試行ごとに進む番号 (fencing)。host の任期の番号ではない。
 *   host が替わらなくても進む。host の交代は responsedBy の変化で読む
 * - 直近適用窓 (seq → request id): restore 後に「過去の正史」と「dual-host の
 *   敗者 (再裁定待ち)」を区別するための有限記録
 */

/** snapshot 封筒へ載せる直近適用窓のサイズ。敗者救済が届く範囲でもある */
export const APPLIED_WINDOW_SIZE = 200

export type OrderingState = {
  ballot: number
  appliedSeq: number
  /** 直近 APPLIED_WINDOW_SIZE 件の { seq: requestId } */
  applied: Record<number, RequestEnvelope['id']>
}

export type Ordering = {
  /**
   * snapshot の正史へ復元する (TASK-260719):
   * - appliedSeq / appliedWindow / appliedIds: snapshot で完全置換
   * - maxSeenBallot: fencing を後退させないよう観測最大を維持
   * - myBallot: beginHosting の番号、myIssuedSeq / maxObservedSeq: 発行高水位・観測最大として維持
   * - seenAddedIds: 再購読の責務、processing: 同期的処理ガードとして維持
   */
  restore(state: OrderingState): void

  /**
   * 新規 session の起点として順序状態を初期化する (subscribe の seedSynced 用)。
   * restore が同一購読中の snapshot 回復用に維持する transient 群
   * (seenAddedIds / myIssuedSeq / maxObservedSeq / myBallot / processing) も含めて初期値へ戻す —
   * 引き継ぐと synced 復帰時の backlog replay が added guard で破棄されたり、
   * 発行高水位の残留 (hasPendingIssue) で host 裁定が詰まる。
   * maxSeenBallot だけは維持する (fencing を後退させない)
   */
  reset(): void

  /** snapshot 封筒へ永続化する状態 */
  state(): OrderingState

  appliedSeq(): number

  /** 観測済み最大 seq と自分の発行高水位の max (gap 検知・購読 barrier の目標)。ADR-0029 */
  maxSeenSeq(): number

  /** 受信 envelope の裁定印を報告する (ballot/seq の観測最大値の追跡) */
  observe(stamp: { ballot?: number; seq?: number }): void

  /**
   * host として裁定を始める。観測済み最大 ballot を跨ぐ番号を確定して返す
   * (すでに自 ballot が最大なら維持)。自分の裁定の封筒も観測に入るので、
   * 裁定が保存されるたびに次の ballot は進む。transport に原子カウンタは要求しない —
   * 衝突時の決定性は responsedBy tiebreak が担う (ADR-0002 Decision 2)
   */
  beginHosting(): number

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

  /**
   * 次の裁定で、必ず新しい ballot を取らせる。送信を放棄した裁定をやり直すときに使う。
   * 放棄した response は、ack が失われただけで保存済みのことがある。同じ
   * (ballot, seq) でやり直すと、CAS が再送とみなして保存済みの裁定を上書きする。
   * ballot を変えれば CAS は棄却し、保存済みの裁定が read-back で採用される
   */
  renewBallot(): void

  /**
   * session の終了時に、未適用の発行を捨てる。次の裁定では新しい ballot を取らせる。
   * 裁定 fork は、session が替わると送信を放棄し、ordering に触らない。ここで
   * 捨てないと、発行が次の session に残り、host の裁定が止まる
   */
  abandonIssue(): void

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
  markApplied(seq: number, id: RequestEnvelope['id']): void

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
  let myBallot: number | null = null
  let maxSeenBallot = 0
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

  const renewBallot = (): void => {
    if (myBallot !== null) {
      maxSeenBallot = Math.max(maxSeenBallot, myBallot)
      myBallot = null
    }
  }

  return {
    /**
     * snapshot の正史へ復元する (TASK-260719):
     * - appliedSeq / appliedWindow / appliedIds: snapshot で完全置換
     * - maxSeenBallot: fencing を後退させないよう観測最大を維持
     * - myBallot: beginHosting の番号、myIssuedSeq / maxObservedSeq: 発行高水位・観測最大として維持
     * - seenAddedIds: 再購読の責務、processing: 同期的処理ガードとして維持
     */
    restore(state) {
      appliedSeq = state.appliedSeq
      maxSeenBallot = Math.max(maxSeenBallot, state.ballot)
      appliedWindow.clear()
      appliedIds.clear()

      for (const [seq, id] of Object.entries(state.applied)) {
        appliedWindow.set(Number(seq), id)
        appliedIds.add(id)
      }
    },

    reset() {
      appliedSeq = 0
      myBallot = null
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

      return { ballot: myBallot ?? maxSeenBallot, appliedSeq, applied }
    },

    appliedSeq() {
      return appliedSeq
    },

    maxSeenSeq() {
      return Math.max(maxObservedSeq, myIssuedSeq)
    },

    observe(stamp) {
      if (stamp.ballot !== undefined) {
        maxSeenBallot = Math.max(maxSeenBallot, stamp.ballot)
      }
      if (stamp.seq !== undefined) {
        maxObservedSeq = Math.max(maxObservedSeq, stamp.seq)
      }
    },

    beginHosting() {
      // 自分の ballot 以上を観測していたら、それを跨いで自分の ballot を進める。
      // 初回昇格・migration 直後・dual-host 窓からの復帰がすべてこの 1 行に畳まれる
      if (myBallot === null || myBallot <= maxSeenBallot) {
        myBallot = maxSeenBallot + 1
      }

      return myBallot
    },

    renewBallot,

    abandonIssue() {
      if (myIssuedSeq > appliedSeq) {
        myIssuedSeq = appliedSeq
        renewBallot()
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

    stateWith(seq, id) {
      const applied: Record<number, RequestEnvelope['id']> = {}
      for (const [windowSeq, windowId] of appliedWindow) {
        if (windowSeq > seq - APPLIED_WINDOW_SIZE) {
          applied[windowSeq] = windowId
        }
      }
      applied[seq] = id

      return {
        ballot: myBallot ?? maxSeenBallot,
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

    markApplied(seq, id) {
      appliedSeq = Math.max(appliedSeq, seq)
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
