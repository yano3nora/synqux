# AGENTS - Development Guide
> https://github.blog/ai-and-ml/github-copilot/how-to-write-a-great-agents-md-lessons-from-over-2500-repositories/

## Overview
- synqux は Redux (Redux Toolkit) アプリに「クライアントホスト型のリアルタイム端末間同期」を後付けする npm ライブラリ (MIT 公開)
- client の action を「host への request」に変換し、host が reducer の試し実行で成否判定、全端末が host の決めた順序で action を適用することで同期を成立させる
- 由来は 5 年運用された社内ブラウザゲームテンプレートの同期基盤。**仕様の正は `SPEC.md`**（用語・仕組み・不変条件・既知の問題・設計ガイドライン・公開 API の境界を含む）。同期に関わる判断の前に読む
- 移植元 repo (参照実装 + Phase 0 characterization tests) は社内 repo のため、パス等の具体情報は git 管理外の `CLAUDE.local.md` を参照
    - characterization tests のシナリオ（Phase 1 はこれを新 API 向けに書き直したものを仕様とする）と Phase 0 の記録も移植元側にある
- 第一の消費者は社内ゲーム repo 群。firebase realtime database を最初の transport とするが、core は特定インフラに依存しない

### 🎯 Role & Objective
あなたはエキスパートソフトウェアエンジニアとして、分散システムの失敗モード（重複配信・順序入れ替え・切断・時計ズレ）を前提に、このライブラリの設計・実装・テストを行うこと。

### 🚨 CRITICAL: Architecture
- **Reducer が唯一の判定器**: host は consumer から注入された rootReducer を試し実行し、`result.type` (`error` / `success`) で request の受理・拒否を判定する。成否判定ロジックを middleware や transport 層に分散させてはいけない
- **Transport 抽象**: core は「NoSQL な JSON を websocket で高速に sync できるインフラ」を interface として抽象化した transport にのみ依存する。firebase は adapter 実装の 1 つであり、core から firebase の型・API を import してはいけない
- **モジュール変数のグローバル状態は禁止**: 処理済みリスト (REVISIONS 相当) などの同期状態は、すべてファクトリが返すインスタンスの内部に持つ。移植元の module 変数方式はテスト困難・リロード時の暗黙リセットの温床だった（SPEC の既知の問題を参照）
- **at-least-once を前提に設計する**: transport のイベントは「重複する・遅れる・順序が入れ替わる・来ない」ものとして扱う。check-then-act の間に await を挟まない。挟むなら同期的な処理中ガードを先に立てる
- **YAGNI / framework 化しない**: 消費者は自社 repo 群のみ。仮想ユーザ向けの設定・プラグイン機構・過剰な柔軟性を追加しない。API 表面積の小ささが breaking change の少なさに直結する

### 📂 Code Organization Constraints
- **`src/core/`**: transport 非依存の同期ステートマシン（request/response、host 採番 seq による線形化、host 判定、snapshot/restore）
- **`src/firebase/`**: transport adapter 実装（当面は firebase のみ。subpath export `synqux/firebase`）
- **`src/testing/`**: 公開 API の一部として提供するテストユーティリティ（in-memory transport、重複/遅延/ドロップ注入、action 冪等性ハーネス）
- **`src/react/`**: react consumer の購読開始 hook（subpath export `synqux/react`）
- **`demo/`**: firebase emulator での手動確認用 demo（npm 配布・build 対象外。型検査のみ `npm test` に含む）
- **型**: consumer の State / Action は generics で受ける。ライブラリ都合で `any` / `string` へ widen しない。境界でやむを得ない場合も「比較点・代入点だけを dirty にする」こと

### 🛠️ Workflow & Development Rules
- **Secrets**: 企業名・製品名・機密情報などがあった場合、コード上に残らないように汎用・一般名称に差し替えること。
- **Commit**: `git commit` は基本的には人間判断で行うため、指示されたとき以外はコミットせず人間に判断を委ねること。
- **Push / Publish**: `github push` や `npm publish` など、外部へ公開・配布する操作は Agent が実行しない。人間が判断して実行する。
- **Workflow**: 実装作業は `kickoff` skill で始め、`wrapup` skill で終える。作業中に見つけた別件は `issue-it` skill で issue にする。画面での確認と記録は `qa-report` skill で行う。
    - 設計の判断が無い小さい変更は、issue を省いてよい。`wrapup` は省かない。
    - skill が無い環境では、https://github.com/yano3nora/skills の `install.sh` で入れる。
- **Testing**: 作業の完了を報告する前に、次の 3 段を実行する。実行しなかった段は、理由を付けて未検証と報告する。
    - 静的解析: `npm run fix` で lint と format を整える。型検査は `npm test` に含む
    - ビルドと単体テスト: `npm test` と `npm run build`
        - 同期挙動のテストは in-memory transport による決定的 simulation test を第一級とする。firebase emulator 依存のテストを増やさない
        - 分散制御のバグ修正は「そのバグを再現するテスト」を先に書いてから直す
    - 動的確認: `npm run demo:emulator` と `npm run demo` を起動し、`http://localhost:5173/` を複数タブで開く。手順は `demo/README.md`
- **Documentation**:
    - 正本は、コード、テストなどの決定的なハーネス、最小のコメントとする。
    - 同期のドメインは `SPEC.md` に書ききる。同期の仕組み・不変条件・公開 API の境界を変えたら、同じ PR で直す。
    - 技術的なアーキテクチャと作業の進め方は、このファイルに書く。
    - 計画と設計の決定は GitHub issue に書く。決定を含む issue には `ADR` label を付ける。
        - コードと `SPEC.md` の `ADR-NNNN` は、issue の題の番号である。`gh issue list --label ADR --state all --search "ADR-0002"` で引く。
        - 新しい決定には `ADR-NNNN` の番号を付けない。issue の番号で参照する。
    - 大きな変更の前に、`ADR` label の issue を close 済みも含めて検索する。
    - 作業の結果と、リリース後に閉じる項目は PR 本文に書く。PR を作らない作業の結果は、issue のコメントに書く。
    - 未着手の作業は、すぐ issue にする。`docs/` に TASK・ADR・BACKLOG の文書を作らない。
- **Versioning**: semver を厳守する。変更履歴は release 時に GitHub Release (`gh --generate-notes`) が commit / PR から自動生成する (手書き CHANGELOG は持たない)。消費者 repo は「テンプレは ^latest 追従、出荷済みプロジェクトは exact pin」で運用される前提。release 手順は README > Release を参照
