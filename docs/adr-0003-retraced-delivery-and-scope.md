# ADR-0003: Retraced 配送と監査スコープ

- **Status**: Accepted
- **Date**: 2026-11-30
- **Scope**: Stage 2 (`13b` Part 1) – Stage 2 (`14`)
- **前提**: Retraced **v1.13.1**、`PG_SEARCH=true`（PostgreSQL 検索バックエンド）

## Context

Prood の監査イベントは業務更新と同じトランザクションで `outbox_events` に
追記され、統合ワーカー（`apps/worker`、SQLite では `apps/server` 同梱）が
Retraced へ at-least-once で配送する。Retraced 側の保管・検索・出力・閲覧 UI を
正とし、Prood 側は「イベントの意味」「実行者・経路・対象・成否」「確実な配送」
「ビューアへ渡す閲覧範囲」を所有する。

`outbox_events.project_id` はプロジェクト削除時に `ON DELETE SET NULL` と
なるため、外部キー列から `group.id` を解決すると、削除済みの非公開プロジェクト
のイベントがワークスペース全体の group に混入し得る。これはテナント内の
非公開情報漏洩につながるため、配送仕様とスコープ解決をここで確定する。

## Decision

### 1. 配送契約（Publisher API）

- エンドポイントは
  `POST /publisher/v1/project/:projectId/event`。
  ヘッダーは `Authorization: token=<publisher token>` と
  `Content-Type: application/json`。
- ボディは Retraced v1.13.1 の Joi スキーマに適合する範囲だけを送る:
  `action`（Prood `eventType`）、`crud`（`c`/`r`/`u`/`d`）、`created`
  （`occurredAt`）、`external_id`（Prood `eventId`）、`group`、
  `actor`/`is_anonymous`、`target`、`is_failure`、`fields`。
- `external_id` は Prood の不変イベント ID とし、再送・重複配送時の冪等照合
  キーとする。`fields` には `prood_event_id` / `prood_outbox_id` /
  `prood_schema_version` / `prood_action` / `prood_outcome` / `prood_channel` /
  `prood_actor_type` / `prood_target_type` / `prood_scope_kind` を必ず含め、
  存在する場合のみ workspace/project/reason code と `automation.*`、
  `auth.path` / `auth.detail` を文字列で追加する。生 payload 全体や
  パスワード・トークンは送らない（明白な資格情報形式はマスクする）。
- `crud` は `action` を優先し、`eventType` をフォールバックにして決定的に
  分類する。読取・一覧・検索・認証・購読は `r`、作成・複製・追加・発行・
  招待承諾は `c`、削除・移除・失効は `d`、それ以外は `u`。拒否された
  操作も意図に合わせる（例: `task.read.denied` → `r`、
  `task.delete.denied` → `d`）。
- `is_failure` は `outcome === "denied"`。`actor.id` は
  `payload_json.actorUserId` を最優先し、無ければ outbox の
  `actor_user_id` を使う。匿名イベントは `actor` を省略して
  `is_anonymous: true`（Retraced は `actor` 指定時に `actor.id` を必須とする）。
  システム経路は `system:<channel>` を actor とする。
- タイムアウトは `AbortController` をレスポンスボディ読取完了まで維持する。
  `408`/`429`/`5xx`/ネットワーク断/タイムアウトは再試行可、`400`/`401`/
  `403`/`404` 等のクライアント起因エラーは再試行不可とする。ワーカーは
  再試行不可エラーを `maxOutboxAttempts` を待たず terminal にし、1 件の
  毒イベントが他イベントの配送を塞がないようにする。

### 2. `group.id` の 3 階層

| 条件 | `kind` | `group.id` |
| --- | --- | --- |
| workspace と project がある | `project` | `ws:<workspaceId>:prj:<projectId>` |
| workspace のみ | `workspace` | `ws:<workspaceId>` |
| workspace がない（入口認証失敗など） | `system_entry` | `sys:entry` |

- `group.id` は **必ず `payload_json` の不変スナップショット**
  （`payload.workspaceId` / `payload.projectId` の非空文字列）から解決する。
  `outbox_events.workspace_id` / `project_id` はスナップショット欠落時の
  フォールバックにのみ使う。これによりプロジェクト削除で FK 列が NULL に
  なっても、非公開プロジェクトのイベントが `ws:<workspaceId>` へ移動しない。
- `group.name` も `group.id` と同じ値にする（Retraced の group 名解決に
  依存せず、委譲先の表示揺れを避ける）。
- `workspace_id IS NULL` のイベント（`auth.failed`、MCP/Web 入口の認証失敗、
  ワークスペース未解決の拒否）は `sys:entry` に集約し、どのワークスペース
  の group にも混ぜない。

### 3. `automation.*` と `auth.failed`

- `channel === "automation"`、`eventType`/`action` が `automation.` で
  始まるイベントは、payload に存在する `rule` / `run` / `revision` /
  `delegate` / `origin` / `cause` / `parentRun` / `taskId` を
  `automation.rule` 等の文字列フィールドへ抽出する。数値・真偽値は文字列化し、
  オブジェクトや配列は展開しない。
- `auth.failed`（および `auth.*`）は payload の `path` と `detail` のみを
  `auth.path` / `auth.detail` として抽出する。`reasonCode` は既存の
  `prood_reason_code` を使い、生の認証情報は送らない。

### 4. ViewerToken / ViewerSession / 閲覧範囲

- Retraced の ViewerToken は **単一 group にしか束縛できない**。
  ワークスペース管理者の「全プロジェクト横断閲覧」を 1 つの ViewerToken で
  表現しない。
- ViewerToken は Publisher API
  `GET /publisher/v1/project/:projectId/viewertoken?group_id=...&actor_id=...&is_admin=...`
  で発行し、`target_id` / `view_log_action` を任意指定する。
  ディスクリプタの有効期間は Retraced v1.13.1 の実装で **5 分**。
  失効は
  `DELETE /viewer/v1/project/:projectId/group/:groupId/actor/:actorId/viewersessions`
  で明示的に行い、TTL 経過だけに依存しない。
- ブラウザには ViewerToken をそのまま渡さず、
  `POST /viewer/v1/viewersession`（body `{ token }`）で交換した短寿命の
  セッショントークンを使う。以後の Viewer GraphQL は
  `Authorization: <session token>` で呼ぶ。
- 失効 API は以後の Viewer 呼び出しを拒否するが、処理中リクエストや
  キャッシュはディスクリプタ TTL（最大 5 分）の窓内で残存し得る。
  PR 14 の同一オリジンプロキシでは、この残存窓を前提に閲覧要求ごとに
  Prood 側でも認可を再確認する。
- **実機確認した Retraced v1.13.1 の失効/TTL 応答**:
  `POST /viewer/v1/viewersession` は失効・5 分 TTL 経過時に HTTP `401` を
  返すが、`POST /viewer/v1/graphql` は `validateViewerDescriptorVoucher` が
  plain `Error("Invalid token")` を投げるため HTTP `500`
  （`{"status":500,"error":"Invalid token","type":"Error"}`）を返す。
  `@prood/integration-retraced` の `searchViewerEvents` はこの厳密一致エラーを
  非再試行の `RetracedDispatchError(statusCode: 401, retryable: false)` へ
  正規化し、本物の 5xx 一時障害と区別する。
- ワークスペース管理者の横断閲覧（PR 14）は、ViewerToken を複数 group に
  広げるのではなく、**Publisher GraphQL** で Retraced からイベントを取得し、
  Prood 側で許可 group 集合（`ws:<workspaceId>` と
  `ws:<workspaceId>:prj:*`）に厳格にフィルタする。`sys:entry` と他
  ワークスペースは既定で除外する。プロジェクト管理者は当該
  `ws:<workspaceId>:prj:<projectId>` のみ、インスタンス管理者は
  `ws:*` を対象にでき、`sys:entry` は明示的に含めた場合だけ閲覧できる。
- Publisher GraphQL の結果は `external_id`（既定）で重複排除して返す。
  ページングは Retraced の `first`/`last`/`after`/`before` と
  `pageInfo` をそのまま利用する。

### 5. 設定

- `PROOD_RETRACED_URL` 未設定時は統合を無効とし、ワーカーは outbox を
  claim しない（未設定の統合がイベントを消費・失敗させない）。
- 設定時は `PROOD_RETRACED_PROJECT_ID` と `PROOD_RETRACED_API_TOKEN` を必須、
  `PROOD_RETRACED_TIMEOUT_MS` を任意とする。設定不備は起動時に明確な
  エラーとし、`apps/server` の同梱ワーカーでは DB・MCP・LISTEN 接続を
  解放してから起動を中止する。

## Consequences

- プロジェクト削除後も残存 outbox 行は元のプロジェクト group に配送され、
  ワークスペース group への誤配送が起きない。
- `sys:entry` はワークスペースに属さない入口イベント専用となり、通常の
  ワークスペース閲覧に混入しない。
- 再試行不可の配送エラーは即 terminal となり、キュー詰まりを防ぐ。
- 監査ビューア（PR 14）は ViewerToken の単一 group 制約を前提に、
  横断閲覧だけ Publisher GraphQL + Prood 側認可フィルタで実現する。
- Retraced のバージョンアップで `group.id` / GraphQL スキーマ・ViewerToken
  TTL が変わった場合は、本 ADR と実機結合テストを更新する。

## 実機検証（13b Part 2）

- 実 Retraced **v1.13.1** は `docker-compose.retraced.yml` で起動する。
  `PG_SEARCH=true`（Elasticsearch なし）、専用 bridge ネットワーク、
  PostgreSQL は `${PROOD_RETRACED_PG_PORT:-15434}`、API は
  `${PROOD_RETRACED_PORT:-13000}` で公開する。
- 結合テストは `tests/integration/retraced/**/*.test.ts`（Vitest プロジェクト
  `retraced-integration`）に置き、`PROOD_TEST_DB=sqlite` と
  `PROOD_TEST_DB=postgres`（`DATABASE_URL` 必須）の両方で実行する:
  - `pnpm test:retraced:sqlite`
  - `DATABASE_URL=... pnpm test:retraced:postgres`
- 配送・照合は実際の `retraced-cron`（arm64/amd64 両対応の Node 定期
  `every_second` パブリッシャー）→ `nsqd` → `retraced-processor` →
  `indexed_events` の非同期経路をポーリングして確認する。ViewerToken の 5 分
  TTL は `PROOD_RETRACED_PG_URL`（既定
  `postgres://retraced:password@127.0.0.1:15434/retraced`）の
  `viewer_descriptors.created` を 6 分前へ更新して再現する。
- CI（`.github/workflows/ci.yml` の `retraced` ジョブ）は Retraced API の
  `/healthz` と processor の healthcheck 完了を待ってから両 DB のテストを
  実行する。
