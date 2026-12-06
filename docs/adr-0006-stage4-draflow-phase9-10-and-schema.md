# ADR-0006: Stage 4 (`23a`) — Draflow Phase 9–10 統合契約・変換層・`automation_*` スキーマ統一

- **Status**: Accepted (extended by [ADR-0007](./adr-0007-draflow-r2-rule-publication.md))
- **Date**: 2026-12-05
- **Scope**: Stage 4 (`23a`〜`23b`) — Draflow Phase 9–10 公開契約、Prood ルール ↔ Draflow Workflow グラフ変換・制約検証層、認可・監査正本の Prood 一元化、`automation_*` 列名統一（Migration v26）、および Draflow 台帳 DB のバックアップ／運用コンソール連携
- **Extends**: [ADR-0002](./adr-0002-worker-and-draflow-boundary.md)
- **参照ベースライン**:
  - Prood: `main @ 5b9908a`（PR #44 完了、DB スキーマ `v25`、I1a/I1b・`@draflow/host-conformance@0.3.0` 67/67 合格）
  - Draflow: `https://github.com/TommyKammy/Draflow.git` `main @ 2a2b610`（PR #104 完了、Phase 9–10・R1a/R1b・H1a/H1b・I1a/I1b 反映済み）

---

## Context

ADR-0002（Stage 2 `13a`）で統合ワーカー `apps/worker` と前向き HTTP 配送の骨格を定め、その後 I1a/I1b（PR #41〜#44）でホスト承認連携（`workflow_deliveries`、`workflow_command_results`、`createDraflowHostAdapter`）を整備した。一方で、Stage 4 のプロジェクト自動化（`23a`/`23b`）へ進むにあたり以下の課題が残っていた。

1. **参照ベースラインと Phase 9–10 公開契約の未整備**: ADR-0002 の基準 Draflow コミットは `2eff784`（PR #60）時点のままで、Draflow Phase 9（公開前影響差分確認 `comparePublication`＋`review` ダイジェスト照合 `409`）と Phase 10（HTTP 資格情報許可検査 `checkHttpGrants`＋検証付き公開 `releaseWithHttpGrants` のドリフト拒否 `422`）を扱う対応層が Prood 側に存在しない。
2. **Prood ルール定義 ↔ Draflow Workflow グラフ変換の欠如**: Prood 側のプロジェクト自動化ルールは閉じた語彙（`RuleDefinition`）で管理されており、Draflow の Workflow JSON グラフへ決定的に変換・制約検証する層がない。
3. **`automation_*` 列名の不統一**: Stage 1（v8/v9）由来の `automation_rules` / `automation_deliveries` / `automation_checks` / `automation_receipts` は単一語列名（`project`, `rule`, `actor`, `workspace`, `event`, `token`, `expires`, `run`, `definition`, `envelope`, `result`）のまま残っており、`11b-2` で `23a` へ先送りされていた。
4. **2 系統の Draflow 連携の責務整理**: プロジェクト自動化（`automation_*`）とホスト承認ワークフロー（`workflow_deliveries` / `createDraflowHostAdapter`）が並存しており、認可・監査・バックアップ/復元の共通原則を明文化する必要がある。

---

## Decision

### 1. 認可・監査の正本は Prood に一元化する

- **業務認可の正本**: プロジェクト管理権限・委任者の有効性・対象タスクの閲覧/書込権限・HTTP 公開権限はすべて Prood が判定する。非閲覧・非権限要求に対しては存在秘匿（`404`）を維持する。
- **監査の正本（Outbox → Retraced）**: ルール公開の成功（`automation.rule.publish`）・停止（`automation.rule.stop`）・検証/資格情報ドリフト/改定競合による拒否（`automation.rule.publish.denied`）・実行の許可/拒否/スキップ/補償（`automation.*`）はすべて Prood の `outbox_events` に記録し、`@prood/integration-retraced` 経由で Retraced へ一元出力する。Draflow の `operator_audit` は運用補助記録であり、業務監査の正本とはしない。
- **構造化監査フィールド**: `@prood/integration-retraced` の `AUTOMATION_FIELD_MAPPINGS` を拡張し、`automation.workflowId`・`automation.draflowRevision`・`automation.reviewDigest`・`automation.grantStatus`・`automation.driftKind` を構造化フィールドとして転送する。

### 2. 2 系統の Draflow 連携と互換経路の整理

| 系統 | 用途 | 配送・通信方式 | 正本テーブル |
|---|---|---|---|
| **系統 1：プロジェクト自動化（Stage 4 `23a`/`23b`）** | プロジェクト管理者が定義・試運転・公開するルールと複合アクション | 正規経路：公開時は Prood → Draflow Operator API（HTTP Bearer）、実行配送は `apps/worker` → Draflow（`PROOD_DRAFLOW_URL`）。互換経路：2-checkout `prood-worker.mjs`（`deliverNext` / `prepareAutomation` / `executeAutomation`） | `automation_rules`, `automation_deliveries`, `automation_checks`, `automation_receipts`（v26 で列名統一） |
| **系統 2：ホスト承認ワークフロー（I1a / I1b）** | 期限変更申請・エージェント変更セット等の承認を伴う業務操作 | `createDraflowHostAdapter`（`approvals` / `commands` / `delivery` / `resolveRule`）＋ `@draflow/host-conformance` 契約 | `workflow_deliveries`, `workflow_command_results`, `approval_*` |

Draflow `main`（`2a2b610`）の `prood-integration` CI が引き続き `createWorkUseCases`, `deliverNext`, `createSystemIdGenerator`, `selectDatabaseClient`, `createDraflowHostAdapter` および `automation_deliveries` テーブル名を参照するため、`23a` ではこれら公開シンボルとテーブル名を互換維持する。

### 3. Prood ルール ↔ Draflow Workflow グラフ変換・制約検証層

- `packages/application/src/automation-compiler.ts` に決定的な変換・検証層を配置する。
  - **決定的な Workflow ID**: `prood:<projectId>:<ruleId>`（Draflow の識別子規約・長さ制約を満たす）。
  - **閉じたノード語彙**: Prood の `RuleDefinition` から生成・許可する Draflow ノード種別は `draflow.manualTrigger`・`draflow.if`・`draflow.noOp`・`draflow.httpRequest`（`typeVersion: 2`）に限定する。任意スクリプト・未宣言外部エフェクト・動的式インジェクション・資格情報埋め込み URL・`http:`/`https:` 以外のスキーム・64 KiB 超グラフはコンパイル段階で `400 VALIDATION_ERROR` として拒否する。
  - **宣言的 HTTP アクション拡張（`23b` 基盤）**: `RuleDefinition` に任意項目 `httpRequest?: { method: "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE"; url: string; credentialRef?: string }` を安全な閉じた型として追加し、Draflow の `draflow.httpRequest` (v2, `authentication: "credential" | "none"`, `credentials: { httpAuth: credentialRef }`) へ変換する。
  - **外部 HTTP 実行と資格情報解決の責務境界（2026-12-06 追記 / Composable Architecture Standard `ARC-01`・`ARC-05`・`ARC-08`・`SEC-13`・`SEC-14` 準拠）**: 外部 HTTP リクエストの実送信・`credentialRef` の資格情報解決・Phase 10 グラント強制・リトライ台帳は **Draflow ランタイム側の正本責務**とし、Prood 本番サーバーには自前の汎用 HTTP 実行器を実装しない。Prood の `AutomationHttpExecutorPort` は、将来 Draflow ワークフロー（`prood:<projectId>:<ruleId>`）の外部 HTTP 実行を委譲・照合するためのポートであり、Draflow 側実実行経路との結合実証が完了するまでは `executeAutomation`・`simulateAutomation` の双方で `http_executor_unconfigured` による Fail-Closed を維持する。

### 4. Phase 9–10 公開プロトコルと `422` vs `409` の厳密分離

- **純粋ポートと統合パッケージ**:
  - `packages/application/src/draflow-publication.ts` に DB/Node 依存ゼロの `DraflowPublicationPort` を定義する。
  - 新設パッケージ `packages/integrations/draflow`（`@prood/integration-draflow`）に Draflow Operator HTTP クライアント（`POST /operator/:workspaceId/api`, `Authorization: Bearer <token>`）と環境変数バリデーションを実装する。
- **トランザクション外 I/O と非切替保証**:
  1. **Tx 1（認可・入力検証・グラフ変換）**: プロジェクト管理権限、`expectedRevision`（不一致時は即 `409 CONFLICT`＋拒否監査）、閉じた語彙・候補値・グラフ制約を検証する。
  2. **Tx 外（Draflow Operator API 呼び出し）**:
     - `op: "preview"`：`comparePublication`（`{ op: "preview", workflow, compareActive: true }`）と `checkHttpGrants`（`{ op: "checkHttpGrants", workflow, compareActive: true }`）を実行し、影響差分・64-hex `review` ダイジェスト・HTTP 資格情報検査結果を返す（DB 書込ゼロ）。
     - `op: "check_grants"`：`checkHttpGrants` のみを実行して最新の許可状態を返す（DB 書込ゼロ）。
     - `op: "publish"`：Draflow 接続時は `review` ダイジェスト照合と `releaseWithHttpGrants`（`reason: "release"`, 冪等キー `request`）を実行する。
       - **HTTP 資格情報許可ドリフト → HTTP `422`（`HTTP_GRANT_DRIFT`）**: Draflow が `422` を返した場合、または事前の許可状態と不整合な場合、本番 `automation_rules` は **一切更新せず**、`automation.rule.publish.denied`（`reasonCode: "http_grant_drift"`）を Outbox へ記録して `422` を返す。
       - **改定競合／レビュー基準ドリフト → HTTP `409`（`CONFLICT`）**: Prood 側の `expectedRevision` 不一致、または Draflow 側 `comparePublication.review !== review` による `409` の場合、本番 `automation_rules` は **一切更新せず**、`automation.rule.publish.denied`（`reasonCode: "revision_conflict"`）を Outbox へ記録して `409` を返す。
  3. **Tx 2（本番切替確定）**: Draflow 公開が成功した後にのみ、`expectedRevision` 楽観ロック付きで `automation_rules` を更新（`draflow_workflow_id`, `draflow_revision`, `draflow_review_digest`, `http_grant_checked_at` を保存）し、`automation.rule.publish` を Outbox に確定する。
- **未接続環境フォールバック**: `PROOD_DRAFLOW_OPERATOR_URL` / `DraflowPublicationPort` が未設定の環境では、外部 `httpRequest` を含まない既存 Phase 8 ルールのみ従来どおり Prood ローカル検証＋公開で動作する。`httpRequest` を含むルールは Draflow 未接続時に `422 HTTP_GRANT_DRIFT`（`reasonCode: "draflow_unconfigured"`）で拒否し、未検証の HTTP 送信ルールを本番公開させない。

### 5. Migration v26：`automation_*` 列名の安全統一

親テーブル（`workspaces`, `projects`, `users`, `tasks`）には一切触れず、子テーブル 4 つのみを Prood 標準の `snake_case`（`*_id`, `*_at`, `*_json`）へ移行する。

- `automation_rules`: `workspace_id`, `project_id`, `rule_id`, `revision`, `delegation_revision`, `actor_user_id`, `enabled`, `definition_json`, `draflow_workflow_id`, `draflow_revision`, `draflow_review_digest`, `http_grant_checked_at`, `created_at`, `updated_at`
- `automation_deliveries`: `workspace_id`, `project_id`, `event_id`, `rule_id`, `envelope_json`, `lease_token`, `lease_expires_at`, `run_id`, `reason`, `created_at`（`outbox_events` へのハード FK なしを継続）
- `automation_checks`: `event_id`, `rule_id`, `run_id`, `status`
- `automation_receipts`: `workspace_id`, `run_id`, `event_id`, `rule_id`, `result_json`, `decision`, `created_at`

SQLite は `disableForeignKeys: true` での子テーブル再構築（データコピー＋`PRAGMA foreign_key_check`）、PostgreSQL は `ALTER TABLE ... RENAME COLUMN` + `ADD COLUMN` + `projects` JOIN バックフィルで無停止・無欠損移行を行う。

### 6. Draflow 台帳 DB の協調バックアップ・復元と運用コンソール連携

- `PROOD_DRAFLOW_OPERATOR_URL` は `http:`/`https:`・認証情報埋め込み禁止を起動時に検証し、管理権限を持つプロジェクト管理者へのみ安全なディープリンク（`buildOperatorConsoleUrl`）を返す。
- Draflow 側台帳 DB は Prood DB と同一チェックポイント窓で暗号化バックアップし、復元時は Prood の `pnpm restore finalize` とあわせて Draflow 側の `mark-restored` 相当の復旧手順を完了してからワーカーを再開する（詳細手順は [deployment-and-recovery.md](./deployment-and-recovery.md) を正とする）。

---

## Consequences

- `23b`（Studio ワークベンチ統合・Phase 9–10 UI・複合アクション）は、`23a` が提供する `preview` / `check_grants` / `publish` API、`422` vs `409` エラー契約、および `automation-compiler` の上に UI とアクション拡張を重ねるだけで構築できる。
- `automation_*` テーブルが Prood 全体の命名規約・タイムスタンプ規約・暗号化バックアップ/復元検証と完全に揃い、運用クエリや監視指標の保守性が向上する。
- 既存 Phase 8・I1a・I1b の公開シンボルとテーブル名を維持するため、Draflow の `prood-integration` CI と既存テストは破壊されない。
