# TASK-261201: sync-health-slow

261201 反映の遅延を host が測り、全端末に知らせる
===

> Status: **実装済み**。設計の決定、作業の一覧、検証の項目は issue #4 にある。

## asis

- host の上りが詰まると、全端末で反映が数秒遅れる
    - snapshot と respond は、同じ socket を FIFO で流れる
    - respond は、snapshot の送信の後ろで待つ
- host 自身の反映も、同じだけ遅れる
    - 理由: host は respond の ack を受けてから裁定を適用する
- 遅延を知る手段は `logs/{groupId}/inspections` の export だけである
    - 誰かが export を開くまで、遅延は誰にも知らされない
    - 記録にあるのは `requested` と `responsed` の 2 つの時刻で、遅延の値は引き算しないと読めない
- 利用者は、遅延の原因が host の上りだと分からない

出典: ADR-0029 Amendment、ADR-0030

## 狙い

1. 利用者が遅延に気づき、運用で対処できる。例: 回線の強い端末へ host を替える
2. 報告を受けた開発者が `logs/{groupId}/inspections` を確認し、state の切り詰めや `snapshot.throttleMs` を判断できる

利用者は画面の警告で気づき、開発者は記録の数値で確かめる、という分担にする。

## tobe

### 1. host が respond の ack 待ち時間を測る

- 区間は、respond の最初の送信から commit の ack までである
- 測るのは、自分の裁定が commit した respond だけである
- 値の名前は `ackMs` である
- 値は端末内の経過時間である。時刻の補正は要らない
- この値は、host 自身の反映の遅延と同じである。非 host の反映の遅延とも、ほぼ同じである
- 非 host は測らない

### 2. host が `slow` を判定する

- 直近 10 秒の ack 待ち時間の最大値がしきい値を超えたら、`slow` を true にする
- ack を待っている respond があれば、その経過時間も最大値に含める。理由: ack が届くまで判定できないと、検知が遅延の分だけ遅れる
- 判定は既存の health timer に載せる。間隔は 1 秒である
- 判定は、timer の gap の処理より前に置く。理由: gap が無い端末は、gap の処理の途中で return する
- 10 秒より古い値は、判定のたびに捨てる
- 判定は host かどうかで分けず、全端末で動かす
    - 非 host は値を持たないので、`slow` は false になる
    - host でなくなった端末は、最後の遅い ack から約 10 秒後に、自分で `slow` を false へ戻す。降格のときの専用の処理は要らない
    - host でなくなった端末は、別の裁定で適用済みになった respond を、ack を待たずに計測から外す
- 送信をあきらめた respond は、待っている respond から外す。理由: 外さないと経過時間が伸び続け、`slow` が true のまま残る

### 3. host が presence で `slow` を知らせる

- `updateSelf` の patch に `slow` を足す
- `Peer` に `slow` を足す
- 書き込むのは、`slow` が切り替わったときだけである
- 数値は載せない。理由: request が流れている間、毎秒 presence を書くことになる

### 4. 全端末が、現在の host の `slow` を読む

- selector の `selectIsHostSlow` を足す
- 途中参加の端末は、presence の購読の開始時に現在値を受け取る
- `SynquxHealth` は変えない。理由: `SynquxHealth` は端末ごとの gap の回復状態を表す
- 警告の文言と表示は consumer が作る

### 5. しきい値は `createSynqux` の option で指定する

- 名前は `slowThresholdMs`、既定は 1000ms である
- 置き場は `stallAfterMs` と同じ top-level である
- 既定値の根拠は、SPEC-0001 の調査手順の目安である。p95 が 1000ms 超を目安にしている
- 参考: 移植元の計測では、詰まったときの非 host の反映は中央値 3.5 秒、最大 19.6 秒だった

出典: SPEC-0001 の「反映遅延の調査」、TASK-261003 の notes

### 6. 遅い裁定だけを調査記録に残す

- host は、`ackMs` が `slowThresholdMs` を超えた裁定だけを `inspectResponse` で記録する
- 正常な裁定は記録しない。理由: 単純な記録が大量に残り、遅い裁定が埋もれる
- 記録に `ackMs` を足す。記録は ack の後に書くので、追加の計測は要らない
- 記録の形は `{ requested, responsed, responsedBy, epoch, seq, snapshotBytes, ackMs }` になる
- 全体の裁定の件数は、記録の `seq` の幅から概算する
- 記録のしきい値は `slowThresholdMs` を共用する。理由: option を増やさない
- 変更は core の呼び出し側だけである。transport は、渡された記録を書くだけである
- SPEC-0001 の調査手順は、p50 / p95 を出す形から、遅い裁定の件数と `ackMs` を読む形に書き換える

### 7. 守る制約

- 適用の経路に await を足さない。理由: check-then-act の間に await を挟まない、という AGENTS.md の規約
- `updateSelf` の完了を待つ間は、次の `slow` の書き込みを出さない
- `updateSelf` の失敗は、裁定と適用に影響させない
- standalone では計測しない

## 採らない案

- **全端末が測る**: 非 host の値は、その端末自身の下り回線の不調を含む。host が正常でも「host を替えて」と誤って案内する。適用の経路で時刻の補正も要る
- **host だけが測り、知らせない**: 警告が host の画面にしか出ない
- **request で知らせる**: 正史と seq を汚す
- **channels で知らせる**: channels は consumer の値を流す経路である。library の内部の値を混ぜない
- **全ての裁定を記録する**: 正常時の分布と、遅延が出る前の予測に使える。ただし、事故の前に export を開く運用は無い。気づく手段は `slow` の警告が担う
- **値の名前を `lagMs` にする**: `lag` は、seq に追いつけていない状態と混同する。その状態は sync health の `stalled` が表す
- **`Peer` の項目を `congested` にする**: 上りの詰まりという原因を断定する。実際は推定である

## 範囲に入れないことと、残るリスク

- **判定のちらつき**: 1 回の遅延で 10 秒間 `slow` になる。最大値での判定で出し、運用で直す
- **host の上りが完全に止まった場合**: `slow` は届かない。既存の host 生存監視が担う
- **通知の遅れ**: `slow` の書き込みも、詰まった上りを通る。警告は遅延と同じだけ遅れて届く
- **しきい値より少し下の遅延**: 記録に残らない。リスクは小さい
- **checkpoint の再評価**: `slow` の書き込みは peer の変更として届き、host は checkpoint を再評価する。snapshot が未保存なら、切り替えごとに保存が 1 回増える
- **契約の変更**: 契約 9 と、契約 19 の `InspectionRecord` の形が変わる。inspections の既定の挙動も変わる。0.x minor で出す
- **ADR-0030 の Decision 3**: 「全ての裁定を既定で記録する」を、issue #4 の決定で置き換える

## 調査で分かったこと

- host は ack の後に `ingestResponded` で裁定を適用する
    - respond は transaction で、`applyLocally: false` である
    - `src/core/create-synqux.ts` の「ack = CAS が commit した耐久化済みの確定」のコメントの箇所
- 移植元の host は、local write の即時反映で遅延を感じなかった。synqux の host には当てはまらない
- ADR-0030 と TASK-261003 の遅延の計測値は、移植元のものである。synqux での実測は無い
- `inspectResponse` は respond の commit を待ってから呼ばれる。そのため、host は呼ぶ時点で ack 待ち時間を知っている
    - `src/core/create-synqux.ts` の「調査記録 (契約 19、ADR-0030)」のコメントの箇所
- health timer の間隔は `HEALTH_CHECK_INTERVAL_MS` で、1000ms である
- health timer は全端末で動く。gap が無い端末は、timer の先頭付近で return する
    - `src/core/create-synqux.ts` の `healthTimer`
- `stallAfterMs` は `createSynqux` の top-level の option である
- `updateSelf` の patch は、今は `role` だけを持つ
    - `src/core/types.ts` の契約 9
- `heartbeat` は他の presence 属性を変えない契約である。`slow` を heartbeat に載せる形は採れない
    - `src/core/types.ts` の契約 10
- `logs/{groupId}/inspections` は prune されない。1 件は 100 byte 程度である

## todo / testcases

issue #4 で管理する。

https://github.com/yano3nora/synqux/issues/4
