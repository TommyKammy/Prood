# ADR-0013: Stage 5C (`5C-01` / `5C-01b`) 共通 MCP Tool Registry 抽出 ＆ 公式 `@modelcontextprotocol/sdk` 本番移行評価・実測記録

- **Status**: Accepted & Implemented (`PR 42`: `2026-12-09`、本番切替 `PR 42b`: `2026-12-09`)
- **Scope**:
  - `PR 42`（`5C-01`）：MCP 共通 Tool Registry 抽出、共通 HTTP/セッション境界モジュール化、公式 `@modelcontextprotocol/sdk` 互換評価、次期移行判断
  - `PR 42b`（`5C-01b`）：本番 `/mcp` ハンドラの `@prood/integration-mcp-sdk`（`@modelcontextprotocol/sdk ^1.32.2`）への切替、`fastmcp` 依存の完全撤去、撤去直前 OTel スパン直接比較、リリースノート／ロールバック手順確定
- **Baseline**: `origin/main` @ `1551f7af863f909ee6a1b607b1db409e69b46dcf`（`5C-01` 基準）/ `origin/main` @ `f1b9fc8aac0c87898ec189601e99ef12f8af53d3`（`5C-01b` 基準・Schema `v44`、`Eager Shell = 6,286 B` gzip）
- **Evaluation Packages**:
  - 旧ランタイム（`5C-01b` にて撤去済み）: `fastmcp` `4.30.0`
  - 採用本番 SDK: `@modelcontextprotocol/sdk` `1.32.2`（`./server`：`McpServer` + `WebStandardStreamableHTTPServerTransport`、`@prood/integration-mcp-sdk`）
  - OTel エクスポータ / スキーマ検証: `@prood/integration-otel` `0.0.1`（OTLP/HTTP JSON）、`zod` `4.1.13`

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

---

## 5. Stage 5C PR 42b (`5C-01b`) 本番切替 ＆ FastMCP vs 公式 SDK OTel スパン直接比較

`fastmcp` 依存の撤去前に、旧実装（`@prood/integration-fastmcp` / `fastmcp 4.30.0` @ `main f1b9fc8`）と切替後の本番実装（`@prood/integration-mcp-sdk` / `@modelcontextprotocol/sdk 1.32.2`）を**同一 fixture・同一計測設定・同一実クライアント・同一ローカル OTLP Collector** 上で並走比較し、すべての代表シナリオ（成功・認可拒否・例外・入力エラー・セッション終了）で実際に収集された OTel スパンを直接比較した。

### 5.1 計測環境・対象コミット・計測設定
- **計測日時 / 実行環境**: `2026-12-08T19:46:26Z`（`Node.js v22.23.0` / `pnpm v10.34.9` / `darwin/arm64`）
- **対象コミット**:
  - 比較基準（旧 FastMCP 実装）: `main @ f1b9fc8aac0c87898ec189601e99ef12f8af53d3`（[`@prood/integration-fastmcp`](../package.json) 撤去直前の同一ワークツリー状態）
  - 比較対象（新公式 SDK 実装）: `feat/stage5c-01b-official-mcp-sdk-switch`（[`packages/integrations/mcp-sdk`](../packages/integrations/mcp-sdk/src/index.ts)）
- **同一構成・計測設定**:
  - HTTP アプリ／ルーティング: 実 [`createApp`](../apps/server/src/app.ts) + `createNodeAppListener`（`127.0.0.1:0` エフェメラルポート）
  - 認可／認証／DB: SQLite（`db.migrate()`）・Better Auth OAuth 2.1 PKCE 実トークン・`createProodAccessKitEvaluator({ mode: "dual" })`
  - クライアント: `@modelcontextprotocol/sdk` `Client` + `StreamableHTTPClientTransport`（HTTP 境界拒否 S3/S4 および S7 明示 `DELETE /mcp` は実 HTTP `fetch`）
  - OTel エクスポータ: `createOtelTelemetry({ enabled: true, serviceName: "prood-otel-compare", tracesEndpoint: "http://127.0.0.1:<port>/v1/traces", metricsEndpoint: "http://127.0.0.1:<port>/v1/metrics", sampleRate: 1, exportIntervalMs: 60_000 })` によりローカル HTTP Collector へ OTLP/HTTP JSON を実送信し、各シナリオ直後に `await telemetry.flush!()` で排出・回収。

### 5.2 可変フィールドの正規化方法 ＆ 機密情報除外検証
比較の再現性を担保するため、生 OTLP トレース JSON（`resourceSpans[].scopeSpans[].spans[]`）から以下の可変項目のみを決定的に正規化し、それ以外の全構造（スパン件数・名前・`kind`・`status.code`・`status.message`・ソート済み全属性）を厳密比較した。
1. **`traceId`**: シナリオが外部 W3C `traceparent`（`00-11223344556677889900aabbccddeeff-1111222233334444-01`）と一致した場合は `"trace#ext"`、新規生成されたトレースは出現順に `"trace#1"`, `"trace#2"`, ... へ正規化。
2. **`spanId` / `parentSpanId`**: 外部 `traceparent` の親スパン ID 一致時は `parentRef: "ext-parent"`（`EXTERNAL_TRACEPARENT`）、同一バッチ内スパン一致時は `"span#k"`（`SPAN:<parentName>`）、`parentSpanId` 未設定時は `null`（`NONE`）へ正規化。
3. **`startTimeUnixNano` / `endTimeUnixNano`**: 全スパンで `0n < startTimeUnixNano <= endTimeUnixNano`（BigInt）をアサートした上で可変ナノ秒比較から除外。
4. **`prood.correlation_id`**: 各シナリオで明示的な固定 `x-correlation-id` ヘッダ（`cid-s1-*` 〜 `cid-s7-*`）を送信し、セットアップ時の非同期 `GET /mcp` SSE 完了イベント（`cid-setup`）が後続シナリオに混入しないよう分離。
5. **機密カナリア非含有検証**: 全シナリオの生 OTLP JSON ペイロード全文に対し、4 種の実 OAuth Bearer JWT、不正 Bearer 署名（`invalid-canary-sig`）、`Cookie: prood_session=secret-cookie-canary`、引数・例外内の `sk-task-secret-1234567890` / `sk-err-secret-1234567890`、各種メールアドレス、および発行済み `mcp-session-id` が一切出現しないことを検証（例外メッセージは `Bearer [REDACTED] [REDACTED_KEY] [REDACTED_EMAIL]` へマスク確認）。

### 5.3 シナリオ別 OTel スパン実測比較結果（FastMCP 4.30.0 vs 公式 SDK 1.32.2）

| シナリオ | 実行内容・条件 | 収集スパン件数 & 名前（旧 / 新） | 親子関係 (`traceRef` / `parent`) | ステータス ＆ 主な属性（旧 / 新） | 例外記録 ＆ 機密除外 |
| --- | --- | --- | --- | --- | --- |
| **S1: 成功（計装済みツール）** | `get_my_profile` 実行＋W3C `traceparent` 付与（`200`） | **2件 / 2件**: `mcp.tool.get_my_profile`, `http POST` | `mcp.tool.get_my_profile`: `trace#1` / `NONE`（独立トレース）<br>`http POST`: `trace#ext` / `EXTERNAL_TRACEPARENT` (`ext-parent`) | 双方完全一致:<br>`mcp.tool.get_my_profile` (`kind:2`, `status:1`, `prood.channel:"mcp"`)<br>`http POST` (`kind:2`, `status:1`, `http.route:"/mcp"`, `http.response.status_code:200`, `prood.channel:"mcp"`) | 例外なし／トークン・メール非含有 |
| **S2: 成功（非計装ツール）** | `create_task` に `sk-task-secret-1234567890 alice@example.com` 相当タイトルを含めて成功（`200`） | **1件 / 1件**: `http POST` のみ（**`mcp.tool.*` は非排出**） | `trace#1` / `NONE` | 双方完全一致 (`status:1`, `http.response.status_code:200`, `http.route:"/mcp"`, `prood.channel:"mcp"`) | 例外なし／タイトル内の鍵・メール・JWT 一切非含有 |
| **S3: HTTP 認証拒否 (`401`)** | 改ざん Bearer JWT + `Cookie: prood_session=secret-cookie-canary` で `POST /mcp` | **1件 / 1件**: `http POST` のみ（**`mcp.tool.*` は非排出**） | `trace#1` / `NONE` | 双方完全一致 (`status:1` ※5xx未満のためOK, `http.response.status_code:401`, `prood.channel:"mcp"`) | 例外属性なし／Bearer 署名・Cookie 値一切非含有 |
| **S4: HTTP スコープ拒否 (`403`)** | `prood:read` トークンで `create_task` 呼出 → `createProodMcpHttpHandler` で事前拒否 | **1件 / 1件**: `http POST` のみ（**`mcp.tool.*` は非排出**） | `trace#1` / `NONE` | 双方完全一致 (`status:1`, `http.response.status_code:403`, `prood.channel:"mcp"`) | 例外属性なし／トークン一切非含有 |
| **S5a: 業務認可拒否（Viewer）** | Viewer 権限で非計装 `create_task` 実行 → `isError: true` (`403 FORBIDDEN`) | **1件 / 1件**: `http POST` のみ（**`mcp.tool.*` は非排出**） | `trace#1` / `NONE` | 双方完全一致 (`status:1`, `http.response.status_code:200`, `prood.channel:"mcp"`) | JSON-RPC `isError` のため HTTP スパンは `200`/`status:1`／機密非含有 |
| **S5b: 業務認可拒否（`get_my_profile`）** | 非所属 Outsider が `get_my_profile(workspaceId)` 呼出 → `result.ok: false` → `isError: true` (`404 NOT_FOUND`) | **2件 / 2件**: `mcp.tool.get_my_profile`, `http POST` | `mcp.tool.get_my_profile`: `trace#1` / `NONE`<br>`http POST`: `trace#2` / `NONE` | 双方完全一致:<br>`mcp.tool.get_my_profile` (`status:2 [ERROR]`, `statusMessage:null`, `prood.channel:"mcp"`)<br>`http POST` (`status:1`, `http.response.status_code:200`) | 想定内 `{ ok: false }` 終了のため `exception.*` 未記録（正常）／機密非含有 |
| **S5c: ツール内予期せぬ例外** | `get_my_profile` 内の 2 回目 `uow.run` で機密カナリア入り `Error` を送出 | **2件 / 2件**: `mcp.tool.get_my_profile`, `http POST` | `mcp.tool.get_my_profile`: `trace#1` / `NONE`<br>`http POST`: `trace#2` / `NONE` | 双方完全一致:<br>`mcp.tool.get_my_profile` (`status:2 [ERROR]`, `statusMessage:"Error"`, `prood.channel:"mcp"`)<br>`http POST` (`status:1`, `http.response.status_code:200`) | 双方 **`exception.type: "Error"`**・**`exception.message_redacted: "Error: unexpected db crash Bearer [REDACTED] [REDACTED_KEY] [REDACTED_EMAIL]"`** を記録。切替後の公式 SDK ラッパでも非 `McpToolExecutionError` 例外を `500 INTERNAL_ERROR` (`error.generic`) へマスクして返却し、クライアント応答・OTLP ともに生カナリア 0 件 |
| **S6a: 入力エラー（`.strict()`）** | `list_project_views` に未定義キー（`sk-*` カナリア入り）を渡す（`isError: true`） | **1件 / 1件**: `http POST` のみ（**`mcp.tool.*` は非排出**） | `trace#1` / `NONE` | 双方完全一致 (`status:1`, `http.response.status_code:200`, `prood.channel:"mcp"`) ※wire 文言接頭辞のみ既知差異 | 例外属性なし／入力内 `sk-*` カナリア非含有 |
| **S6b: 入力エラー（計装済みツール）** | `get_my_profile({ workspaceId: 12345 })` 型不一致（`isError: true`） | **1件 / 1件**: `http POST` のみ（**トランスポート Zod 検証で拒否されるため `mcp.tool.get_my_profile` スパンは非排出**） | `trace#1` / `NONE` | 双方完全一致 (`status:1`, `http.response.status_code:200`, `prood.channel:"mcp"`) | 例外属性なし／ツールハンドラ未到達を確認 |
| **S7: セッション終了（`DELETE`）** | `POST initialize` → `DELETE /mcp` → 後続 `POST tools/list` (`404`) | **3件 / 3件**: `http POST`, `http DELETE`, `http POST` | 各 `trace#1..#3` / `NONE` | `http POST (init)`: 双方 `200`/`status:1`<br>`http DELETE`: **旧 `204` / 新 `200`**（双方 `status:1`）<br>`http POST (after)`: 双方 `404`/`status:1` | 全リクエストで **`mcp-session-id`・トークン非含有** |

### 5.4 OTel 差異の評価と再現コマンド
1. **差異の判断**: S1〜S6b にわたり、OTel スパンの件数・スパン名・`kind`・親子関係（外部 `traceparent` 伝播含む）・`statusCode`・`statusMessage`・属性集合・`exception.type` / `exception.message_redacted`・機密スクラビングは **100% 一致（差異 0 件）** であった。`S7` における唯一の差異は `http DELETE /mcp` の応答ステータスコード（旧 `fastmcp`: `204` vs 新公式 SDK: `200`）のみであり、双方 MCP Streamable HTTP 仕様上の正当な 2xx 成功終了および削除後 `404` を満たしている。
2. **非排出・独立トレース挙動に関する注記**:
   - `S2` / `S3` / `S4` / `S5a` / `S6a` / `S6b` で `mcp.tool.*` スパンが排出されないこと、および `mcp.tool.get_my_profile`（PR 41 時点の唯一ツール内スパン）が `parentTraceparent` を受け取らず独立トレースとして出力されることは、**旧 `fastmcp` と切替後公式 SDK の双方で共通した既存の計装仕様**であり、`5C-01b`（トランスポート移行、`1 PR = 1 delta`）での劣化や差異ではない。
3. **再現コマンド**:
   - 切替後本番ハンドラの OTel・契約継続検証（CI の SQLite ＆ PostgreSQL 16/18 で自動実行）:
     ```bash
     PROOD_TEST_DB=sqlite pnpm vitest run --project db-contracts tests/contracts/mcp-sdk-parity.test.ts
     PROOD_TEST_DB=postgres DATABASE_URL=postgres://... pnpm vitest run --project db-contracts tests/contracts/mcp-sdk-parity.test.ts
     ```
   - 旧 `fastmcp 4.30.0` ベースラインとの対照再実行を行う場合: `git worktree add /tmp/prood-fastmcp-base f1b9fc8aac0c87898ec189601e99ef12f8af53d3` から `@prood/integration-fastmcp` を参照し、上記と同じ `createApp` + `createOtelTelemetry({ sampleRate: 1 })` 条件で比較可能。

---

## 6. PR 42b (`5C-01b`) リリースノート ＆ ロールバック手順

### リリースノート（クライアント互換上の既知の変更点）
1. **`.strict()` ／ Zod 入力バリデーションエラー文言の変更（既知差異・認可非影響）**:
   - 旧（`fastmcp 4.30.0`）: HTTP `200`, `result.isError = true`, `"Tool '<name>' parameter validation failed: root: Unrecognized key: ..."`
   - 新（`@modelcontextprotocol/sdk 1.32.2`）: HTTP `200`, `result.isError = true`, `"MCP error -32602: Input validation error: Invalid arguments for tool <name>: Unrecognized key: ..."`
   - すべてのツール拒否契約・認可・HTTP ステータス・`isError: true` フラグは維持されます。
2. **`DELETE /mcp` 明示的セッション破棄の HTTP ステータスコード変更**:
   - 旧（`fastmcp 4.30.0`）: `204 No Content`
   - 新（`@modelcontextprotocol/sdk 1.32.2` `WebStandardStreamableHTTPServerTransport`）: `200 OK`
   - セッション削除および後続再利用時の `404 Session not found` 契約は不変です。
3. **依存削減・境界強化（`AC-39`）**:
   - `@prood/integration-fastmcp` および `fastmcp`（間接依存計 58 パッケージ削減）をリポジトリ・`pnpm-lock.yaml`・実行経路から完全撤去し、[`scripts/check-boundaries.mjs`](../scripts/check-boundaries.mjs) にてコア層／ブラウザ層への `@modelcontextprotocol/sdk`・`@prood/integration-mcp-sdk`・`fastmcp` 逆依存をすべて禁止しました。

### ロールバック手順
- PR 42b は公開契約・業務ユースケース・[`apps/server/src/app.ts`](../apps/server/src/app.ts)（`McpHttpHandler` 契約）・DB スキーマ（`v44`）を一切変更していません。
- 本番切替後に緊急切戻しが必要になった場合は、DB マイグレーション／バックアップ復元を伴わずに以下で即時ロールバック可能です（詳細は [`docs/deployment-and-recovery.md`](./deployment-and-recovery.md) を参照）：
  1. PR 42b のマージコミットを `git revert -m 1 <PR42b_MERGE_SHA>`（または [`apps/server/src/index.ts`](../apps/server/src/index.ts) の `createProodMcpServer` import を直前ベースライン `f1b9fc8` へ戻し、`pnpm install --frozen-lockfile && pnpm build` を再実行）。
  2. `prood-server` プロセスを再起動（DB スキーマ不変・既存 OAuth クライアント登録およびセッションデータ維持）。
  3. 切戻し後に `GET /.well-known/oauth-protected-resource` および代表的な OAuth PKCE → `POST /mcp`（`whoami` / `list_tasks`）疎通を確認。
