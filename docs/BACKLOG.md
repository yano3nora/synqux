# Backlogs — 未解決／積み残しタスク

> **Status: 常設 (クローズしない)**。未着手・保留・トリガー待ちのタスクを一元管理する唯一の置き場。
> 各 TASK の残項目はここに集約済みなので、過去 TASK を漁る必要はない。

## 運用ルール

1. 次の作業を始めるときは、ここから 1 件 pick して `TASK-YYMMDD-<slug>.md` を新規作成する
2. pick した項目は新 TASK へのリンクに差し替え、完了したらリンクごと項目を削除する
3. 新しい未解決事項が出たら、他の TASK には「BACKLOGへ追加」だけ書いてここへ追記する
4. ADR, SPEC の Open Questions と重複する項目は、決着時に ADR, SPEC 側も更新すること

## 次イテレーション候補

### P0 — 実践投入ブロッカー
- xxx

### P1 — 本番境界と公開契約
- **validate / mutate 記法 (ADR-0031)** → [TASK-261012-validate-mutate](./TASK-261012-validate-mutate.md)
- **0.15.0 release (breaking: TASK-260825) と導入 consumer の追従**。isSucceededAction / isMySucceededAction → state 述語 (isSucceededResult / isMySucceededResult)、stateWith* → with* rename。release (bump + publish) はユーザ判断・実行。consumer 側は locals の matcher 呼び出し 4 箇所を述語へ置換、synced extraReducers matcher の手書き hash 照合を `if (!isSucceededResult(state)) return` へ簡約 (誤った根拠コメントも修正)、rename やりきり
- xxx

### P2 — 文書・consumer 導入・コスト最適化
- **sync health に裁定遅延を載せる** (ADR-0033 Alternatives)。裁定到達の調査記録は事故後の証拠で、誰かが export を開くまで遅延を知らせない。host が respond の ack 待ち時間を端末内で測り、直近の値を sync health に出す。consumer はそれを画面や監視へ出す。狙いは 2 つ。(1) 利用者が遅延に気づき、回線の強い端末へ host を替えるなど運用で対処できる。(2) 報告を受けた開発者が `logs/{groupId}/inspections` を確認し、state の切り詰めや `snapshot.throttleMs` を判断できる。注意: ack 待ち時間は下りの往復を含むので、調査記録の `responsed - requested` とは区間が違う。**着手トリガー: 反映遅延の報告が consumer で 1 件出ること、または state が 100KB 級の consumer が現れること**
- **createSyncedRequest の perform 中断** (ADR-0032 Decision 5)。timeout や aborted の後も perform は最後まで走り、外部 API の費用が掛かる。perform に AbortSignal を渡し、aborted の適用で中断する。**着手トリガー: 捨てた結果の費用か待ちが consumer で問題になること**
- **多端末 random 交錯 harness (synqux/testing)** (ADR-0031 Decision 5)。consumer の実 slice と候補生成を受け、memory hub の重複・遅延・ドロップ注入で複数端末が random に action を打ち、全端末の収束と consumer の不変条件を検査する。候補は harness の引数 `{ creator: (state) => payload[] }` で受け、case 記法には入れない (導入 consumer の ADR-0002 §8 も「candidates と bot は synqux に入れない」と決めている)。**着手トリガー: 多端末交錯由来の不具合が 1 件実測されること**。トリガー未達なら着手しない。理由: 単一 store の到達性テストと bot は validate だけで足り、harness の API を消費者なしで決めると想像で設計することになる
- **append-only response による transaction 撤廃の検証** (ADR-0029 の代替案、TASK-260905-respond-cas の計測より)。respond CAS (`runTransaction` + `applyLocally: false` + ack 後の自己反映) は正しさを storage が保証する代わりに、host の裁定が「1 件につき transaction 1 RTT の直列」に律速される (emulator 実測: main の CPU 律速 4ms に対し request→裁定 81ms、上限 ≈17 req/s。実網では概ね 1/RTT)。代替として response を request node のフィールド上書きではなく `responses/{requestId}/{responsedBy}` 相当の子ノードへ plain `set()` で追記し (何も上書きしないので「未裁定として観測した caller が保存済み response を置換する」経路が構造的に消える)、勝者は `responsed: serverTimestamp()` (RTDB が server 時刻へ置換) の先着 + responsedBy tiebreak で読み手が決定的に選ぶ。local echo が戻るため main と同じ 0 RTT 律速に戻る見込み。検証項目: (1) memory hub で同一 request 多重 response の畳み込みと先着決定の simulation test (遅れ host の昇格・dual-host 同時応答・changed drop)、(2) 封筒 schema v4 (複数 response の形、`parseEnvelope` / responseListener / 敗者再裁定 / prune・archive / snapshot fence の再整理)、(3) core の barrier / read-back / 自己反映がそのまま流用できるかの確認、(4) demo storm で main / CAS / append-only の 3 者比較 (手順は TASK-260905-respond-cas)。同一 ms 内の同時応答は tiebreak に落ちる (既存 dual-host トレードオフと同クラス) 点を SPEC に明記できるかも判断する。core 側の変更が transport 契約に閉じるなら 0.x minor で差し替え可能
