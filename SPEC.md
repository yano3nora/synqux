# SPEC

synqux のドメインを書く。対象は、同期の仕組み、不変条件、用語、公開 API の境界である。
技術的なアーキテクチャと、この repo での作業の進め方は `AGENTS.md` に書く。
本文の `ADR-NNNN` は、設計の決定の番号である。`ADR` label の issue を、番号で検索する。

## 用語

- `request`
    - client の action を host へ判定依頼するための封筒。`requestedBy` / `result` と、裁定後は `(ballot, seq)` を持つ
- `response`
    - host による request への裁定。受理なら全端末が action を適用、拒否なら `result` の通知のみ
- `host`
    - 同期グループの単一権威。接続端末プールから決定的に導出され、離脱時は自動で移譲される (host migration)
- `seq` / `ballot`
    - host が裁定時に採番する適用順連番と、裁定の試行ごとに進む番号 (fencing)。ballot は host の任期の番号ではなく、host が替わらなくても進む。host の交代は `responsedBy` の変化で読む。封筒に焼かれた seq が「実際に適用された順序」の ground truth であり、「appliedSeq + 1 を適用する」線形化の基盤 (ADR-0002)
- `snapshot`
    - host が永続化する同期対象 state の全量コピー。途中参加・リロード時の restore 起点
- `transport`
    - 同期インフラの抽象。request の push / 変更購読 / snapshot 永続化を提供する

## Overview

端末間 synced state 同期基盤の仕様。仕組み・前提知識・既知の問題・設計ガイドラインをまとめる。core は transport 抽象にのみ依存し、Firebase Realtime Database は adapter 実装の 1 つ (`synqux/firebase`)。本文の firebase 表記は「最初の transport 実装」としての説明であり、仕組み自体は infra 非依存。

- 目的: 同期まわりの不具合調査・改修時に「どこまでが設計意図で、どこからがバグか」を即判断できる状態にする
- 詳細はコードとその周辺コメントを正とし、本書は「どこを読めばよいか」と「なぜ成り立つか」だけを示す

### 同期モデルの選定

採用しているのは Server / Client 方式のうち**クライアントホスト型 (リレーサーバ)**。専用サーバ型と比べてサーバの開発・保守運用コストを丸ごとカットでき、協力型・ターン制の少人数マルチプレイに向く。反面 host に負荷とロジックが集中するため、同期速度・平等性が重視されるリアルタイム対戦には不向き。

### Trust model

synqux は、consumer が認証・認可した**協調的な非敵対クライアント**間の同期を対象とする。改造クライアント、チート、transport データの直接改ざんに対する耐性は提供しない (ADR-0009)。書き込み権限を持つ端末は request / response / `(ballot, seq)` / snapshot / presence を偽造できるため、敵対クライアントを想定する用途では client-host 型を採用せず、信頼できるサーバで判定・採番・永続化すること。

ただし、room 外からの読み書きや情報漏えいを防ぐアクセス制御まで不要になるわけではない。Firebase Authentication、room membership に基づく Security Rules、group 終了時のデータ削除は consumer の責務とする。`demo/database.rules.json` の全 read/write 許可は emulator 専用であり、本番へ流用しない。


## 前提知識

各要素の一言概要と「だから何が成り立つか」。詳細は対応ファイルへ。

- **action の request 化** — `src/core/create-synqux.ts` (`actionRequestMiddleware`)
    - synced domain action を横取りして transport へ push し、ローカル適用を中断する。楽観更新をしない
    - → 画面に出る state は常に「同期済み state」であり、画面と判定 state の恒常的なズレが構造上起きない
- **host 決定ロジック** — `src/core/host.ts` (`deriveHostId`)
    - 全端末が共有する peer pool から「最新接続の dedicated、いなければ最新接続の player」を host とする純粋関数 (guest は昇格しない)。role は presence の mutable 属性で、`setRole` の変更配送により host は自動的に再導出される (ADR-0014)
    - 再接続時の presence 復元は初回の connected を維持するため、復帰だけで host 序列は変わらない (ADR-0006)
    - → 選挙プロトコルなしで全端末が同じ host に合意でき、host 離脱時も pool の変化だけで自動的に次の host が定まる (host migration)
- **host 生存監視 (liveness)** — `src/core/create-synqux.ts` (`startHostLivenessEngine`)、ADR-0016
    - host は `heartbeatIntervalMs` (既定 30s) ごとに presence の `lastSeenAt` をサーバ時刻で touch する。他端末は `staleThresholdMs` (既定 180s) を超えて沈黙した host を `demotePeer` で guest へ降格し、pool の変化として既存の host migration に合流させる (`deriveHostId` は純粋関数のまま)
    - 誤検知防御: observer は現在の host の観測開始から閾値経過まで判定しない (再昇格直後・途中参加直後の猶予)。demote 後に host 候補が残らない場合は降格しない (最悪でも現状維持)。降格された端末の復帰は consumer の `setRole` 判断
    - → tab freeze 等で「presence は生きているが host が沈黙する」停止 (ADR-0016 で実測再現) が、閾値経過で自動的に migration へ倒れる。`hostLiveness: false` で無効化できる
- **各端末の request 処理 fork** — `src/core/create-synqux.ts` (`requestListener`)
    - 全端末が request ごとに fork を持ち、「自分が host か」を監視し続ける。fork は request が適用されるまで生存し、dual-host 窓の敗者の再裁定も引き受ける (ADR-0002)。待機はイベント駆動 (state 変化の notify) で、ポーリングは安全網のみ
    - host は「未適用の裁定済み request が残る間」と「自分の appliedSeq が耐久化済み水位 (snapshot fence) より遅れている間」は裁定しない (直列裁定ゲート + catch-up barrier、ADR-0029)。水位は昇格直後に snapshot を読み直して確定し、fence 購読で最新に保つ。裁定の書き込みは観測済み response との CAS で、観測していない他 host の確定済み裁定は置換できず、棄却時は返された現在値を採用する。観測した裁定を敗者と判定した host は、その裁定を置換できる。降格を知らない旧 host もこれに当たる (既知トレードオフ「旧 host による正史の裁定の上書き」)
    - → host 不在・migration 中に届いた request も、誰かが host に昇格した時点で処理される。キュー処理のような排他制御を分散環境で実現している
- **順序保証 (host 採番 seq)** — `src/core/ordering.ts`, `src/core/create-synqux.ts` (`responseListener`)
    - transport のイベント順序も request id (端末時計) も信頼せず、host が裁定時に連番 `(ballot, seq)` を封筒へ焼き込む。全端末は「appliedSeq + 1 の seq を適用する」規則で適用順を線形化する。同一 seq の衝突 (dual-host 窓) は (ballot 降順, responsedBy 辞書順降順) の決定的 tiebreak で全端末が同じ勝者に合意する
    - **ballot の意味**: ballot は、裁定の試行ごとに進む番号である。host は、自分の ballot が観測した最大以下なら「観測した最大 + 1」を取る。自分の裁定が保存されると自分も観測するので、次の裁定で進む。host の任期の番号ではないので、host が替わらなくても進む
        - host の交代は、`responsedBy` の変化で読む
        - 役割は 3 つである。同じ seq の勝者の決定、負けた request の再裁定の判定、snapshot の巻き戻しの防止
        - ADR-0033 までの ADR は、この番号を旧名の `epoch` で書いている
    - **任期の境界**: host は、裁定した任期が続いているときだけ respond を送る
        - 再送の待機中や ack 待ち中に降格を観測したら、凍結済みの response を送らずに捨てる。request は、その時点の host が裁定し直す
        - 送信を放棄した裁定をやり直すときは、新しい ballot を取る。理由: 放棄した response は、ack が失われただけで保存済みのことがある。同じ `(ballot, seq)` でやり直すと、CAS が再送とみなして保存済みの裁定を上書きする
        - seq の発行の取り消しは、その seq が現在の発行と同じときだけ行う。理由: 前の任期の respond が遅れて棄却されても、新しい任期の発行を取り消さない
        - 裁定 fork は、起動した session に属する。session が終わると、次に裁定へ進む前に終わる。次の session は、購読で request を受け取り直して、新しい fork を起動する。理由: teardown は session を消した後で store を片づけるので、その間の store はまだ host に見える。前の session の respond が結果を返さなくても、次の session の裁定を止めない
        - 昇格の後の水位の読み直しは、始めた任期が続いているときだけ完了扱いにする。理由: 降格と再昇格をまたいで届いた応答は、前の任期の時点の snapshot である
        - core は、送信の前にだけ任期を確かめる。送った後の書き込みは止めない。adapter の内部の再試行も同じである。降格の後に保存された裁定は、tiebreak、再裁定、restore が収束させる
        - session の終了も任期の終わりである。host は未適用の seq の発行を捨て、次の裁定で新しい ballot を取る。理由: 裁定 fork は session が替わると送信を放棄するので、発行を残すと次の session の裁定が止まる
        - session の開始では、request の added の重複判定を初期化する。理由: 前の session で受け取った未適用の request を、次の session の購読で受け取り直す
    - → 到着順がバラついても全端末の適用順は host 基準で一致する。封筒に焼かれた seq 自体が「実際に適用された順序」の ground truth (requests export を seq 順に並べれば適用列が復元できる)
- **reducer の作り方 (validation = result)** — `src/core/results.ts` (`withDefaultResult` / `withErrorResult` / `generateResult`)
    - reducer は logic validation に失敗したら state を変えず `state.result` に error を積む。host は `rootReducer` を試し実行し、`selectSynced(next).result.type` (`error` / `success`) で request の受理・拒否を判定する
    - synced domain action の直前には、その action 自身の default success result を毎回生成する (ADR-0013)。reducer が result を明示しない silent success も success stamp が残り、過去の error / success は今回の裁定に影響しない。`createSynquxRootReducer` は自動で行い、primitive 方式は `withDefaultResult` を synced reducer の前段で呼ぶ
    - dev の決定性検出網は host の試し実行後の synced と実適用後の synced を比較し、不一致時は最初に分岐した path と expected / actual 値を出力する。`synquxRestored` による全量置換時と unsubscribe 時は、古い state を土台に控えた expected を破棄する
    - → 成否判定器は reducer ただ一つ。host / client / 同期なし (standalone) でロジックが分岐せず、reducer さえ堅牢なら同期しても壊れない
- **snapshot と restore** — `src/core/snapshot.ts`, `src/core/create-synqux.ts` (`subscribe` / `persistSnapshot`)
    - host は request を 1 件処理するたびに synced state 全体を canonical JSON の封筒で永続化する (封筒には順序状態 = ballot / appliedSeq / 直近適用窓も載る)。ack 後、適用窓の外 (`seq < appliedSeq - 200`) を fire-and-forget で prune する (ADR-0005)。復帰端末は snapshot を復元してから残存 requests を全量購読し、適用済み分は seq で破棄して追いつく
    - **保存の間引き** (ADR-0030): `createSynqux({ snapshot: { throttleMs, flushOn } })` で保存を window 内 1 回へ間引ける (既定は間引かない)。snapshot と respond は同じ socket を FIFO で流れるため、snapshot が大きく裁定が頻繁な group では host の上りに snapshot が積み上がり、respond が後ろに並んで全端末の反映が遅れる。間引きは「保存 + 後処理 (watermark / prune)」を 1 run として leading + trailing で行い、後処理は commit した run の orderingState でのみ走る。unsubscribe は保留分を flush してから切断する。有効化の判断は inspections (下記) で行う
    - **host の遅延の通知**: host は respond の ack 待ち時間を `ackMs` として測る。区間は、respond の最初の送信から commit の ack までである
        - host は health timer で、直近 10 秒の `ackMs` の最大値を 1 秒ごとに見る。ack を待っている respond の経過時間も含める
        - `ackMs` と 10 秒の窓は、単調時計で測る。端末時計の変更の影響を受けない
        - 最大値が `slowThresholdMs` を超えたら、host は presence の `slow` を true にする。既定は 1000ms である。書くのは切り替わったときだけである
        - 全端末は `selectIsHostSlow` で、現在の host の `slow` を読む。警告の文言と表示は consumer が作る
        - 判定は host かどうかで分けない。host でなくなった端末も、自分で `slow` を false へ戻す
        - false へ戻るのは、最後の遅い ack から約 10 秒後の判定である。presence の配送の時間が、その後に加わる
        - 降格を観測した端末は、ack を待っている respond をすべて計測から外す。遅れて届いた ack は、判定の値に戻さない
        - `slow` の書き込みも host の上りを通る。警告は遅延と同じだけ遅れて届く
        - `slow` だけの peer の変更では、host は checkpoint を再評価しない。理由: 上りが詰まっている host が、snapshot の保存を増やす
    - **裁定到達の調査記録 (inspections)**: host は、`ackMs` が `slowThresholdMs` を超えた裁定だけを `transport.inspectResponse` で残す。契約 19 である
        - 記録は `{ requested, responsedBy, ballot, seq, snapshotBytes, ackMs }` で、adapter が `responsed` をサーバ採番で付ける
        - 正常な裁定は残さない。理由: 遅い裁定が大量の記録に埋もれる
        - 既定は on で、`inspections: false` で omit する。correctness には使わない
    - snapshot 保存は `(ballot, appliedSeq)` の辞書順 fence で原子的に条件書き込みし、旧 host の遅延書き込みを棄却して保存地点の単調性を保証する (ADR-0011)
    - restore は ordering の適用窓・適用済み id 集合を snapshot の内容で完全置換し、残存する未適用の裁定済み envelope を再評価する
    - subscribe 初期化は transactional に行う。途中失敗時は開始済みの presence・購読・Redux session を逆順に cleanup して元の error を rethrow し、同じ instance で再 subscribe できる状態へ戻す。並行初期化は最初の await 前に拒否する
    - **初回購読 barrier** (ADR-0021 Decision 1): transport の初回一括配送完了 (`onReady`、契約 12) と backlog の適用完了を有界に待ってから `'live'` へ遷移し、automations / host-liveness もその後に起動する。live の意味論は「barrier までに観測した裁定列を適用済み」(耐久化済み・正史確定までは主張しない)。onReady 未対応 adapter は timeout で従来挙動へ縮退する
    - **snapshot checkpoint** (ADR-0021 Decision 4): 「裁定時に persist」だけでは host が persist 前に死ぬと誰も snapshot を進める者がいないため、barrier 通過後の host は「自分の local fence が耐久化済み fence を辞書順で追い越しているとき」(barrier 通過時・replay 適用直後・peer 変化 = host 昇格観測時に評価) に checkpoint として persistSnapshot を試みる。失敗は有限回 backoff retry で諦める best-effort
    - → 途中参加・リロード・host migration をまたいでも状態と順序保証が継続し、requests の保存量はセッション長に比例しない

## 同期の仕組み

クライアントホスト型を Redux × transport で実現する。redux store は「synqux 内部 slice (`state.synqux` = 接続端末の管理と受信 request の置き場)」と「consumer の synced slice (同期対象状態)」に分かれ、peers と requests を transport と同期させる。action 1 件が適用されるまでの流れは、後述のシーケンスの通り。


```txt
client                      firebase                     host
  |  game action dispatch      |                           |
  |--(actionRequestMiddleware)-|                           |
  |  ※ローカル適用せず中断        |                           |
  |        createRequest ----->|                           |
  |                            |--- child_added ---------->|
  |                            |     (requestListenerMiddleware)
  |                            |     rootReducer で成否判定    |
  |                            |<-- respondRequest ---------|  result/(ballot,seq)/responsedBy 付与
  |                            |<-- updateGameState --------|  snapshot 永続化
  |<-- child_changed ----------|                           |
  |  (responseListenerMiddleware)                          |
  |  request.action を dispatch = ここで初めて全端末に適用       |
```

### 不変条件 (これが破れたらバグ)

1. game state を書き換える action は、必ず request → response → dispatch の経路を通る (`meta.requestedBy` 付与済み action のみ素通し)。response 後の action には envelope と同じ `responsedBy / responsed / ballot / seq` を載せ、host の試し実行にも同値を注入する
2. 各 request は全端末で**高々 1 回**適用される
3. 適用順序は全端末で host の採番した seq 順に一致する
4. snapshot 封筒の `ordering` (appliedSeq / 直近適用窓) はその時点の適用履歴と一致する

### 設計上の割り切り

- **dual-host 窓での適用列の一時分岐はあり得る** (ADR-0002)。fencing (ballot) の役割は分岐の防止ではなく「収束先の決定」であり、完全防止は consensus を要するためクライアントホスト型の割り切りとする。分岐の実害は敗者再裁定と冪等 action 設計で吸収する
- **push 失敗・切断による取りこぼしは依然あり得る**ため「タイマー等で 1 度しか発火しない action」は禁止。state 監視で retry するか、ユーザ操作で dispatch させる作りにする (v1 の「遅延 request の意図的ドロップ」は seq 化で消滅したが、この一般則は残る)
- **log 専用の error result (`result.type === 'error' && message なし`) の request は dispatch せず `console.error` へ流す** (連打・遅延で弾かれた操作の通知はノイズのため)。result の通知チャネルは message (UI 表示、表示は consumer 責務) と log (console 出力、synqux が targets 準拠で出力) の 2 系統 (ADR-0008)

### tutorial (local 分岐 session)

tutorial は instance の `synqux.unsubscribe()` で現在の購読を破棄してから、`synqux.subscribe({ mode: 'standalone', localSnapshots: false })` で独立 session として開始する (ADR-0019)。再現テスト: `src/core/session-mode.test.ts` / `src/core/instance-unsubscribe.test.ts`

- standalone session は group に presence 登録せず、request の送受信・host 責務・transport snapshot の read/write を行わない。一方、local snapshot は既定で read/write し、この tutorial のように `localSnapshots: false` を指定した session でだけ無効になる。synced action は local に即時適用される
- 切替中は phase が `live → idle → subscribing → live` と遷移する。この窓で synced action を dispatch しないことは consumer の tutorial 開始・終了 thunk の責務
- tutorial 終了時は standalone session を `synqux.unsubscribe()` し、通常の `synqux.subscribe()` を再実行する。synced snapshot が local 分岐 state を全量置換し、正史へ復帰する
- local 分岐 state の正史へのマージは提供しない。host 採番 seq による単一の適用列と両立しないため

## 既知の問題

### 対策済み (実装内で吸収している)

| 問題 | 対策 | 場所 |
| --- | --- | --- |
| transport のイベント順序 (added の到着順) が信頼できない | host 採番の seq に全端末が追従 (ADR-0002) | `src/core/create-synqux.ts` / `src/core/ordering.ts` |
| added の重複配送 (遅延後に重複) | 同一 request id の added を `acceptAdded` ガードで破棄 | `src/core/ordering.ts` / 受信ルーティング |
| restore 時に裁定済み request が added で届く | changed 相当として振り分け | `src/core/create-synqux.ts` (受信ルーティング) |
| dual-host 窓で異なる request が同一 seq を得る | (ballot 降順, responsedBy 辞書順降順) の決定的 tiebreak + 敗者は host が新 seq で再裁定 | `src/core/create-synqux.ts`、再現テスト: `src/core/characterization.test.ts` |
| ① 順序記録の二重記録 (v1 の revisions 二重追記): host の response ack 遅延時に記録が競合する | snapshot へ載せる順序状態を ack await の**前**に評価固定 (Phase 1 で修正、seq 版でも継続) | `src/core/create-synqux.ts` (host 裁定 fork)、再現テスト: `src/core/characterization.test.ts` |
| ② clock skew による request の取りこぼし (v1 の isDelayed ドロップ) | **seq 化で機構ごと根絶** (Phase 3 / ADR-0002)。順序が request id と無関係になり、遅配 request は次の seq を貰って普通に適用される | 反転テスト: `src/core/characterization.test.ts` |
| ①′ responseListener の二重 dispatch 窓: check-then-act (isApplied チェック → dispatch → await → markApplied) の窓に同一 changed の同時二重配送が入ると二重適用され、**非冪等 action が静かに壊れる** | dispatch 直前に同期的な処理中ガード (`ordering.beginProcessing`) を立て、markApplied 後 finally で解放 (synqux Phase 1 で修正)。失敗時は解放して再配送での retry 余地を残す | `src/core/create-synqux.ts` (responseListener) / `src/core/ordering.ts`、再現テスト: `src/core/characterization.test.ts` |
| response 永久欠落 / dual-host 早期適用による seq gap | sync health で検知し、requests 再購読 → snapshot restore を 1 巡。失敗時だけ unrecoverable を通知 (ADR-0004) | `src/core/create-synqux.ts`、再現テスト: `src/core/recovery.test.ts` |
| 敗者を先に適用した端末に gap が出ない分岐。敗者が再裁定されないまま直近適用窓から外れると、seq は進まず sync health は `ok` のままになる | 適用済みの seq に未適用の裁定が残る状態を「解決しない衝突」として記録する。`stallAfterMs` を超えて残るか、窓から外れたら、snapshot で照合する。裁定印ではどちらが正史かを決められない。snapshot が自端末と同じ地点で同じ synced なら、自端末は健全で、何もしない。違えば snapshot restore する | `src/core/create-synqux.ts` (`takeRivalCheck`)、再現テスト: `src/core/recovery.test.ts` / `src/core/host-partition.test.ts` (遮断からの復帰で書き込みの結果が先に届く順序。snapshot の間引きの有無で結果は変わらない) |
| respondRequest の失敗 / ack 喪失・saveSnapshot の失敗 | response 封筒を裁定時に凍結し ack まで同一内容を再送。snapshot 失敗は log のみで prune をスキップし、確定済み response を上書きしない (ADR-0010) | `src/core/create-synqux.ts` (`spawnHostFork`)、再現テスト: `src/core/host-adjudication.test.ts` |
| 適用が遅れた端末 (裁定 changed が未着) の host 昇格による確定済み response の上書き・使用済み seq の再発行 | `respondRequest` を観測済み response との CAS (契約 18) にして置換を storage で拒否し、棄却時は返された現在値で追いつく (read-back)。昇格した host は耐久化済み水位に追いつくまで裁定しない (catch-up barrier)。水位は sync health の gap 証拠にも数える (ADR-0029) | `src/core/create-synqux.ts` (`spawnHostFork` / health) / transport adapter、再現テスト: `src/core/automations.test.ts` (多段依存チェーン) / `src/core/host-adjudication.test.ts` |
| 旧 host の遅延 saveSnapshot による保存済み snapshot の巻き戻し | `(ballot, appliedSeq)` 辞書順 fence の条件付き書き込みで棄却し、fenced-out 時は prune もスキップ (ADR-0011) | `src/core/create-synqux.ts` / transport adapter、再現テスト: `src/core/snapshot-fencing.test.ts` |
| requests の無限成長 | snapshot ack 後、既存仕様ですでに破棄対象となる適用窓の外だけを host が prune (ADR-0005) | `src/core/create-synqux.ts` / transport adapter、再現テスト: `src/core/retention.test.ts` |
| 購読の黙殺死 (permission denied 等で transport 購読が打ち切られても core が正常と誤認する) | transport 契約 8 の `onError` で検知し `unrecoverable` を提示。自動リトライせず unsubscribe → 再 subscribe の判断を consumer に委ねる (ADR-0012) | `src/core/create-synqux.ts` / transport adapter、再現テスト: `src/core/transport-failure.test.ts` |
| offline 起動で `subscribe()` が無期限ハングする | `subscribe` / transport `connect` の `signal?: AbortSignal` で consumer が中断できる (省略時は無期限待機 = 復帰時に無操作で接続)。abort は presence を残さず rollback (ADR-0012) | `src/core/create-synqux.ts` / `src/firebase/index.ts`、再現テスト: `src/core/transport-failure.test.ts` |
| host の tab freeze 等で「presence は生きているが裁定が止まる」(room 全体の停止) | host liveness heartbeat + observer demote (ADR-0016)。閾値超で沈黙した host を他端末が guest へ降格し、既存 migration で自動回復する | `src/core/create-synqux.ts` (`startHostLivenessEngine`) / transport adapter、再現テスト: `src/core/host-liveness.test.ts` |
| reset reload 無限ループ: reload する listener effect が snapshot 永続化を kill → stale snapshot からの再購読で reset envelope が再適用され、初回購読では live 遷移が一括配送より先のため listener が再発火 → reload が繰り返される | 4 防衛線 (ADR-0021): ①初回購読 barrier (backlog 適用完了後に live・engine 起動)、②既裁定のまま added で届いた envelope の適用を replay と印し listener を発火しない (これが正、phase ゲートは防衛線)、③`fire: 'persisted'` (effect 実行を耐久化水位まで遅延)、④host の snapshot checkpoint | `src/core/create-synqux.ts` / transport adapter (契約 3 強化・12・13)、再現テスト: `src/core/replay-suppression.test.ts` / `src/core/subscribe-barrier.test.ts` / `src/core/persisted-fire.test.ts` / `src/core/checkpoint.test.ts` |

### 既知トレードオフ (仕様として明文化)

- **dual-host 窓の一時分岐**: presence 遅延で 2 端末が host を自認した窓 (host は最新接続端末のため、新規参加のたびに短時間開く) で、異なる request が同一 seq を得ることがある。窓は概ね「相手 host の snapshot が耐久化される前」に狭まる (catch-up barrier は best-effort、ADR-0029)。同一 request への同時応答は先勝ちで、後手は保存済み裁定を採用する (契約 18)。正史 (host + snapshot + 封筒の seq) は一本道で壊れず (封筒の seq は「旧 host による正史の裁定の上書き」の項が例外)、未適用の端末は決定的 tiebreak で同じ勝者に合意し、敗者は再裁定で救済される。ただし**勝者到着前に敗者を適用してしまった端末**は、勝者を適用する機会を失い、敗者の再裁定 seq も適用済み扱いで破棄して stall する。この端末が host に昇格すると直列裁定ゲートにより群全体の裁定も止まる。sync health の snapshot restore は ordering を正史で完全置換して裁定済み envelope を再評価するため、再裁定 seq が restore snapshot より先にある場合も正史へ追いつき、群の裁定を再開する (再現: `src/core/recovery.test.ts`)
- **敗者救済の範囲は直近適用窓 (200 件) まで**: 窓より古い敗者は正史との区別記録がなく、適用済み扱いで破棄される (v1 は敗者救済ゼロだったため純増の改善)
- **snapshot 間引きの代償** (ADR-0030): `snapshot.throttleMs` を有効にすると、`fire: 'persisted'` の listener は window 分遅れて発火し (drop 上限 30s の半分未満に制限)、dual-host 窓は耐久化の遅れぶん伸びる。復帰時の再適用量も増えるが、retention は snapshot の ack 後にしか prune しないため復元不能にはならない。既定で間引かないのはこのため
- **gap が出ない分岐の検知は、衝突の裁定が直近適用窓の内側で届くことに依存する**: 敗者を先に適用した端末は、同じ seq の正史の裁定を窓の内側で受け取って初めて衝突を記録する。窓の外で初めて届いた裁定は、記録せずに捨てる。snapshot が自端末より古い間は判定できないので、`stallAfterMs` の間隔で 3 回まで試し直す。それでも判定できない分岐は、次の restore まで残る
- **旧 host による正史の裁定の上書き**: 通信の遮断から復帰した旧 host は、降格を知る前に、正史の裁定を敗者と判定して裁定し直すことがある。条件は、旧 host の書き込みの結果が、溜まった配送より先に届くことである。防がない。理由: 端末の側の確認は、確かめてから書くまでに状況が変わる。storage の側で host を判定するには、サーバーを持たない方式を越える変更が要る
    - 保存された封筒は、正史の seq が欠け、同じ seq が 2 つ残る。封筒の seq は、この窓では適用順の正にならない。**収束先を決めるのは snapshot である**
    - 正史の snapshot が保存済みなら、全端末が正史へ収束する。旧 host は sync health の回復で戻り、後から参加した端末は初回購読の完了時点で正史にいる
    - 正史の snapshot が遅れていると、旧 host の分岐した state が先に snapshot として保存される。保存は「今より先の地点」だけを条件にするためである。旧 host と、その snapshot から始めた端末は、`unrecoverable` になる。正史の端末は巻き戻らない
    - `unrecoverable` の端末は、正史の snapshot が保存された後のリロードで収束する。それより前のリロードは、同じ結果を繰り返す。snapshot の間引きと host の上りの遅れは、この窓を広げる
    - 再現テスト: `src/core/host-partition.test.ts`
- **回復不能な seq gap はリロードが必要**: 配送欠落は requests 再購読、dual-host 早期適用は snapshot restore で自動回復する (ADR-0004)。各段階は 1 gap エピソードにつき 1 回だけで、snapshot が無い・自端末以下など 1 巡で戻れない場合は `unrecoverable` となる。この場合だけ consumer がリロードを案内する。遅着で gap が自然解消すれば `unrecoverable` からも `ok` へ戻る

NOTE: `markApplied` を dispatch **前**へ前倒しする案は不可 (dispatch 失敗時にその seq が永久欠番となり全端末が停止する)。dispatch 直後 (同期) に行うのが正しい位置 — これにより「entity は消えたが appliedSeq が進んでいない」観測窓も消える。①′の処理中ガードは seq 待機ループの途中で立ててはいけない (待機中に fork が死ぬと誰もその request を処理できなくなる)。

## engine 状態の所有権

`createSynqux` の engine 状態は寿命の異なる 3 種に分類され、**どの分類に属するかを決めずに状態を追加してはならない**。分類が曖昧なまま instance に置いて手動リセットで凌ぐ方式は、「リセット振り付けの書き忘れ」という同型バグを繰り返し生んだ (ADR-0021 Implementation Notes の 3 件が実例)。session 寿命の状態は `SessionSyncState` (session オブジェクトが所有) に置く。session を跨いで生き残る非同期 task の扱いは 2 通りで、どちらかを明示的に選ぶ:

- **session に束縛される task** (checkpoint / host 裁定の後処理 / persisted watermark 反映): 開始時に session を捕捉し、**自分が捕捉した session の syncState にしか触れない**。session が替わっていたら書き込みを放棄する
- **request に束縛される worker** (responseListener の適用 fork): entity (`state.synqux.requests`) を所有する**現在の** session の syncState を適用時点で読むのが正 — 同一 group の再購読で残存 fork が新 session の配送を代行しても、印 (replay) と決定性控えは「その配送」を記述するものなので意味論が一致する。**session 不在 (teardown の逆順 cleanup で session は消えたが entities / phase の破棄が済んでいない微小窓を含む) では適用せず退場する** — session なしで適用すると replay 印なしの配送になり、抑止すべき listener が発火し得るため

| 分類 | 寿命・リセット | 現在の該当 (create-synqux.ts) |
| --- | --- | --- |
| **instance 寿命** | `createSynqux()` から破棄まで。リセットしない | `waker` / `hostForkActive` (裁定 fork の登録。session の世代の番号を持ち、世代が違えば次の fork を起動する) / `sessionGeneration` / `hashSequence` / `lastNotifiedPhase` (phase 通知 dedup) / `session` 参照・`subscribing`・`teardownInFlight` (subscribe 排他) / `evaluateAutomationsAfterApply` (session 開始時に差し替え) |
| **group 進行** | session を**跨いで持ち越す** (`ordering` は snapshot restore で置換、`lastPrunedBeforeSeq` は単調に持ち越すのみ) | `ordering` (appliedSeq / ballot / 適用窓 / added dedup) / `lastPrunedBeforeSeq`。同一 group への再 subscribe で「どこまで適用済みか」を保持するために必須 — この持ち越しゆえに**同一 instance の別 groupId 再 subscribe は非サポート** (subscribe の JSDoc、checkpoint は `observedSyncEvidence` ガードで書き込み事故だけを防ぐ) |
| **session 寿命** | `SubscriptionSession.syncState` が所有し、session 破棄と同時に不可達 | `SessionSyncState`: replay 印 / barrier 通過フラグ / 同期証拠 / persisted watermark / persisted effect queue (timer だけ teardown で資源解放) / standalone persisted queue / checkpoint 走行中フラグ / 決定性検出の試し実行控え |

判定基準: 「次の session に持ち越すと嘘になる情報」は session 寿命 (再導出可能なキャッシュ・配送経路の印・in-flight ガード)。「持ち越さないと二重適用・再送を起こす情報」は group 進行。「どちらでもない機構部品」だけが instance 寿命。

## 設計ガイドライン

同期基盤の性質から導かれる、game action / reducer 設計のルール。

1. **action の repeat contract を自覚的に選ぶ** (ADR-0007): デフォルトは現在値に依存しない **set 型** (`toggle` ではなく `set({ key, value })`) とする。1 回しか実行できない操作は、2 回目を reducer の validation で拒否する **execute-once 型** にする。チャット投稿などの **無限実行型** も正当だが、同一 request の二重適用は機構が防ぐ一方、再クリック・retry による「同じ意図の別 request」は識別できない。実害があれば payload の一意 key で execute-once 化し、なければ UI debounce または繰り返しを許容する。CI では `synqux/testing` の mode 宣言つき table に全 action を載せ、set 型は `'idempotent'`、execute-once 型は `'rejects-repeat'`、無限実行型は `'repeatable'` の契約を検査する
2. **1 度しか発火しない自動 dispatch を作らない**: 取りこぼし前提の基盤のため、state 監視 + retry かユーザ操作起点にする。非ユーザー起点の発火 (状態 watcher / タイマー) は consumer の useEffect 手書きではなく **automations (ADR-0015) で書く** — host だけが synced state + サーバ時刻の述語を評価し、「適用されたら述語が false に戻る」自己終了契約のもとで retry まで engine が引き受ける
3. **判定系 action は入力のスナップショットを result / log に残す**: 「現在 state を見て判定する」action は、判定時点の入力を記録しておくと replay 再現なしで調査が終わる
4. **validation は reducer に集約し、`withErrorResult` で表現する**: middleware や UI 側に成否判定を分散させない。reducer が唯一の判定器であることが同期の前提
   - **拒否条件は `validate`、適用は `mutate` に書く** (ADR-0031): case 定義の `{ validate?, mutate, prepare? }` 記法で、拒否を返す `validate` を reducer の外から呼べる形にする。synced の拒否は `withErrorResult` の option と同じ `{ message?, log? }` で、`string` は `{ log }` の短縮形。UI は `creator.validate(state, payload)` で disabled にし、bot は同じ関数で候補を絞る。条件を UI へ写さない。validate 記法の `mutate` が `withErrorResult` を返すのは実装ミス。理由: `validate` を通った request が reducer で拒否されると、bot は競合と区別できない
   - **時刻に依存する拒否は `meta.dispatched` で書き、meta が無いときは通す**: UI やテストの事前判定は meta を渡さない。`validate` は「`meta` が undefined なら時刻の条件を評価しない」と書く。host の裁定と automations の発行前判定は meta を渡す
   - **synced の `validate` が見るのは case reducer と同じ state**: root は見えない (決定性)。local の `validate` は root を受け、store 経由では rootReducer が注入する。単体テストでは `createTestRootState` で root を付ける (無ければ throw)
5. **result は synced action ごとに再生成する** (ADR-0013): `createSynquxRootReducer` なら自動。primitive 方式では synced reducer の前段で `withDefaultResult` を必ず呼ぶ。これを省くと過去の error が次の request を誤って拒否する
6. **UI からの自動 dispatch を作らない** (ADR-0015): ユーザー起点操作は即時 dispatch し、付随効果は reducer 内で同一 request として原子的に適用する (content へ action オブジェクトを埋め込んで UI の setTimeout で dispatch する形は、cleanup 漏れ・全端末 fan-out・複数 request 化の温床)。演出は state を読む render 制御のみで表現し、端末ローカルな演出タイマーをロジックのゲートにしない。表示と同時の自動実行が必要なら automations の汎用ルールで行う
7. **action への fire-and-forget な反応は listeners で書く** (ADR-0017 / ADR-0020): 外部通知・演出・記録は listeners に集約する。既定 scope は synced action のみで、local action も監視する rule は `scope: 'all'` を指定する。synqux middleware 後段の手書き listener や React hook での自作は、配置順序・restore replay の再送・host ゲート漏れの温床になるため禁止する。synced action に追従する local state は locals reducer の `extraReducers` で決定的に表現し、local action の dispatch を伴う反応だけは consumer の RTK listener に残す
8. **graceful でない effect は process を止めるな** (ADR-0021 Decision 5): スレッドを止める UI (alert / confirm) や navigation (location.reload) を含む effect は `fire: 'persisted'` の宣言を**必須**とし、rule 配列の最後に置き、「以後の進行が止まってよい終端イベント」(reset 等) に限る。`'applied'` のままだと effect が host の snapshot 永続化を kill し、リロード後の全量再配送と合わさって無限リロードを作る (既知の問題の同名行を参照)。`'persisted'` でも解決しないことも自覚する: alert は発火時点以降の裁定・適用・他 rule の effect を凍らせる。並走する他 rule の in-flight effect は reload に殺され得る。cross-device の同時到達も「必ず 1 回実行される」ことも保証されない (watermark 未達は有界時間で warn + drop)

## Trouble Shooting: 同期不具合の調査手順

requests / game state の export があれば、端末ログなしで大半を確定できる。

**retention 導入後に requests export だけで遡れるのは「snapshot + 直近適用窓」まで**。Firebase adapter は既定で prune 対象の封筒を `logs/{groupId}/requests` へ退避する (ADR-0033)。`logs/{groupId}/requests` と `requests/{groupId}` の export を seq 順に結合すれば、prune 後も全量 replay 調査ができる。`archivePrunedRequests: false` で物理削除にした場合は、発生直後に export を取得すること。0.22 以前から続く group は、退避を有効にしていた期間の封筒が `logs/{groupId}/{requestId}` にあるので、それも結合する。

1. **requests export と state export を取る** (`requests/{gameId}` と `games/{gameId}`。state は JSON 文字列として格納されている点に注意)
2. **まず requestedBy / responsedBy を見る**: 誰が操作し、誰が host だったか。複数プレイヤー交錯説・host migration の有無はここで数分で判定できる。`requested` と `responsed` (いずれも serverNow 基準、ADR-0008) の差で「依頼から裁定までの遅延」も export だけで確認できる。ただしこの `responsed` は host 側の裁定時刻で、**socket の待ちを含まない**。反映遅延の調査は次の inspections を使う
3. **封筒の `seq` を実適用順の正として使う**: push id 順や export の並びは信頼しない。seq 順で action を replay し、最終 state と一致するか確認する (一致すれば「記録された action が記録された順に 1 回ずつ適用された」ことが確定する)
4. **異常データの照合**: 同一 seq の複数 request (→dual-host 窓。ballot/responsedBy で勝者を判定)、responsedBy が無い request (→host 不在で滞留)、`result.type` を確認する
    - seq の欠けと、同じ seq の重なりが同時にあれば、旧 host が正史の裁定を上書きした可能性を調べる (既知トレードオフの同名の項)。同じ seq の 2 件の `responsedBy` と、その前後の host の交代を見る。このときは封筒の seq を適用順の正にしない。snapshot (`games/{gameId}`) を正とするが、正史の snapshot が遅れている間は、旧 host の分岐した state が保存されていることがある。fence の地点が封筒の最大 seq に届いているかを確かめる
5. **ユーザ報告と突き合わせる**: UI は controlled で楽観更新なしのため、「画面に見えていた state」=「その端末の同期済み state」。request の payload は「ユーザが物理的に操作した対象」そのものなので、操作列から意図を復元できる

### 反映遅延の調査: inspections の読み方 (ADR-0030)

「全員の反映が数秒遅れる」は host の上り帯域の症状である。画面では `selectIsHostSlow` が true になる。`logs/{groupId}/inspections` の export で確定する。

- host 自身の反映も、非 host と同じだけ遅れる。理由: host は respond の ack を受けてから裁定を適用する
- リロードした端末は最新接続として host になる。その端末だけが軽くなることはない
- 移植元は host が local write を即時に反映したので、「リロードした人だけ軽くなる」が起きた。synqux では起きない

出典: ADR-0029 Amendment

1. `logs/{groupId}/inspections` を export する。firebase console から行う。prune されないので、事故の後でも残っている
2. 記録の件数と `ackMs` を見る。`ackMs` を持つ記録があること自体が、`slowThresholdMs` を超えた裁定があった証拠である。`ackMs` が無い記録は、v0.22 以前が全ての裁定を残したものである。集計から外す

```sh
python3 -c "
import json
d = json.load(open('inspections.json'))
r = [v for v in d.values() if 'ackMs' in v]
l = sorted(v['ackMs'] for v in r)
s = sorted(v['seq'] for v in r)
print('slow', len(l), *(['p50', l[len(l) // 2], 'max', l[-1], 'seq', s[0], '-', s[-1]] if l else []))
"
```

3. **全体に対する割合**: 正常な裁定は記録に残らない。全体の件数は、記録の `seq` の幅から概算する
4. **原因の切り分け**: `snapshotBytes` × 裁定レートを見る。裁定レートは requests export の `requested` の分布から出す。移植元 consumer は 160KB × 0.6 件/s ≈ 0.8Mbps で詰まった。**0.3Mbps 級なら `snapshot.throttleMs` の有効化を検討する**。代償は ADR-0030 Decision 2 にある
5. 時間帯別に見るなら `requested` で分ける。`responsedBy` の切り替わりの集中は、host の交代の痕跡である

### 事例: reset reload 無限ループ (2026-08 消費 repo、ADR-0021)

「ゲームデータ reset で全端末を alert + reload する `mode: 'everyone'` listener」が無限リロードに陥った事故。症状は「特定 group の全端末がリロードを繰り返し、操作不能」。

- **機構**: reset の裁定後、host 上では local echo の changed → 適用 → listener effect (alert でスレッド全停止 → reload) が `persistSnapshot` より先に走り、snapshot が reset 前のまま残る。リロード後の再購読は stale snapshot を restore し、全量購読 (ADR-0002 Decision 5) が reset envelope を再配達、当時の実装では live 遷移が一括配送より先だったため listener が再発火してループが確定した
- **調査の当たり**: snapshot (`games/{groupId}`) の fence と requests export の最大 seq を比べる。**fence の appliedSeq が封筒の seq より恒常的に古い**なら「post-adjudication の保存が殺されている」サイン。listener の effect に navigation / blocking UI がないかを見る
- **対策後の確認**: ADR-0021 の 4 防衛線 (初回購読 barrier / replay 印 / `fire: 'persisted'` / checkpoint) 導入後は、stale snapshot が残っても再購読 host の checkpoint が fence を進め、replay では listener が発火しない。reset 系 listener は `fire: 'persisted'` を宣言していること (設計ガイドライン 8)

## 公開 API の境界

型シグネチャと契約の正は、コードの型と JSDoc である。この節は、境界の線引きだけを書く。

- core は「順序保証つき request/response ステートマシン」と、裁定を通さない channels (ADR-0028) を持つ。transport への依存と consumer アプリへの依存は、すべて注入で受ける
- 同期状態は、ファクトリが返す instance の内部に持つ。module 変数に持たない
- ゲーム開発者層の hook と selector に、request の語彙を出さない。action の meta にある `seq` / `ballot` は診断用で、synced state の分岐に使わない。`RequestEnvelope` / `SynquxTransport` は adapter 実装者向けである
- synced slice は 1 つに限る。理由: host の成否判定の位置と snapshot の単位を、単一の subtree に固定する。複数ドメインは、consumer が 1 slice に畳む

### subpath exports

| subpath | 対象 | 正 |
| --- | --- | --- |
| `synqux` | セットアップ層、reducer ヘルパー、consumer の型語彙 | `src/index.ts`。runtime export の一覧は `src/index.test.ts` が固定する |
| `synqux/react` | ゲーム開発者層。`useSynquxSubscription` だけを持つ (ADR-0022 / ADR-0023) | `src/react/index.ts` |
| `synqux/testing` | consumer の CI と、この repo の simulation test | `src/testing/` |
| `synqux/firebase` | firebase の transport adapter | `src/firebase/index.ts` |

### Transport の契約

adapter 実装者向けの契約は、`src/core/types.ts` の `SynquxTransport` の JSDoc に番号付きで書く。コードと ADR は、この番号を「契約 18」の形で参照する。

### wire format

封筒の型は `src/core/types.ts` の `RequestEnvelope`、形式バージョンは `SYNQUX_SCHEMA_VERSION` である。

- 形式バージョンの不一致は、検出して明示的に拒否する
- payload は push のとき、result は裁定のときに、core が JSON 文字列にする。理由: transport が undefined を落とし、空配列を消す問題を、core で一度だけ解く
- snapshot は、key の順序を決定的にした JSON にする。どの transport でも同一のバイト列になり、export の解析手順が infra に依存しない
- 形式バージョンの履歴: v2 は host 採番 seq (ADR-0002)、v3 は result の構造化と `responsed` (ADR-0008)、v4 は `epoch` から `ballot` への改名

## 要確認

なし。
