# ADR-0033: firebase の調査用記録を `logs/{groupId}` へまとめ、prune 済み request の退避を既定にする

- Status: **Accepted**
- Date: 2026-11-29
- 関連: ADR-0005, ADR-0030, `TASK-261129-firebase-logs-layout.md`

## Context

firebase adapter は調査用の記録を 2 種類持つ。

- prune 済み request の封筒。全量 replay の調査に使う
- 裁定到達の調査記録。反映遅延の調査に使う

この 2 つには次の問題があった。

1. 封筒の退避は opt-in だった。事故が起きてから有効にしても、prune 済みの封筒は戻らない
2. 裁定到達の調査記録は「事故前の記録を残す」ために既定 on だった。調査価値がより高い封筒の退避が off なのは、一貫していない
3. 移植元は prune を持たず、全履歴が常に残っていた。既定の物理削除は、移植元より調査能力が低い
4. 記録の置き場が `logs/{groupId}` と `inspections/{groupId}` に分かれていた。記録の種類が増えるたびに、consumer の rules と group 破棄時の削除手順が増える
5. `logs/` という名前は中身を表していなかった。中身は prune 済み request だけである

DB サイズと書き込み量は、現行 consumer では問題にならない。

## Decisions

### 1. 調査用の記録は `logs/{groupId}/{種別}/{requestId}` に置く

- `logs/{groupId}/requests/{requestId}`: prune 済み request の封筒
- `logs/{groupId}/inspections/{requestId}`: 裁定到達の調査記録
- group を種別より上に置く。理由: group 単位の export と削除が 1 path で済む
- rules は `logs/$groupId` の 1 箇所で済む。種別が増えても rules の更新は不要である
- `requests/{groupId}` と `logs/{groupId}/requests` を seq 順に結合すると、全履歴になる

### 2. prune 済み request の退避を既定にする

- `firebaseTransport(db)` は、prune 対象の封筒を `logs/{groupId}/requests` へ退避する
- `archivePrunedRequests: false` で、退避せず物理削除する
- 既定にする理由は 3 つある
    - 調査用の記録は、事故の前から残っていないと役に立たない。opt-in では、必要になった時点で過去の封筒が無い
    - 封筒は実適用順の ground truth で、同期不具合の調査で最も価値が高い。より価値の低い裁定到達の調査記録だけが既定 on なのは、一貫していない
    - 代償が小さい。退避しても、prune の目的のうち購読コストと帯域は達成できる。`logs/` は誰も購読しないからである。残る代償は DB サイズの増加だけで、現行 consumer では問題にならない
- opt-out を残す理由: DB サイズが問題になる consumer と、`logs/` への書き込みを rules で許可できない consumer のためである

### 3. 既定の退避を、prune の安定稼働の検証に使う

- prune は失敗を握りつぶす fire-and-forget で、止まっても同期は壊れない。そのため、止まっていても気づけない
- 退避を既定にすると、prune の実行結果が全 consumer の `logs/{groupId}/requests` に残る
- 確認方法は 2 つである
    - `requests/{groupId}` の件数が、適用窓の 200 件に近い値で頭打ちになっている
    - `logs/{groupId}/requests` の封筒が、裁定の進行に合わせて増えている
- `requests/{groupId}` が増え続ける group は、prune が止まっている。最初に rules の書き込み拒否を疑う

### 4. core と transport 契約は変えない

- 変えるのは firebase adapter の書き込み先と既定値だけである
- core に汎用のログ機構は作らない。理由: 現在ある記録は 2 種類だけで、将来の種類は仮定である
- 記録の内容は変えない。2 つの記録は目的が違い、重なる項目は 4 つだけである
- 裁定到達の調査記録は、封筒が無くても単体で読める形を保つ。理由: `archivePrunedRequests: false` では封筒が残らない

## Alternatives considered

- **2 つの記録を 1 つの node に統合する**: 到着時刻と裁定時刻がどちらも `responsed` で、改名が必要になる。host 交代後の遅延書き込みが退避済みの封筒を上書きしないよう、書き込みを field 単位に変える必要もある。得られるのは node 数の削減だけである
- **`logs/{種別}/{groupId}` の順にする**: group 破棄時の削除が種別の数だけ必要になる
- **裁定到達の調査記録を、しきい値を超えたときだけ書く**: 平常時の記録が消え、遅延が出る前の予測ができなくなる
- **裁定到達の調査記録を集計して書く**: 到着時刻はサーバが刻むので、host は書く時点で遅延の値を知らない。計測方式の変更が必要になる。遅延に気づく手段は sync health の指標として別に検討する

## Consequences

- firebase の data 配置が変わる。0.x minor の breaking である
- consumer は rules で `logs/$groupId` への書き込みを許可する必要がある
    - 拒否されると、2 種類の記録はどちらも残らない
    - 退避が有効なら、退避と削除が 1 回の update ごと失敗する
    - prune の失敗は握りつぶす設計なので、`requests/` が気づかれずに増え続ける
    - `archivePrunedRequests: false` なら、物理削除は続く
- 旧 version が書いた data は移行しない
    - `inspections/{groupId}` は孤立する。削除は consumer の作業である
    - `logs/{groupId}/{requestId}` は、新しい `logs/{groupId}/requests` と同じ親に混ざる。key は衝突しない
- `logs/{groupId}` は prune されず、増え続ける。group 破棄時の削除は consumer の data lifecycle に含める
