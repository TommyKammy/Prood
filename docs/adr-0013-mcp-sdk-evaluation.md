# ADR-0013: Stage 5C (`5C-01`) 共通 MCP Tool Registry 抽出 ＆ 公式 `@modelcontextprotocol/sdk` vs `fastmcp` 互換評価

- **Status**: Accepted (`2026-12-09`)
- **Scope**: Stage 5C PR 42（`5C-01`: MCP 共通 Tool Registry 抽出、共通 HTTP/セッション境界モジュール化、公式 `@modelcontextprotocol/sdk` 互換評価、次期移行 PR 42b 採否判断）
- **Baseline**: `origin/main` @ `1551f7af863f909ee6a1b607b1db409e69b46dcf`（Schema `v44`、`Eager Shell = 6,286 B` gzip）
- **Evaluation Packages**:
  - 現行ランタイム: `fastmcp` `4.30.0`（`@modelcontextprotocol/sdk ^1.32.2` を内部依存として内包）
  - 評価対象公式 SDK: `@modelcontextprotocol/sdk` `1.32.2`（`./server`：`McpServer` + `WebStandardStreamableHTTPServerTransport`）
  - スキーマ検証: `zod` `4.1.13`

---

## 1. Context

`docs/project-profile.md`（§3）および Composable Architecture Standard v0.1（`06_Application_Integration.md §2` / `AC-02`, `AC-04`, `AC-07`, `AC-08`, `AC-18`, `AC-39`, `AC-40`）では、以下が未決事項・課題として残っていた。

1. `packages/integrations/fastmcp/src/index.ts`（3,631 行）に **76 本の MCP ツール定義**（Zod スキーマ、スコープ、ハンドラ、AccessKit/OTel 呼出）と `fastmcp` トランスポート／セッション制御が密結合していた。
2. `06 §2` の Tool Registry 表要件（action/resource・スコープ・危険度・最大返却件数/出力バイト上限・必要承認・`ADR-036` 未開放理由の明示）が個別ファイル内で分散していた。
3. 本番 `/mcp` を `fastmcp` に留めるか、公式 TypeScript SDK（`@modelcontextprotocol/sdk`）へ移行するかについて、同一 fixture・実クライアント・OAuth/認可負の試験による客観的比較根拠が存在しなかった。

---

## 2. Architecture Refactor Applied in PR 42 (`5C-01`)

公開コントラクト・DB スキーマ（`v44`）・新規本番 npm 依存を増やさず、[`packages/integrations/fastmcp/src/`](../packages/integrations/fastmcp/src/) を 4 モジュールへ分離した（`1 PR = 1 delta`）。

1. [`types.ts`](../packages/integrations/fastmcp/src/types.ts): `McpToolMetadata`, `McpWithheldToolMetadata`, `ProodMcpToolRegistry`, トランスポート非依存の `McpToolExecutionError`（wire ペイロード `McpToolErrorPayload` 保持）を定義。
2. [`tool-registry.ts`](../packages/integrations/fastmcp/src/tool-registry.ts): `fastmcp` を一切 import せず、全 **76 本**（Core 68 + Knowledge 7 + Attachments 1）のツール定義・Zod v4 スキーマ・ハンドラ、`MCP_TOOL_CATALOG`、`MCP_TOOL_REQUIRED_SCOPES`、および `ADR-036` 保留中の `MCP_WITHHELD_TOOLS`（7 項目: `bulk_edit_tasks`, `bulk_delete_tasks`, `export_project_csv`, `delete_project`, `manage_github_webhook`, `manage_ai_settings`, `manage_workspace_members`）を集約。
3. [`http-session-guard.ts`](../packages/integrations/fastmcp/src/http-session-guard.ts): `Origin` 検査、OAuth Bearer 検証、`MCP_TOOL_REQUIRED_SCOPES` による事前 `403 insufficient_scope` 拒否、`ownerSubject` + `ownerClientId` セッション束縛（`403 -32003 SESSION_PRINCIPAL_MISMATCH`）、直列 POST キュー、idle TTL／トークン期限切れ／principal 上限・全体上限エビクション、`DELETE /mcp` を共通 `createProodMcpHttpHandler` へ抽出。
4. [`index.ts`](../packages/integrations/fastmcp/src/index.ts): `createProodMcpToolRegistry` + `createProodMcpHttpHandler` 上の薄い `FastMCP` バインディングへ縮約し、従来の全エクスポート互換を維持。
5. [`tests/helpers/mcp-official-sdk-server.ts`](../tests/helpers/mcp-official-sdk-server.ts): 同じ `createProodMcpToolRegistry` + `createProodMcpHttpHandler` を用いた `@modelcontextprotocol/sdk`（`McpServer` + `WebStandardStreamableHTTPServerTransport`、`maxToolInputElements: 10_000`）評価アダプタを構築。

---

## 3. Observed Empirical Comparison (`fastmcp 4.30.0` vs `@modelcontextprotocol/sdk 1.32.2`)

同一の Tool Registry（76 ツール）、同一の実 Better Auth OAuth 2.1 PKCE トークン、同一の `@modelcontextprotocol/sdk` `Client` + `StreamableHTTPClientTransport`、AccessKit `mode: "dual"`、SQLite / PostgreSQL 両実 DB を用いて比較検証を実施した（[`tests/unit/mcp-tool-registry.test.ts`](../tests/unit/mcp-tool-registry.test.ts), [`tests/contracts/mcp-sdk-parity.test.ts`](../tests/contracts/mcp-sdk-parity.test.ts)）。

| 評価観点 | `fastmcp` (`4.30.0`) | `@modelcontextprotocol/sdk` (`1.32.2`) | 観測結果・差異評価 |
| --- | --- | --- | --- |
| **76 ツール `tools/list` & JSON Schema 生成 (Zod `4.1.13`)** | 76/76 出力成功 | 76/76 出力成功 | 全 76 ツールの `name` / `description` / `annotations` / `inputSchema.type === "object"` / プロパティキー集合が **100% 一致** |
| **業務・検索・Dev Flow・Knowledge・Custom Fields・Profile 実行** | 全手順 `PASS` | 全手順 `PASS` | `whoami`, `create_task`（冪等リプレイ含む）, `start_task`（`PRD-1`）, `create_task_comment`, `create_note`, `create_custom_field`, `set_task_custom_fields`, `get_my_profile`, `list_attachments` すべて同一 JSON 応答 |
| **OAuth 2.1 / Scope / Origin / Session 束縛 / Eviction** | `401` / `403` / `404` 全合格 | `401` / `403` / `404` 全合格 | 共通 `createProodMcpHttpHandler` により 100% 同一挙動。無効化ユーザーの `/mcp` 遮断（`401`）も一致 |
| **業務認可エラー伝播 + AccessKit Dual** | `isError: true` (`403`/`404` `McpToolErrorPayload`) | `isError: true` (`403`/`404` `McpToolErrorPayload`) | Viewer 書込 `403 FORBIDDEN`、非公開プロジェクト非所属 `404 NOT_FOUND` が同一 JSON ペイロードで一致。AccessKit `mismatches = 0`, `errors = 0` |
| **`.strict()` 不正入力の wire 表現** | HTTP `200`, `isError: true`: `"Tool 'list_project_views' parameter validation failed: root: Unrecognized key: \"unexpected\"..."` | HTTP `200`, `isError: true`: `"MCP error -32602: Input validation error: Invalid arguments for tool list_project_views: Unrecognized key: \"unexpected\""` | **唯一の観測差異**: どちらも HTTP `200` + JSON-RPC `result.isError = true` だがエラー文言接頭辞が異なる（クライアント機能・認可には影響なし） |
| **入力要素数制限 / DoS 耐性 (`SEC-12`)** | 追加引数要素数制限は Zod 個別制約頼み | `McpServerOptions.maxToolInputElements` をネイティブ搭載 | 公式 SDK のほうが巨大 JSON ペイロード上限を一元強制しやすい |
| **依存関係・サプライチェーン (`AC-39`)** | `fastmcp` が `@modelcontextprotocol/sdk` に加え `execa`, `file-type`, `fuse.js`, `mcp-proxy`, `yargs`, `@apidevtools/swagger-parser`, `xsschema`, `uri-templates` 等を間接依存として抱える | ルート [`package.json`](../package.json) に既に存在（`^1.32.2`）し直接依存のみへ削減可能 | 公式 SDK 単一化により不要間接依存と二重保守パスを削減できる |

補足観測: 76 本の現行入力スキーマのうち、トップレベルで `.strict()` を持つものは 21 本（ほかネスト定義で `.strict()` 3 箇所）、非 strict は 55 本存在する。後方互換性の観点で PR 42 では既存スキーマの挙動を変更せず、PR 42b 移行または後続ハードニング時の検討事項として明記する。

---

## 4. Decision

**結論: 公式 `@modelcontextprotocol/sdk`（`1.32.2`）への本番トランスポート移行を「採用（GO）」とする。**
ただし、統合ロードマップの `1 PR = 1 delta` 原則に従い、以下のように 2 段階に分離して安全に移行する。

1. **PR 42（本 PR / `5C-01`）**: 共通 Tool Registry（76 ツール完全メタデータ＋`ADR-036` 留保リスト）と共通 `createProodMcpHttpHandler` 抽出、公式 SDK 評価ハーネス、全メタデータ／両 DB 比較パリティテスト、本 `ADR-0013` の確定までを実施（本番 `/mcp` は無リスクで現行 `fastmcp` 動作を維持）。
2. **PR 42b（`5C-01b`）**: 本番 [`apps/server/src/index.ts`](../apps/server/src/index.ts) の `/mcp` ハンドラを `@modelcontextprotocol/sdk` アダプタへ切り替え、`fastmcp` 依存を撤去して全契約・E2E・両実 DB CI で本番切替を完了する（上記 `.strict()` 入力エラー文言の軽微差のみ `PR 42b` リリースノートに明記）。

### 代替案・Rollback 方針

- **不採用案**: Tool Registry 抽出を行わず `fastmcp` のまま放置する案（PR 43 Enterprise IdP の `McpTokenVerifier` 分離や PR 45 Retraced Capacity-Stop の高リスク MCP ツール停止判定で 3,631 行への重複実装が生じるため不採用）。
- **Rollback**: 本番切替（PR 42b）後に予期せぬクライアント非互換が発覚しても、業務ロジックと HTTP/セッション境界は完全に分離済みであるため、`McpHttpHandler` 実装を差し替えるだけで即時ロールバック可能。
