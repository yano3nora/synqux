# TASK-261201: sync-health-slow

261201 反映の遅延を sync health で端末に知らせる
===

> Status: **設計の議論中**。実装は未着手である。下の tobe は案で、合意はまだ無い。

## asis

- host の上りが詰まると、非 host の端末で反映が数秒遅れる。原因と計測は ADR-0030 にある
- 遅延を知る手段は `logs/{groupId}/inspections` の export だけである
    - 誰かが export を開くまで、遅延は誰にも知らされない
    - 記録にあるのは `requested` と `responsed` の 2 つの時刻で、遅延の値は引き算しないと読めない
- sync health は端末ごとの local state である。項目は `phase` / `expectedSeq` / `maxSeenSeq` / `gapSince` で、遅延の項目は無い
- host 自身は local write の即時反映で、遅延を感じない

## 狙い

1. 利用者が遅延に気づき、運用で対処できる。例: 回線の強い端末へ host を替える
2. 報告を受けた開発者が `logs/{groupId}/inspections` を確認し、state の切り詰めや `snapshot.throttleMs` を判断できる

利用者は sync health で気づき、開発者は記録の数値で確かめる、という分担にする。

## tobe (案)

### 1. 全端末が「裁定から反映までの遅延」を測る

- 非 host: 封筒の `responsed` から、自分が適用するまでの時間
- host: respond の ack 待ち時間
- host だけが測る形は採らない。理由: 警告が host の画面にしか出ず、困っている非 host の端末に届かない

### 2. `SynquxHealth` に `slow` を足す

- 直近 10 秒の遅延の最大値がしきい値を超えたら、`slow` を true にする
- 判定は既存の health timer に載せる。間隔は 1 秒である
- 取得は既存の `selectSyncHealth` のままにする
- 数値は載せない。理由: request が流れている間、毎秒 store を更新することになる。真偽値なら、切り替わったときだけ更新する

### 3. しきい値は `createSynqux` の option で指定する

- 名前の案は `slowLagMs`、既定は 1000ms である
- 既定値の根拠は ADR-0030 の計測である
    - 正常時の非 host の反映は 15ms
    - 詰まったときは中央値 3.5 秒、最大 19.6 秒
    - SPEC-0001 の調査手順も、p95 が 1000ms 超を目安にしている

### 4. 裁定到達の調査記録に `lagMs` を足す

- 値は host が測った ack 待ち時間である
- 記録は ack の後に書くので、追加の計測は要らない
- 記録の形は `{ requested, responsed, responsedBy, epoch, seq, snapshotBytes, lagMs }` になる
- 書き込みの回数は増やさない

### 5. 守る制約

- restore と replay の配送は計測から外す。理由: 古い封筒が巨大な遅延として出る
- 適用の経路に await を足さない。理由: check-then-act の間に await を挟まない、という AGENTS.md の規約
- standalone では計測しない

## 議論したい点

- **`slow` の置き場**: `SynquxHealth` の `phase` は gap の回復状態を表す。遅延という別の概念を同じ型に足してよいか
- **判定のちらつき**: 1 回の遅延で 10 秒間 `slow` になる。最大値ではなく、件数や中央値で判定するか
- **非 host の値が含むもの**: その端末自身の下り回線の不調も含む
    - 全員が `slow` なら host の上りが原因、1 台だけならその端末の回線が原因である
    - 端末は他の端末の `slow` を知らないので、この切り分けは画面からはできない
- **host と非 host で区間が違う**: host の ack 待ち時間は下りの往復を含む。同じしきい値で比べてよいか
- **時刻の取得**: `transport.serverNow()` は非同期である。適用の経路に await を足さずに、適用時刻をどう得るか
- **契約 19 の変更**: `lagMs` の追加で `InspectionRecord` の形が変わる。追加だけなので 0.x minor で出せる見込みだが、memory hub と firebase adapter の両方に影響する
- **option の名前**: `slowLagMs` でよいか

## 調査で分かったこと

- sync health の更新は `updateHealth` が担う。値が変わったときだけ `healthChanged` を dispatch する
    - `src/core/create-synqux.ts` の `healthEquals` と `updateHealth`
- health timer の間隔は `HEALTH_CHECK_INTERVAL_MS` で、1000ms である
- `inspectResponse` は respond の commit を待ってから呼ばれる。そのため、host は呼ぶ時点で ack 待ち時間を知っている
    - `src/core/create-synqux.ts` の「調査記録 (契約 19、ADR-0030)」のコメントの箇所
- replay の配送は `replayDeliveredIds` で判定できる
- 非 host の値は時刻補正の誤差を含む。誤差は数十 ms で、秒単位の遅延の検知には影響しない見込みである

## todo

- [ ] 設計の合意
- [ ] ADR を書く
- [ ] 遅延を再現するテストを先に書く。memory hub の遅延注入を使う
- [ ] 実装
- [ ] docs: SPEC-0001、SPEC-0002、README
- [ ] Codex レビュー

## testcases

設計の合意の後に書く。
