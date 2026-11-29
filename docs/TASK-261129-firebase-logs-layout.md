# TASK-261129: firebase-logs-layout

261129 firebase の調査用記録を `logs/{groupId}` へまとめ、prune 済み request の退避を既定にする
===

## asis

- prune 済み request の退避は opt-in で、退避先は `logs/{groupId}/{requestId}` である
- 裁定到達の調査記録は既定 on で、書き込み先は `inspections/{groupId}/{requestId}` である
- 事故の後に退避を有効にしても、prune 済みの封筒は戻らない
- 記録の種類ごとに、consumer の rules と削除手順が増える

## tobe

- `firebaseTransport(db)` は、prune 済み request を既定で `logs/{groupId}/requests/{requestId}` へ退避する
- `archivePrunedRequests: false` で、退避せず物理削除する
- 裁定到達の調査記録は `logs/{groupId}/inspections/{requestId}` へ書く
- core と transport 契約は変えない

設計の根拠は ADR-0033 にある。

## todo

- [x] `src/firebase/index.test.ts`: 既定の退避、`false` の物理削除、2 つの新しい path を固定する
- [x] `src/firebase/index.ts`: 既定値と書き込み先を変える
- [x] `demo/main.ts`: 既定と同じになった option の指定を消す
- [x] docs: ADR-0033、ADR-0005、ADR-0030、SPEC-0001、SPEC-0002、README、demo/README
- [x] BACKLOG: sync health に裁定遅延を載せる案を追加する
- [x] Codex レビューの反映: rules 拒否時の挙動の書き分け、旧 path の結合手順、`inspectResponse` の set 回数の固定

## testcases

- [x] 既定で、prune 対象の封筒を root-level update 1 回で `logs/{groupId}/requests` へ退避する
- [x] `archivePrunedRequests: false` で、閾値未満の封筒だけを物理削除する
- [x] prune 対象が無いときは update を呼ばない
- [x] `inspectResponse` は `logs/{groupId}/inspections/{id}` へ書き、request node へは書かない

## notes

- 旧 version が書いた data は移行しない。理由: group は短命で、調査用の記録は同期経路が読まない
- 2 つの記録は統合しない。理由: 目的が違い、重なる項目は 4 つだけである
