# ADR-0007: Draflow R2 ルール・決定表公開（Headless API・D-R2-4・境界変更通知）

- **Status**: Accepted
- **Date**: 2026-12-06
- **Scope**: Draflow R2-P1 / R2-P2 — ワークスペース別ルール・決定表リビジョン保存、Headless 公開／一覧／取得 HTTP API、PO 決定 D-R2-4 / D-R2-5 / D-R2-6、および Draflow CI 固定コミット境界の運用規約
- **Extends**: [ADR-0002](./adr-0002-worker-and-draflow-boundary.md), [ADR-0006](./adr-0006-stage4-draflow-phase9-10-and-schema.md)
- **参照ベースライン**:
  - Draflow: `main @ 8d8c733`（R2-P2 / PR #116 マージ後、`@draflow/host-conformance@0.4.0`・`@draflow/rules@0.1.0`）
  - Prood: R2-P1 `main @ 1a90f32`（PR #48、Draflow CI `prood-integration` 固定コミット）→ R2-P2（本 ADR）

---

## 1. Draflow R2 の結果

1. **パッケージ・契約の到達点**:
   - `@draflow/host-conformance@0.4.0`（66/66 合格、`skipped` 0 件）と `@draflow/rules@0.1.0` を Prood に取り込み、SQLite と PostgreSQL の両方で継続検証している。
   - Draflow 側の `prood-integration` CI は Prood `1a90f32` を固定し、`apps/server/test/r2.test.mjs` により以下を SQLite・PostgreSQL 両方で検証完了している（`skipped` なし）：
     - 決定表の公開と 4 承認経路への振り分け
     - 保存テスト不合格時の公開停止（非保存）
     - revision 1 で待機中の run が revision 2 公開・プロセス再起動後も revision 1 のまま進行すること
2. **公開処理の不変条件（D-R2-5・Draflow ADR 0005）**:
   - **保存と公開の責務**: ルール（`draflow.rule`）および決定表（`draflow.decisionTable`）の正本保存・公開は Prood 側（`published_rule_revisions`・Migration v28）が担う。
   - **検証**: 公開前に `@draflow/rules/manage` の `checkPublication` を実行し、定義妥当性・直前リビジョンとの連続性・保存テスト（任意 `draflow.ruleTests`）を検証する。拒否時は DB へ一切書き込まず、`checkPublication` が返した `reasons` の並び順をそのまま返す。
   - **直列化**: PostgreSQL では `(workspace_id, rule_id)` 単位のトランザクション内アドバイザリロック（`pg_advisory_xact_lock`）、SQLite では `BEGIN IMMEDIATE` ＋ `UNIQUE (workspace_id, rule_id, revision)` による競合リトライで同時公開を直列化する。
   - **不変・非削除**: 公開済みリビジョンは変更・削除しない（削除 API を設けない）。
   - **監査**: 公開成功時は同一トランザクション内で `outbox_events` に `rule.definition.published`（`action: "rule.publish"`, `targetType: "rule_definition"`, `targetId: "<ruleId>@<revision>"`）を記録する。
   - **画面非作成（D-R2-6）**: R2 では管理画面・決定表編集 UI を追加せず、Headless API のみを提供する（画面は R1c 以降で扱う）。

---

## 2. 既存 2 ルールの扱い（PO 決定 D-R2-4）

以下の 2 ルールは R2 規約（`@draflow/rules/manage` の `computeContentDigest`）導入以前から固定参照されている Prood 組み込み revision 1 ルールである。

| `ruleId` | `revision` | 固定 `contentDigest` |
|---|---|---|
| `due-change.long-delay-route` | `1` | `sha256:8aa31896db19581f8a8743f283375031bfe96d3476adaec7e4f30b9a735fe257` |
| `agent-change.route` | `1` | `sha256:34fb4a031aa016bbfa922c20278d74f677bedc227314a11b59de68f29e84752c` |

- **非規約 digest の維持**: これら 2 つの `contentDigest` は正規化 JSON 規約より前の `JSON.stringify` に対する SHA-256 であり、`@draflow/rules/manage` の `computeContentDigest(definition)` とは一致しない。D-R2-4 に従い、revision 1 を規約 digest で公開し直すことはせず、既存の digest をそのまま維持する（実装注記は `packages/application/src/draflow-adapter.ts` および `packages/application/src/work/rule-publication-use-cases.ts` に明記）。
- **一覧・取得 API での返却**: Headless API の一覧（`GET .../revisions`）および取得（`GET .../revisions/1`）でも、全ワークスペースにおいて両ルールを revision 1（`publishedBy: "system"`, `publishedAt: 0`）として返す。応答には規約外 digest であることを明示する `legacyDigest: true` を付与する（通常公開されたリビジョンは `legacyDigest: false`）。
- **後続リビジョン**: 同じ `ruleId` で revision 2 以降を管理者が公開した場合、revision 1 は D-R2-4 のまま保持され、revision 2 以降が規約 digest（`legacyDigest: false`）で追記される。

---

## 3. Headless 公開・参照 HTTP API

すべてのエンドポイントは Better Auth セッション認証必須、`Cache-Control: no-store`、Cloudflare Workers 可搬層（`apps/server/src/routes/rules.ts`）に実装する。

### エンドポイント一覧

| 操作 | Method & Path | 権限 | 成功応答 |
|---|---|---|---|
| **公開** | `POST /api/v1/workspaces/:workspaceId/rules/publish` | **無効化されていないワークスペース `admin` のみ**（判定は `publishRuleDefinition` ユースケースに一元化し、ルート側でロール判定を重ねない） | `201 Created`: `{ contractVersion: 1, status: "published", id, revision, contentDigest }` |
| **revision 一覧** | `GET /api/v1/workspaces/:workspaceId/rules/:ruleId/revisions` | 当該ワークスペースの有効なメンバー（`admin` / `member` / `viewer`。非メンバーは存在秘匿で `404`） | `200 OK`: `{ contractVersion: 1, workspaceId, ruleId, revisions: [{ revision, contentDigest, publishedBy, publishedAt, legacyDigest }] }`（`revision` 昇順） |
| **revision 取得** | `GET /api/v1/workspaces/:workspaceId/rules/:ruleId/revisions/:revision` | 当該ワークスペースの有効なメンバー（非メンバーは `404`） | `200 OK`: `{ contractVersion: 1, workspaceId, id, revision, definition, contentDigest, publishedBy, publishedAt, legacyDigest, tests? }`（存在しない ID / revision は `404`） |

### リクエスト制約・拒否応答・禁止事項

- **本文サイズ上限**: `POST .../rules/publish` のリクエスト本文は **256 KiB**（`MAX_RULE_PUBLISH_BODY_BYTES`）を上限とし、超過時はストリーム読み取り段階で打ち切って `413 PAYLOAD_TOO_LARGE` を返す。構造上限（`maxRows` や条件数等）は `checkPublication` が検証する。
- **入力形式**: `Content-Type: application/json` のオブジェクトで、許可キーは `definition`（必須、wrapper なしの `draflow.rule` または `draflow.decisionTable`）と `tests`（任意、`draflow.ruleTests`）のみ。不正 JSON・未知キー・`definition` 欠落は `400 VALIDATION_ERROR`。
- **拒否応答と HTTP ステータス**: 拒否時は DB へ何も保存せず、`{ contractVersion: 1, status: "refused", reasons, error }` を返す（`reasons` は use case が返した並び順のまま、`error.details.reasons` にも同一配列を含める）：
  - `403 Forbidden`: `forbidden`（非 `admin`・無効化済み `admin`・別ワークスペース利用者。なお Better Auth セッション層で無効化が検知された場合は `401 UNAUTHORIZED` で遮断され、キャッシュ済みセッション等でルート・ユースケースへ到達した場合も `403` / `reasons: ["forbidden"]` で拒否される）
  - `409 Conflict`: `revision_conflict` / `already_published` / `revision_not_newer`
  - `422 Unprocessable Entity`: `invalid_definition` / `id_mismatch` / `invalid_tests` / `tests_failed`
- **`latest` 解決の禁止**: `:revision` は正の整数（`/^[1-9]\d*$/` かつ `<= 2147483647`）のみを受け付ける。`latest` を含む非整数指定は `404 NOT_FOUND` とし、最新版を暗黙解決するエンドポイントは設けない（Workflow の固定参照は常に `(ruleId, revision, contentDigest)` で指定する）。

---

## 4. Draflow CI 境界の変更通知ルール

Draflow の CI（`prood-integration`）は固定コミットの Prood を checkout し、以下のシンボル・モジュールを直接 import している。

1. `packages/application/dist/index.js`: `createDraflowHostAdapter`、`createWorkflowApprovalUseCases`、`createWorkUseCases`、`createSystemIdGenerator`、`deliverNext`
2. `apps/server/dist/index.js`: `selectDatabaseClient`、および `packages/persistence/postgres/dist/index.js`
3. `tests/contracts/prood-conformance-host.ts`: `openProodConformanceHost`
4. `tests/contracts/prood-u01-app.ts`: `openProodU01App`

上記いずれかの名前・引数・戻り値の型（同期値から `Promise` への変更を含む）を変更する場合は、**PR 本文に「Draflow への影響」セクションを必ず明記**し、Draflow の試験を壊す変更は実装前に Draflow 側へ事前連絡する。
