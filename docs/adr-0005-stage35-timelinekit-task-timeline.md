# ADR-0005: Stage 3.5 — TaskPane 統合タイムラインへの TimelineKit 採用・配布取込・Migration v23 設計

> 現行の配布物と切戻し手順は [TimelineKit 0.5.1 の検証記録](timelinekit-v0.5.1.md) を参照。過去の [0.3.0 の導入とRCへの切戻し](timelinekit-rc-rollback.md) も保存している。以下は採用時の記録。

- **Status**: Accepted
- **Date**: 2026-12-03
- **Scope**: Stage 3.5（`TaskPane` のコメント＋アクティビティ履歴領域への `<timeline-kit>` 採用、Migration v23、統合タイムライン API・冪等送信・不透明カーソル、境界・CSP・WCAG 検証）
- **参照ベースライン**:
  - Prood: `main @ f951045`（PR #38 `fix/nobita-shadow-dom-shortcuts` マージ済み、DB スキーマ `v22`）
  - TimelineKit: `https://github.com/TommyKammy/TimelineKit.git` `425db30fa4ce8d9e2bbc171d9ec6c6c9fb261423`（PR #8 マージ済み、Issue #3・#4・#5・#6 すべて解決・CI 全成功、MIT ライセンス、外部ランタイム依存ゼロ）

## Context

Prood の `TaskPane` はこれまで、コメント一覧（全件取得）とアクティビティ履歴（最新 200 件）を別々の独自 DOM セクションで描画していた。Stage 3.5 では、`TaskPane` のコメント＋アクティビティ履歴領域に TimelineKit（`@timelinekit/core` / `@timelinekit/element` v1）を採用し、以下を同時に満たす。

1. **strict CSP 維持**: `default-src 'self'; frame-ancestors 'none'` を一切緩めない（TimelineKit #3 で `adoptedStyleSheets` 対応済み）。
2. **Node.js 22 LTS 互換**: Prood の CI・Docker・本番ランタイム（Node 22）で無改修のまま動作させる（TimelineKit #4 で `engines.node >= 22.0.0` 対応済み）。
3. **既存機能の維持**: コメントの plain-text 投稿、冪等送信・結果不明時の照会/再送、不透明カーソルによるページング、アクティビティ統合に加え、既存の **コメント編集（`expectedVersion` 楽観ロック）** と **コメント削除**（投稿者本人またはワークスペース管理者）を維持する（TimelineKit #5 `entryActions` 対応済み）。
4. **テーマ・アクセシビリティ整合**: Prood の手動 Light / Dark テーマトークンを `--timeline-*` 公開 CSS 変数（TimelineKit #6 追加分を含む）へ接続し、WCAG AA（コントラスト 4.5:1 以上）・キーボード操作・focus リングを満たす。
5. **共通シェル予算の維持**: `@timelinekit/*` と `@prood/feature-task-timeline/browser` は遅延チャンクに隔離し、`apps/web` の eager シェルへの混入を 0 B に保つ。

なお、ガントチャート型の Timeline ビュー（`packages/features/timeline`）は対象外であり、`@timelinekit/nobita-adapter` による v2 リッチ返信は Stage 4.5〜5 以降の任意拡張とする。

---

## Decision

### 1. 依存取込方式：固定コミットからのローカル tarball Vendoring（`packages/vendor/*.tgz` + `pnpm.overrides`）

Nobita / Draflow（ローカルパッチが必要なためソース展開）とは異なり、TimelineKit は Prood 要件（#3〜#6）がすべて上流 `425db30fa4ce8d9e2bbc171d9ec6c6c9fb261423` に取り込まれておりローカルパッチが不要である。また TimelineKit の開発・ビルド基盤は Node 24+ を要求するため、Prood 側（Node 22 CI / Docker）で再コンパイルせず、上流が `pnpm verify:consumers` で保証する配布契約（ビルド済み ESM + `.d.ts` + `schema/` + `LICENSE`）をそのまま取り込む。

- **配置ファイル**:
  - `packages/vendor/timelinekit-core-0.0.0.tgz`
    - Size: `130,734 B`
    - SHA-256: `a09600e7e83e247ba3e0d4f4cded251da2680941d3205a7827b97327c0c380d2`
  - `packages/vendor/timelinekit-element-0.0.0.tgz`
    - Size: `85,113 B`
    - SHA-256: `1940063c28c8c301e38e6dded3ee200881f59300a4b57177b487986eea5b5460`
  - `packages/vendor/timelinekit-UPSTREAM.json`（上流リポジトリ、固定コミット SHA、pack 環境、SHA-256 を記録）
- **依存解決**:
  - ルート `package.json` の `pnpm.overrides` で `"@timelinekit/core": "file:./packages/vendor/timelinekit-core-0.0.0.tgz"` を指定し、`@timelinekit/element` tarball が宣言する `@timelinekit/core@0.0.0` を外部レジストリへ問い合わせずローカル tarball へ解決する。
  - 利用する公開 entry は `@timelinekit/core`、`@timelinekit/core/controller`、`@timelinekit/element`、`@timelinekit/element/define`（ブラウザ専用）、`@timelinekit/element/locales/ja` のみに限定し、`dist` 内部への深い import を禁止する。

### 2. パッケージ境界（`scripts/check-boundaries.mjs` 強制）

- 新規機能パッケージ `packages/features/task-timeline`（`@prood/feature-task-timeline`）を設け、`./browser` サブパスから `<timeline-kit>` ラッパーと HTTP `TimelineProvider` をエクスポートする。
- `@timelinekit/core`（純粋 ES2022・外部依存ゼロ・`node:*` なし）：`packages/contracts`、`packages/application`、`packages/features/task-timeline/browser` で利用可。**`apps/web` の eager シェルグラフへの混入は禁止**。
- `@timelinekit/element`（ブラウザ専用 Web Component）：`packages/features/task-timeline/browser` からのみ import 可。**`packages/domain`、`packages/contracts`、`packages/application`、`packages/persistence/*`、`packages/integrations/*`、`packages/features/*/server`、`apps/server`、`apps/worker`、および `apps/web` の eager シェルからの import を `pnpm check:boundaries` で禁止する**。
- `apps/web/src/task-pane.ts` は `@prood/feature-task-timeline/browser` を `dynamic import()` のみで遅延読込する。

### 3. DB スキーマ拡張（Migration `v23`: `0023_task_timeline_cursors_and_submissions`）

保護対象親テーブル（`workspaces` / `projects` / `users` / `tasks`）には一切手を入れず、SQLite / PostgreSQL 共通で子テーブル 2 つを追加する。

1. **`timeline_cursors`**（サーバー乱数・不透明ページングカーソル）
   - `token TEXT PRIMARY KEY`（32 byte 暗号論的乱数 base64url。内部位置・件数・主体を埋め込まない）
   - `workspace_id`, `task_id`, `viewer_user_id`, `view_id`, `access_version`, `filter_json`, `upper_sort_key`, `last_sort_key`, `expires_at`, `created_at`
   - 継続ページ取得ごとに新しい `token` を発行し、旧 `token` は再利用しない。期限切れや `access_version` 不一致は `CURSOR_EXPIRED`、別 `viewer` / `task` / `filter` 不一致は `CONTRACT_INVALID` で明示拒否する。
2. **`timeline_comment_submissions`**（コメント投稿の冪等確定状態機械）
   - 主キー: `(workspace_id, actor_user_id, submission_id)`
   - カラム: `task_id`, `audience`（`'participants' | 'internal'`）, `body_format`（`'plain'`）, `request_fingerprint`, `status`（`'committed' | 'rejected'`）, `comment_id`（`ON DELETE SET NULL`）, `committed_at`, `rejected_code`, `rejected_message`, `created_at`
   - 本文は CRLF / CR を LF へ統一し **trim しない**（空白のみは拒否）。UTF-8 バイト長は `LIMITS.plainCommentBytesMax`（16 KiB）以内。
   - 同一 `(workspace_id, actor_user_id, submission_id)` の再送は fingerprint 一致時に保存済み terminal `SubmissionStatus` を返し（コメントが後から削除されても terminal receipt は維持）、不一致時は `409 IDEMPOTENCY_CONFLICT` を返す。
   - 照会（`getSubmissionStatus`）はタスク閲覧権限（`read`）で認可し、投稿権限を失った後でも結果閲覧が可能なら receipt を返す（Provider Guide C06）。未記録の `submissionId` は 404 ではなく `{ status: 'unknown' }` を返す（C04 再送フロー対応）。

### 4. 統合タイムライン API・投影・`projectionVersion` / `accessVersion`

既存の `/api/v1/tasks/:taskRef/comments`（CRUD + MCP `list_task_comments`）および `/api/v1/tasks/:taskRef/activity` は後方互換のため維持しつつ、以下の統合タイムラインエンドポイントを追加する。

- `GET /api/v1/tasks/:taskRef/timeline`（`cursor`, `limit`, `eventTypes`）→ `{ contractVersion, page: TimelinePage }`
- `POST /api/v1/tasks/:taskRef/timeline/comments`（closed DTO: `{ submissionId, audience, body: { format: "plain", text } }` のみ受理。未知キーや `actor` 偽装は拒否）→ `{ contractVersion, submission: SubmissionStatus }`
- `GET /api/v1/tasks/:taskRef/timeline/submissions/:submissionId` → `{ contractVersion, submission: SubmissionStatus }`

投影規則:
- **Scope**: `{ tenantId: workspaceId, subject: { type: "task", id: task.id } }`
- **順序**: 確定登録順の降順（`strictUtcIso(recordedAt) + "|" + id` の降順）。
- **コメント行（`task_comments`、`includeDeleted: true`）**:
  - `id = comment.id`、`family = "comment"`、`eventType = "comment.created"`（TimelineKit 標準イベント種別）、`audience = "participants"`、`projectionVersion = comment.version`。
  - 既存の `updateWithVersion` / `softDelete` がともに `version = version + 1` を原子的に実行するため、編集・削除のたびに `projectionVersion` が確実に単調増加する。
  - 削除済み（`deleted_at IS NOT NULL`）の行は `contentState = "deleted"` とし、`content` を省略、`actor = { kind: "system", label: "System" }`・`summary = "Deleted"` として本文・メンション・作成者 ID を一切含めない。
- **アクティビティ行（`outbox_events`）**:
  - 対象タスクのアクティビティを `family = "activity"`、`contentState = "visible"`、`content = { kind: "activity" }` として統合する。
  - `task.comment.created` / `task.comment.updated` / `task.comment.deleted` はコメント行側で表現するため統合タイムラインのアクティビティからは除外する（重複行の排除と、削除済みコメントの `bodyPreview` 漏洩防止）。
- **`accessVersion`**:
  - 応答の `accessVersion` は閲覧者のプロジェクト権限（`effectiveProject.id`・`role`・`wsAdmin`）から算出する。コメントの追加・編集・削除では変更せず、権限変更時には表示と下書きを破棄する。
  - カーソルの保存・検証時だけ、権限に削除済みコメントの件数と ID・版のダイジェストを加える。削除前のカーソルは HTTP 410 で失効させ、再読込時には本文・著者を含まない削除表示を返す。

### 5. `TaskPane` 統合（`<timeline-kit>`・`entryActions`・テーマ）

- `readonly`・`theme`・`locale`・`entryActions` を実行中に動的に切り替えるため、`<timeline-kit>`（`@timelinekit/element/define`）を使用する。
- 日本語ロケール（`locale === "ja"`）では `dictionary: ja`（＋ Prood 固有 `eventType.*` ラベル）と `locale = "ja-JP"` を明示設定する。英語ロケールでは既定英語辞書＋Prood 固有 `eventType.*` ラベルを設定する。
- **編集・削除（`entryActions`）**:
  - `contentState === "visible"` かつ `family === "comment"` かつ `!readonly` かつ **投稿者本人またはワークスペース管理者（`isWorkspaceAdmin`）** の行にのみ「編集」「削除」を返す（Prood 現行のサーバー認可と一致）。
  - `onSelect` で **shadow root の外**に Prood 側の編集フォーム／削除確認 UI を開き、既存の `PATCH` / `DELETE /api/v1/tasks/:taskRef/comments/:commentId`（`expectedVersion` 付き）を実行する。成功時は `element.refresh()`、409 競合時は Prood 側エラー表示＋`element.refresh()` を行う。
- **テーマトークン**:
  - `<timeline-kit>` のホスト要素に `--timeline-background` / `--timeline-surface` / `--timeline-text` / `--timeline-muted` / `--timeline-border` / `--timeline-control-border` / `--timeline-accent` / `--timeline-on-accent` / `--timeline-internal-background` / `--timeline-font-family` / `--timeline-radius` を `--prood-*` トークンからマッピングし、`document.documentElement.dataset.theme` の変更に連動して `theme` 属性（`light` / `dark`）を同期する。

---

## Consequences

- Prood は strict CSP（`default-src 'self'; frame-ancestors 'none'`）および Node 22 LTS 互換性を一切損なわずに `<timeline-kit>` を導入できる。
- 共通シェルバンドル（`pnpm measure:shell`）は 0 B 増に維持され、`@timelinekit/element` のサーバー側／eager shell 混入は `pnpm check:boundaries` で機械的に阻止される。
- 将来 Stage 4.5 以降で npm 公開版や v2 リッチ返信へ移行する際も、公開 entry・Provider 契約・CSS 変数の境界が保たれているため最小差分で移行できる。
