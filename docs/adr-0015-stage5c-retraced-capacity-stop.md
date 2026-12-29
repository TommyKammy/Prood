# ADR-0015: Stage 5C (`5C-03`) Retraced Capacity-Stop（監査 outbox 容量上限・高リスク書込 fail-closed 制御）

- **Status**: Accepted (`2026-12-10`)
- **Scope**: Stage 5C `PR 45`（`5C-03`: `OBS-02` / `AC-16`, `AC-22`, `AC-24`, `AC-27`, `AC-29`, `AC-38`, `AC-41`, `AC-42`）
- **Baseline**: `origin/main` @ `175248b823f37593a7ee9c8e9edc8d1ace4aa87a`（Schema `v44`、DB マイグレーション追加なし）
- **Related Plans & ADRs**:
  - [`docs/stage5c-implementation-plan.md`](./stage5c-implementation-plan.md)（§2.4, §4 `PR 45`, §5.2 `OD-04`）
  - [`docs/adr-0003-retraced-delivery-and-scope.md`](./adr-0003-retraced-delivery-and-scope.md)
  - [`docs/project-profile.md`](./project-profile.md)（`OBS-02`, `OPS-01`, `SEC-10`）
  - [`docs/deployment-and-recovery.md`](./deployment-and-recovery.md)（§7）

---

## 1. Context & Open Decision (`OD-04`)

Retraced の長期停止や配信遅延が発生した際、`outbox_events` の未配送（`pending` + `leased` + `failed`）バックログが増大し続けると、監査証跡の反映遅延・ワーカー再試行キューの飽和・DB 肥大化を招く。一方で、数秒〜数十分程度の一時障害で日常のタスク閲覧・編集やセキュリティ停止措置（アカウント無効化・招待失効・サインアウト）まで止めてはならない。

Stage 5C 計画書の `OD-04` に基づき、以下の既定閾値・設定契約・停止範囲の境界を確定・実装する。

---

## 2. Decisions

### 2.1 設定と起動時モード決定（Fail-Closed）

| 環境変数 | 既定値 | 検証ルール / 意味 |
| --- | --- | --- |
| `PROOD_AUDIT_BACKPRESSURE_MODE` | Retraced 設定時 **`enforce`**／未設定時 **`off`** | `"off"` または `"enforce"` のみ許可。不正値は起動時に即失敗（fail-closed） |
| `PROOD_AUDIT_BACKPRESSURE_MAX_PENDING` | **`10000`** | 未配送合計（`pending + leased + failed`）の停止閾値（1 以上の整数） |
| `PROOD_AUDIT_BACKPRESSURE_MAX_AGE_SECONDS` | **`1800`**（30 分） | 最古の未配送イベント（`pending`/`leased`/`failed` の最小 `occurred_at`）経過秒数の停止閾値（1 以上の整数） |
| `PROOD_AUDIT_BACKPRESSURE_MAX_FAILED` | **`100`** | terminal 失敗（`delivery_status = 'failed'`）件数の停止閾値（1 以上の整数） |
| `PROOD_AUDIT_BACKPRESSURE_CACHE_TTL_MS` | **`2000`**（2 秒） | サーバ側の状態プローブ キャッシュ TTL（`0..60000` ms）。`inFlightProbe` 合流により Thundering Herd を防止し、`invalidateCache()` には世代番号を付与して古いプローブの上書きを防止する |
| `PROOD_AUDIT_BACKPRESSURE_RETRY_AFTER_SECONDS` | **`30`** | `503 AUDIT_BACKPRESSURE` 応答時の `Retry-After` ヘッダ秒数（`1..3600`） |

### 2.2 インデックス限定クエリとプローブ障害時 Fail-Closed

- [`getUndeliveredBacklogStats`](../packages/persistence/common/src/repositories/outbox-and-realtime.ts) は `WHERE delivery_status IN ('pending', 'leased', 'failed')` に限定して `pending`, `leased`, `failed`, `undelivered`, `oldest_undelivered_at` を集計し、既存の `outbox_events_delivery_idx` インデックスを利用して配送済み（`'delivered'`）履歴の増加に左右されない。
- `mode === "enforce"` で DB プローブ自体がエラーとなった場合は **fail-closed（`active: true`, reason: `"probe_failed"`）** を返し、エラー結果はキャッシュしないため次回正常プローブで即回復する。

### 2.3 厳格な停止境界（Category A 停止 vs Category B 常時許可）

Capacity-Stop 発動時（`active === true`）、[`createAuditBackpressureGuard`](../packages/application/src/audit-backpressure.ts) は書込みトランザクションを開く **前に** 高リスク操作のみを HTTP **`503 AUDIT_BACKPRESSURE`**（`Retry-After`＋`Cache-Control: no-store`）／MCP **`McpToolExecutionError(503, "AUDIT_BACKPRESSURE")`** で拒否し、DB を 1 行も更新しない。**拒否イベントは `outbox_events` へ追記しない**（バックログ自己増幅の防止；代わりにガード内の `rejectedCount` カウンタおよび `GET /api/v1/admin/audit-backpressure` で観測可能）。

#### Category A — Capacity-Stop 時に Fail-Closed 停止（`503 AUDIT_BACKPRESSURE`）
- **権限・メンバー・管理変更**: `updateInstanceSignupPolicy`, `createWorkspace`, `updateWorkspaceSettings`, `addWorkspaceMember`, `updateWorkspaceMemberRole`, `removeWorkspaceMember`, `createWorkspaceInvitation`, `acceptInvitation`/`completeInvitedSignUp`/`consumeInvitationForUser`, `upsertProjectMember`, `updateProjectMemberRole`, `removeProjectMember`
- **プロジェクトライフサイクル・機密境界・構造複製**: `updateProject`（`visibility` 変更時のみ）, `archiveProject`, `restoreProject`, `deleteProject`, `cloneProject`, `applyProjectTemplate`
- **外部連携・鍵・スケジュール・公開ルール・AI設定**: `enableDevProject`, `updateDevProjectSettings`, `upsertProjectGithubWebhook`, `deleteProjectGithubWebhook`, `manageAutomation`（`op === "publish"` 時のみ）, `publishRuleDefinition`, `createScheduledJob`, `updateScheduledJob`, `deleteScheduledJob`, `updateAiSettings`
- **承認確定・委任設定**: `decideTaskApproval`, `upsertPolicy`, `setPolicyApprovers`, `answerApproval`, `reassignApproval`, `delegateApproval`, `executeOperation`
- **一括変更・エクスポート・インポート・破壊的削除**: `bulkEditTasks`, `startCsvExport`, `generateCsvExport`, `importProjectTasksCsv`, `deleteTask`, `deletePortfolio`, `purgeTrashItem`, `deleteAttachment`, `deleteNote`、および MCP 登録上の全 `riskLevel === "destructive"` ツール

- **AI担当者（ADR 0018、実装予定）** 登録、再開、期限延長、許可変更、資格発行、依頼・差し戻し、AI側の全要求（交換・読取・再送照会を含む）を停止する。拒否は既存カウンタに加え、配送キューから独立した永続監査ログに時刻・操作・検証済み主体・要求ID・理由を記録する。秘密値・本文を含めず、記録不能時も開示せず障害を通知する。

#### Category B — 障害復旧・セキュリティ統制・日常参照のため **常時継続**
- **AI担当者（ADR 0018、実装予定）** 個別・一括・CLI停止、人による取り上げ、失効・復元時の無効化は滞留中も実行する。通常の認可とローカル監査は維持し、外部配送完了を待たない。
- **セキュリティ即時封じ込め／復旧**: `setUserDisabled`, `revokeWorkspaceInvitation`, `revokeApprovalDelegation`, `cancelApprovalByActor`, `cancelOperation`, `withdrawDueChangeRequest`, `sign-out` / `revokeUserSessions`, `bootstrapInitialAdmin` / `external-admin`, `issuePasswordResetToken` / `completePasswordReset`, `manageAutomation(op === "stop")`
- **参照・検索・SSE・監査**: すべての読取 API・検索・SSE・`GET /api/v1/admin/audit-backpressure`・MCP 読取ツール（`whoami`, `list_tasks` 等）・ViewerToken/AuditViewer 参照・ヘルスチェック
- **通常の非高リスク編集**: 通常のタスク作成・更新・開始・コメント、プロジェクト公開範囲以外のメタ情報編集（`visibility` 不変の `updateProject`）、セクション/ステータス更新、Worker 自身の `outbox_events` 配送・`runExpirySweep`・`runRetentionOnce`

---

## 3. Verification Scope & Consequences

- **検証対象**: 単体テスト（[`tests/unit/stage5c-45-audit-backpressure.test.ts`](../tests/unit/stage5c-45-audit-backpressure.test.ts)）、SQLite & PostgreSQL 16/18 両実 DB 契約・MCP テスト（[`tests/contracts/stage5c-45-audit-backpressure.test.ts`](../tests/contracts/stage5c-45-audit-backpressure.test.ts)）、実 Retraced v1.13.1 停止・ドレイン自動回復テスト（[`tests/integration/retraced/stage5c-45-retraced-capacity-stop.test.ts`](../tests/integration/retraced/stage5c-45-retraced-capacity-stop.test.ts)）。
- **長期保全との分離**: 配送済みイベントの S3 Object Lock（WORM）アーカイブおよび `purgeDeliveredBefore` の未アーカイブ行削除抑止は、計画どおり `PR 46`（法規・保管要件確定後）に分離する。
