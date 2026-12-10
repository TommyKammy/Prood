# Prood Stage 5C 実装計画書（企業向け連携・運用堅牢化・コラボレーション深化）

> [!IMPORTANT]
> 本計画書は、Thread 内の [stage45_to_5_roadmap.md](file:///Users/tsinfra/.gemini/antigravity/brain/c653bcde-a837-4532-b00f-a72b0b2610e5/stage45_to_5_roadmap.md)（v2.1）を上位方針としつつ、Stage 5B 修正 3 本取り込み後の最新 `origin/main` の実コード・テスト・ADR・[project-profile.md](./project-profile.md) と照合して作成した **Stage 5C 実装計画** です。
> 実装は **`1 PR = 1 delta`** を厳守し、コア要件（必須プロファイル・運用安全性）と需要／運用要件確定後に着手する条件付き PR を明確に分離します。

---

## 1. 基準スナップショットと上位参照

### 1.1 基準コミット・環境・検証ベースライン

| 項目 | 基準値（確認済み実測） |
| --- | --- |
| **基準ブランチ / コミット** | `origin/main` @ `1551f7af863f909ee6a1b607b1db409e69b46dcf`（`1551f7a`, `2026-12-09`） |
| **直近取込 PR（Stage 5B Hardening）** | `Hardening-5Ba` PR #83（`38250dd`）／`Hardening-5Bb` PR #84（`a5408fd`）／`Hardening-5Bc` PR #85（`1551f7a`） |
| **DB スキーマ版数** | **`v44`**（SQLite / PostgreSQL 16・18 共通マイグレーション、`prood_schema_migrations`） |
| **Eager Shell 転送量** | **`6,286 B` gzip**（Stage 3 目標 `<= 12,288 B`・ハードゲート `16,384 B`、[`scripts/measure-shell.mjs`](../scripts/measure-shell.mjs)） |
| **テストスイート実測（`1551f7a`）** | Unit **57 ファイル（590 件）**／DB Contracts **60 ファイル**（SQLite 413 通過・PG 専用 4 スキップ、PG 16・18 各 416/416 通過）／DB SLA 1 ファイル／Playwright E2E **44 specs**／CI **12/12 PASS** |

### 1.2 上位参照文書

- 統合ロードマップ v2.1: [stage45_to_5_roadmap.md](file:///Users/tsinfra/.gemini/antigravity/brain/c653bcde-a837-4532-b00f-a72b0b2610e5/stage45_to_5_roadmap.md)
- リポジトリ正本ドキュメント: [project-profile.md](./project-profile.md)、[architecture-decisions.md](./architecture-decisions.md)、[mcp-oauth-interop.md](./mcp-oauth-interop.md)、[deployment-and-recovery.md](./deployment-and-recovery.md)、[benchmarks.md](./benchmarks.md)
- 既存 ADR: [adr-0001](./adr-0001-cloudflare-workers-portability.md) 〜 [adr-0012](./adr-0012-stage5b-profile-ooo-and-otel.md)（特に [adr-0003-retraced-delivery-and-scope.md](./adr-0003-retraced-delivery-and-scope.md)、[adr-0004](./adr-0004-stage3-nobita-csp-and-attachments.md)、[adr-0005](./adr-0005-stage35-timelinekit-task-timeline.md)、[adr-0008](./adr-0008-stage5b-accesskit-shadow-dual.md)）
- Composable Architecture Standard v0.1: `01_Standard.md`、`06_Application_Integration.md`、`12_Acceptance_Checklist.md`

### 1.3 Stage 5C で絶対に維持する不変ガードレール

1. **コア純粋性と境界強制**: `packages/domain` は外部実行時依存ゼロ、[`scripts/check-boundaries.mjs`](../scripts/check-boundaries.mjs) 違反ゼロ、`Node.js >= 22`（Edge 非対応）の前提を維持する。
2. **全入口の `@prood/application` 単一集約**: HTTP / MCP / Draflow / Worker / SSE が共通ユースケース＋認可（AccessKit Dual `PROOD_ACCESSKIT_MODE=dual` 対応）を通過し、DB 直結や特権バイパスを作らない。
3. **非破壊マイグレーション＋両実 DB 検証**: `workspaces`/`projects`/`users`/`tasks` は `assertSafeMigrationSql` に従い `ALTER TABLE ADD COLUMN` のみ、SQLite（実ファイル＋FK）と PostgreSQL 16/18 の双方で全契約・並行競合・復元検証を通過する。
4. **Web シェル予算と strict CSP**: `pnpm measure:shell` **`<= 12,288 B` gzip** を維持し、新規 UI 機能はすべて遅延チャンク＋`default-src 'self'; frame-ancestors 'none'`・`UI-01`（世代破棄）に準拠させる。
5. **非目標の継続**: マルチプロジェクト多対多（M:N）所属は引き続き**不採用**とする（[project-profile.md](./project-profile.md) 記載の通り単一 `effectiveProjectId`・非公開継承・課題キー名前空間と衝突するため）。

---

## 2. 現行コード・テスト・ADR との照合結果（ギャップ分析）

### 2.1 候補領域別 照合サマリ

| 領域 | `project-profile.md` / 計画での位置づけ | 現行ステータス | 主な残余差分 | 着手区分 / 保留判断 |
| --- | --- | --- | --- | --- |
| **公式 MCP SDK 評価 & Tool Registry** | `06 §2`、`ARC-05`、`AC-02/04/07/08/18/39/40` | **未着手**（`@modelcontextprotocol/sdk ^1.32.2` はテスト利用のみ） | 76 ツールが [`fastmcp/src/index.ts`](../packages/integrations/fastmcp/src/index.ts) に密結合、比較検証と採用判断 ADR 不在 | **即時着手（第 1 PR 推奨）**。実トランスポート切替は評価 ADR で優位性確認時のみ実施 |
| **Enterprise IdP 分離 (`SEC-05`)** | `Needs Validation` (`AC-06/07/12/19`) | **部分的基盤あり**（Standalone Better Auth 固定） | `createMcpIdentityUseCase` の `"better-auth"` 固定、AS/RS 結合、外部 OIDC / 外部 JWKS RS 未実装。SAML/SCIM 未実装 | **Core 実装**（OIDC + 外部 OAuth RS 分離）。**SAML/SCIM は顧客 IdP 要件確定まで保留** |
| **Retraced Capacity-Stop (`OBS-02`)** | `Needs Validation` (`AC-27/42`) | **指標のみあり**（`getQueueStats` / 監視閾値） | backlog 閾値超過時の高リスク更新 fail-closed 停止制御が未実装 | **Core 実装**（`OBS-02` / `AC-42` 必須保証） |
| **Retraced S3 Object Lock 保全 (`OBS-02`)** | `Needs Validation` (`AC-25/27/29/42`) | **未着手**（一般添付向け SigV4 S3 のみ） | `ObjectLock` ヘッダ署名・不変アーカイブワーカー・未アーカイブ削除抑止・突合検証が未実装 | **条件付き保留**（法令/規程上の WORM 保管区分・保持期間・対象バケット要件確定で着手） |
| **Stage 4.5/5B 繰り越し UI 補完** | [project-profile.md](./project-profile.md) 冒頭 `Planned / Deferred` | **Backend 完了・UI のみ未接続** | `@mention` 候補 UI、List `startOn` 編集、`subGroupBy`/`columnOrder`/`tab.icon`/`showEmptyGroups`/`createdBy` UI | **Core / 低リスク UI PR**（バックエンド追加設計不要） |
| **コラボ深化候補（リアクション / Markdown / 公開リンク / フォーム）** | Tier 2/3 需要採否 | **完全未着手** | 仕様 ADR・スキーマ・認可・CSP/サニタイズ設計・UI すべて未実装 | **需要・要件確定まで保留**（実需要とセキュリティ必須保証を確認できたもののみ採択） |

---

### 2.2 Enterprise IdP 分離（`SEC-05` / `AC-06`, `AC-07`, `AC-12`, `AC-19`）

#### 既に満たす要件（コード・テスト・文書上の根拠）
- **外部プロバイダ名を受け入れられるセッション表現と自動リンク防止**: [`packages/application/src/auth.ts`](../packages/application/src/auth.ts#L16-L70) の `AuthSessionInfo.authProvider: string` と `EmailVerificationRequiredError` / `UserDisabledError`、および `createIdentityUseCases`（同ファイル L120-L157）により、`(auth_provider, auth_subject) -> users (usr_*)` 解決と、メール未検証アカウントの既存ユーザー自動リンク拒否が実装・検証済み。
- **トークン世代失効の DB 基盤**: `users.tokens_valid_after` と `disabled_at` による即時失効が [`packages/integrations/better-auth/src/index.ts`](../packages/integrations/better-auth/src/index.ts#L192-L230,L782-L840) に組み込み済み。
- **ポートによる HTTP / MCP 境界分離**: [`apps/server/src/app.ts`](../apps/server/src/app.ts#L256-L273,L467-L606) は `AuthPort`（[`auth.ts`](../packages/application/src/auth.ts#L93-L104)）と `McpTokenVerifier`（[`mcp.ts`](../packages/application/src/mcp.ts#L37-L44)）のみに依存し、`better-auth` を直接 import していない。
- **OAuth 2.1 RS 検証規律**: [`verifyBearerToken`](../packages/integrations/better-auth/src/index.ts) と [`docs/mcp-oauth-interop.md`](./mcp-oauth-interop.md) が `jose` による `issuer` / `audience` / `resource` / `typ: "at+jwt"` / `exp` / `sub` / scope 検証、DPoP（`cnf`）拒否、`WWW-Authenticate` 応答を保証している。

#### 残る差分（コード・設計上のギャップ）
1. **MCP 主体解決のプロバイダ固定**: [`createMcpIdentityUseCase`](../packages/application/src/mcp.ts#L68-L102) が `"better-auth"` を直接ハードコードしており、外部 IdP が発行した JWT の `iss` / 論理 `authProvider` 名を `auth_identities` へ解決できない。
2. **認証アダプタと OAuth AS/RS の密結合**: [`createBetterAuthAdapter`](../packages/integrations/better-auth/src/index.ts#L55,L121-L128,L763-L876) が `AuthPort`（Session / Credential）と `McpTokenVerifier`（ローカル JWKS・自前 AS メタデータ）を 1 インスタンスに結合し、`auth_user` / `auth_session` / `oauthAccessToken` / `oauthClient` テーブルの存在を前提としている。
3. **Enterprise プロファイル切替と外部 IdP 検証の不在**:
   - `PROOD_AUTH_PROFILE=standalone|enterprise` による明示的プロファイル分離、および Enterprise モード時の Standalone パスワード新規登録 / ローカル OAuth AS・DCR 無効化。
   - 中央 OIDC IdP（Authorization Code + PKCE、ID Token/JWKS 検証、MFA 強度クレーム `acr`/`amr` の検証・監査記録）と外部 OAuth Resource Server 用 `McpTokenVerifier`（上流 `.well-known/openid-configuration` / `jwks_uri` キャッシュ検証、Introspection/Revocation 連携または短寿命キャッシュ整合、`.well-known/oauth-authorization-server` の外部 IdP 案内）。
   - インスタンス管理者の break-glass ログイン経路の統制（有効化条件・監査アラート・無効化手順）。
4. **SAML 2.0 / SCIM 2.0 プロビジョニングの不在**: グループ・メンバー同期（プロビジョニング／無効化即時伝播）および SAML Assertion 署名/暗号化検証が未実装。

#### 着手条件・保留理由
- **Core 着手（PR 43）**: OIDC SSO 分離＋外部 IdP 向け `McpTokenVerifier` 分離は [project-profile.md](./project-profile.md) の `SEC-05`（`Needs Validation`）を解消するため必須着手とする。
- **条件付き保留（PR 44: SAML 2.0 / SCIM 2.0）**: 採用 IdP が OIDC + OAuth 2.1（Okta / Entra ID / Keycloak 等のモダン構成）だけで足りる場合、SAML XML 署名処理や SCIM ディレクトリ同期は攻撃面・保守コストを増やす。**顧客／導入案件で SAML 必須または自動 SCIM デプロビジョニング要件が確定したこと**を着手条件とし、確定までは OIDC JIT + 手動/API 無効化で運用して保留する。

---

### 2.3 公式 MCP TypeScript SDK（`@modelcontextprotocol/sdk`）互換評価（`ARC-05`, `06 §2`, `AC-02`, `AC-04`, `AC-07`, `AC-08`, `AC-18`, `AC-39`, `AC-40`）

#### 既に満たす要件（コード・テスト・文書上の根拠）
- **トランスポート抽象ポートの確立**: [`McpHttpHandler`](../packages/application/src/mcp.ts#L49-L52) により `apps/server/src/app.ts`（L272-273）は MCP ライブラリ非依存であり、[`scripts/check-boundaries.mjs`](../scripts/check-boundaries.mjs#L335-L494) が `fastmcp` の利用を `@prood/integration-fastmcp` のみに封じ込めている。
- **76 ツール・認可・セッション境界・監査の網羅実装**: [`packages/integrations/fastmcp/src/index.ts`](../packages/integrations/fastmcp/src/index.ts)（3,631 行）に 76 本の `server.addTool`、[`TOOL_REQUIRED_SCOPES`](../packages/integrations/fastmcp/src/index.ts#L164) による早期 scope 拒否、`ownerSubject` + `ownerClientId` セッション束縛・TTL・並列直列化（L3470-3631）、AccessKit 評価および OTel 計測が実装済み。
- **実クライアントによる回帰テスト資産**: ルート [`package.json`](../package.json#L36) に `@modelcontextprotocol/sdk` (`^1.32.2`) が既に導入されており、[`tests/contracts/mcp-oauth.test.ts`](../tests/contracts/mcp-oauth.test.ts)、[`tests/contracts/mcp-read-idempotent-create.test.ts`](../tests/contracts/mcp-read-idempotent-create.test.ts)、[`tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts`](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts)、[`tests/unit/mcp-sessions.test.ts`](../tests/unit/mcp-sessions.test.ts) 等で `StreamableHTTPClientTransport` 実クライアント検証が稼働中。

#### 残る差分（コード・設計上のギャップ）
1. **ツール定義と `fastmcp` ランタイムの同居**: [`packages/integrations/fastmcp/src/index.ts`](../packages/integrations/fastmcp/src/index.ts) 1 ファイル内に、76 ツールの Zod スキーマ・危険度/スコープ・Use Case 呼出・DTO 変換と、`FastMCP` / `WebStreamableHTTPServerTransport` セッション管理が混在している。
2. **宣言的 Tool Registry（`06 §2` 表要件）の分散**: `action/resource`、入力上限、`outputMaxBytes` / 件数上限、危険度（`read` / `write` / `destructive` / `deferred_adr036`）、必要承認フラグを一元管理するデータ駆動レジストリがまだコード化されていない（例: `TOOL_REQUIRED_SCOPES` マップと個別ハンドラに分散）。Stage 5B で追加された一部ツール入力の `.strict()` 統一も完了していない。
3. **公式 `@modelcontextprotocol/sdk` 比較検証と ADR の不在**: `06_Application_Integration.md §2` が求める「同一 fixture・実クライアント・OAuth/token/認可負の試験での新旧 SDK 比較評価」および「現行 FastMCP 維持 vs `@modelcontextprotocol/sdk` (`McpServer` + `WebStandardStreamableHTTPServerTransport`) への移行要否 ADR」が未作成。

#### 着手条件・保留理由
- **即時着手（PR 42: 第 1 推奨 PR）**: 外部基盤不要かつ副作用ゼロのリファクタリング＋互換比較ハーネス＋ADR 作成として最優先で着手する。
- **条件付き（PR 42b: 本番アダプタ切替）**: PR 42 の評価 ADR で「公式 SDK 単独で Zod v4 / Web Standard Streamable HTTP / Origin / Session ownership・eviction / エラー整形 / 既存全 E2E・契約テストを劣化なく満たし、依存削減・保守性向上が上回る」と判断された場合のみ実行する。`fastmcp` 固有のエルゴノミクス維持が妥当と結論づいた場合は PR 42b を見送り（保留・`fastmcp` 継続を ADR 確定）、Tool Registry 分離のみを恒久資産として残す。

---

### 2.4 Retraced 容量枯渇時の操作制御（Capacity-Stop）と S3 Object Lock 長期保全（`OBS-02` / `AC-22`, `AC-24`, `AC-25`, `AC-27`, `AC-29`, `AC-42`）

#### 既に満たす要件（コード・テスト・文書上の根拠）
- **Outbox 原子的記録と不変スコープ解決**: 業務更新と `outbox_events` の同一 TX 保存、`payload_json` スナップショットによる削除後 `group.id` 解決、`external_id = event_id` 重複排除、ViewerToken 5 分 TTL と明示失効、`sys:entry` 隔離は [adr-0003-retraced-delivery-and-scope.md](./adr-0003-retraced-delivery-and-scope.md) と実 Retraced v1.13.1 結合テスト（[`tests/integration/retraced/stage2-13b-retraced.test.ts`](../tests/integration/retraced/stage2-13b-retraced.test.ts), [`stage2-14-audit-viewer.test.ts`](../tests/integration/retraced/stage2-14-audit-viewer.test.ts)）で検証済み。
- **滞留観測メトリクスと安全パージ**: [`outbox.getQueueStats`](../packages/persistence/common/src/repositories/outbox-and-realtime.ts#L243-L272) が `pending` / `leased` / `expiredLeases` / `failed` / `delivered` を集計し、[`ProodWorkerMetrics.outbox`](../apps/worker/src/worker.ts#L73-L85) で公開済み。また [`createRetentionPurgeUseCase`](../packages/application/src/retention.ts)（[`purgeDeliveredBefore`](../packages/persistence/common/src/repositories/outbox-and-realtime.ts#L274-L306)）は `delivery_status = 'delivered'` かつ `delivered_at < cutoff` のみ削除するため、Retraced 停止中の未配送イベントは削除されない。
- **ゼロ依存 S3 SigV4 クライアント基盤**: [`packages/integrations/storage/src/s3.ts`](../packages/integrations/storage/src/s3.ts)（417 行）に HMAC-SHA256 SigV4 署名と `putObject`/`getObject`/`listObjects` 実装がある。

#### 残る差分（コード・設計上のギャップ）
1. **容量枯渇時操作制御（Capacity-Stop: `AC-27` / `AC-42`）の不在**:
   - 現状 [`docs/deployment-and-recovery.md §7.1`](./deployment-and-recovery.md#L239) に人間向けアラート閾値（`pending > 500` 等）が書かれているのみで、コード上のハードストップ機構が存在しない。
   - **必要な差分**:
     - `outbox_events` の未配送件数（`pending + leased + failed`）・最古未配送イベント経過時間（`oldestUndeliveredAgeSeconds`）・失敗率／滞留割合に基づく **Circuit Breaker / Backlog Guard**。
     - **停止範囲の厳格分離（`AC-42`）**: 枯渇検知時は**監査必須の高リスク操作**（権限/メンバー変更、設定/Webhook/AI 鍵変更、承認確定、複製/エクスポート、一括更新/削除、プロジェクト削除等）のみ fail-closed で **`503 AUDIT_BACKPRESSURE`**（`Retry-After` 付き）拒否し、**参照系（Read / Search / Audit Viewer）・運用復旧・認証無効化（disable/revoke）は継続**する停止境界の明確化と解除条件。
     - 短時間キャッシュ（数秒）または Worker ヘルス状態連携により毎リクエストの重い全表カウントによる DB 負荷スパイクを防ぐ仕組み。
2. **S3 Object Lock 長期保全（`OBS-02`）の不在**:
   - [`packages/integrations/storage/src/s3.ts`](../packages/integrations/storage/src/s3.ts#L245-L253) の `executeSignedFetch` は `content-type` 以外の任意ヘッダ署名に対応しておらず、S3 Object Lock に必要な `Content-MD5`・`x-amz-object-lock-mode`（`COMPLIANCE` / `GOVERNANCE`）・`x-amz-object-lock-retain-until-date`・Legal Hold を扱えない。
   - **アーカイブパイプライン不在**: 配送済み `outbox_events` を日次/バッチ単位で正規化 NDJSON + SHA-256 マニフェストへバッチ化し、WORM バケットへ追記書き出しするポート／ワーカー・アーカイブ完了状態管理・未アーカイブ行を `purgeDeliveredBefore` で消さないインターロック・復元/突合 CLI が未実装。
   - **実環境検証の不在**: MinIO / Garage / S3互換の Object Lock 有効バケットでの削除拒否（`AccessDenied` on `DeleteObject` during retention）結合テストが未構築。

#### 着手条件・保留理由
- **Core 着手（PR 45: Capacity-Stop）**: `OBS-02`（`AC-27`, `AC-42`）の「Retraced 容量枯渇・停止時の高リスク操作停止範囲と復旧手順」は本プロジェクトの本番品質ゲート要件であるため、外部 S3 Object Lock 要否と切り離して単独 PR で先行実装する。
- **条件付き保留（PR 46: S3 Object Lock 長期保全）**: 導入組織のコンプライアンス要件（WORM 要否、COMPLIANCE vs GOVERNANCE、保管年数、RPO 窓、使用する S3 互換ストレージの Object Lock 対応有無）に強く依存するため、**長期監査保全の法規・運用要件定義書の承認**を着手条件とし、承認までは設計確定のみとしてコード実装を保留する。

---

### 2.5 コラボレーション機能候補 & Stage 4.5 / 5B 繰り越し UI（`UI-01/02`, `ADR-0004`, `ADR-0005`, `06 §3/5`）

#### A. Stage 4.5 / 5B 繰り越し UI 補完（Backend 既存・UI 未接続）

| 項目 | 既に満たす根拠（コード） | 残る差分（UI のみ） |
| --- | --- | --- |
| **`@mention` 候補 UI** | [`extractMentionIdentifiers`](../packages/domain/src/collaboration.ts#L104-L160)、[`collaboration-use-cases.ts`](../packages/application/src/work/collaboration-use-cases.ts#L855) の抽出・受信通知、`mentionedUserIds`（[`contracts/collaboration.ts`](../packages/contracts/src/collaboration.ts#L40)） | [`apps/web/src/task-pane/comments-section.ts`](../apps/web/src/task-pane/comments-section.ts) / [`packages/features/task-timeline`](../packages/features/task-timeline) の入力欄における `@` トリガー候補ポップオーバー（プロジェクト所属アクティブメンバーのみ表示・IME 変換中抑止・キーボード選択） |
| **List `startOn` インライン編集** | `TaskPane` 編集済み（[`apps/web/src/task-pane.ts`](../apps/web/src/task-pane.ts#L1348,L2347)）、[`task-list.ts`](../apps/web/src/task-list.ts#L1424-L1428) は表示まで実装済み | [`apps/web/src/task-list.ts`](../apps/web/src/task-list.ts) の `startOn` セルへのインライン `<input type="date">` 編集・クリア・楽観ロック `expectedVersion`・`dueOn` 整合（`UI-01` 権限降格時破棄） |
| **ビューレイアウト & `createdBy` フィルタ UI** | ドメイン・API・URL・状態モデルはすべて実装済み（[`ui-preferences.ts`](../packages/domain/src/ui-preferences.ts#L155-L289), [`workbench-ui.ts`](../packages/contracts/src/workbench-ui.ts), [`routes/work.ts`](../apps/server/src/routes/work.ts#L81), [`routing.ts`](../apps/web/src/workspace/routing.ts#L136), [`task-view-model.ts`](../apps/web/src/workspace/task-view-model.ts#L24,L46), [`filters.ts`](../apps/web/src/task-list/filters.ts#L473)） | List / Board 設定メニュー・フィルタトレイへの操作 UI（`subGroupBy`, `columnOrder`, `showEmptyGroups`, `tab.icon`, `createdBy` 作成者ドロップダウン）の追加 |

#### B. 新規コラボレーション候補（すべて需要駆動・現在未着手）

| 機能候補 | 現行の状態 | 残る差分（新規設計＋実装） | 着手条件と保留理由 |
| --- | --- | --- | --- |
| **1. リアクション / いいね** | テーブル・契約・UI ともに一切なし | SQLite/PG テーブル（`task_comment_reactions` 等の対象/絵文字/作成者一意制約）、Use Case・認可・レート制限、TimelineKit の `projectionVersion`/削除時秘匿契約との統合、遅延 UI・Outbox 監査 | **着手条件**: 対象スコープ（コメント／タスク／ノート）と許可絵文字セットの製品需要確定。<br>**保留理由**: TimelineKit 投稿契約・監査/通知ノイズ評価よりビジネス上の需要確認を先行させるため。 |
| **2. Markdown 遅延レンダラ** | 現状 Nobita ノートは独自 Editor/JSON、タスク説明・コメントはプレーンテキスト | Eager Shell へ入れない独立遅延チャンク、strict CSP 下での安全な AST/DOM 構築（`innerHTML`＋生 HTML 禁止、リンクスキーム `http/https/mailto` 限定、`rel="noopener noreferrer"`）、Nobita の文書 JSON と混同しない境界定義 | **着手条件**: タスク説明・コメントでの Markdown 表示需要確定、および Nobita との使い分け合意（`06 §3`）。<br>**保留理由**: 既存要件は plain text + Nobita Knowledge で充足しており、XSS/CSP 監査対象を無暗に増やさないため。 |
| **3. 公開読み取り専用リンク（厳格オプトイン）** | 一切なし（全 API セッション／OAuth 認証必須） | 独立したセキュリティ設計 ADR、ワークスペース管理者による機能オプトイン＋個別発行権限、暗号学的トークンハッシュ保存、有効期限＋即時失効＋閲覧パスワード/レート制限、厳格 DTO 射影（作成者メール・内部コメント・非公開添付・AI ログ完全除外）、匿名アクセス監査（`AC-22`） | **着手条件**: 外部顧客共有ユースケースの明確な需要確定、および専任セキュリティレビューを含む **専用 ADR の事前承認**。<br>**保留理由**: 匿名読取経路の追加は最高リスクの境界拡張であり、要件未確定のまま実装しない方針のため。 |
| **4. 受付フォーム / メッセージ** | 一切なし（内部開発取り込みは Stage 5B GitHub Triage で実装済み） | フォーム定義・回答データモデル・スパム/サイズ制限・Triage への取り込み契約・専用 UI | **着手条件**: 外部/社内ユーザー向け定型受付の明確な製品需要確定、および既存の Nobita Forms 構想（`06 §3`）と Stage 5B Triage との責務境界 ADR 承認。<br>**保留理由**: Stage 5B Triage と機能が近接しており、要件未確定の先行開発は手戻りリスクが高いため。 |

---

## 3. 最初に着手する作業とその理由

### 推奨する最初の PR: **PR 42（`5C-01`）— MCP 共通 Tool Registry 抽出 & 公式 `@modelcontextprotocol/sdk` vs `fastmcp` 互換評価（＋`ADR-0013`）**

1. **外部環境非依存で即座に着手可能**: Okta/Entra ID 等の顧客 IdP や S3 Object Lock 実バケット、未決のコラボ仕様に依存せず、現在の `origin/main`（`1551f7a`）上で完結して検証できる。
2. **後続 PR（Enterprise IdP・Capacity-Stop・S3 Object Lock）の共通前提になる**:
   - [`packages/integrations/fastmcp/src/index.ts`](../packages/integrations/fastmcp/src/index.ts)（3,631 行）から 76 ツールの定義・入力検証（`.strict()` 統一含む）・危険度・出力上限・スコープを独立した宣言的レジストリ（`@prood/application` または専用モジュール）へ切り出すことで、後続 PR で実装する **Enterprise IdP の `McpTokenVerifier` 分離（PR 43）** と **Retraced Capacity-Stop の高リスク MCP ツール停止判定（PR 45）** を 1 箇所で統一制御できるようになる。
3. **既存挙動・セキュリティ契約を壊さない最小差分（`1 PR = 1 delta`）**: DB スキーマ変更も公開コントラクト変更も伴わず、既設の実クライアント検証（`@modelcontextprotocol/sdk` を使った `mcp-oauth.test.ts` 等）と同じテスト基盤で等価性・負の試験を比較評価できる。
4. **`project-profile.md` の技術負債・未検証事項の早期解消**: [project-profile.md](./project-profile.md) で Stage 5C へ繰り越していた「公式 `@modelcontextprotocol/sdk` 移行可否」を実測エビデンス付き `ADR-0013` として確定させ、その後の不要な移行コスト／二重保守を防ぐ。

---

## 4. 依存関係と PR 分割計画（`1 PR = 1 delta`）

### 4.1 PR 依存関係図

```mermaid
flowchart LR
  BASE["main @ 1551f7af (Schema v44)"] --> PR42["PR 42: MCP Tool Registry抽出 & 公式SDK評価 (ADR-0013)"]
  PR42 -. "ADRで移行採用時のみ" .-> PR42B["PR 42b [条件付き]: 公式MCP SDK本番アダプタ切替"]
  PR42 --> PR43["PR 43: 認証基盤プロファイル分離 & 外部OIDC + RS分離"]
  PR43 -. "SAML/SCIM需要確定時" .-> PR44["PR 44 [条件付き]: SAML 2.0 / SCIM 2.0 連携"]
  PR42 --> PR45["PR 45: Retraced Capacity-Stop (高リスク書込制御 / OBS-02)"]
  PR45 -. "WORM保管要件確定時" .-> PR46["PR 46 [条件付き]: S3 Object Lock 長期監査保全"]
  BASE --> PR47["PR 47: Stage 4.5/5B 繰り越し UI 補完 (mention / startOn / view設定)"]
  PR47 -. "需要確定時" .-> PR48["PR 48 [需要採否]: リアクション & Markdown遅延レンダラ"]
  PR43 -. "需要 + ADR承認時" .-> PR49["PR 49 [需要採否]: 公開共有リンク & 受付フォーム"]
  PR43 --> PR50["PR 50: Stage 5C 出口検証 & Production Go/Conditional Go 判定"]
  PR45 --> PR50
  PR47 --> PR50
```

> [!NOTE]
> **推奨着手トラック**: まずコアトラック（**PR 42 → PR 43 → PR 45**、並行して UI 単独トラック **PR 47**）を進め、条件付き・需要駆動トラック（**PR 42b / PR 44 / PR 46 / PR 48 / PR 49**）は各着手条件のゲート承認後に合流させ、最後に **PR 50** で Stage 5C 出口判定を固定します。

---

### 4.2 PR 詳細計画

#### PR 42（`5C-01`）: MCP Tool Registry 抽出 & 公式 `@modelcontextprotocol/sdk` vs `fastmcp` 互換評価
- **目的**: 76 本の MCP ツール定義を宣言的レジストリ（スコープ・危険度・入力/出力上限・承認要否）へ抽出し、公式 `@modelcontextprotocol/sdk` と現行 `fastmcp` の互換性・認可/セッション境界・保守性を同一 fixture で比較評価し `docs/adr-0013-mcp-sdk-evaluation.md` を確定する。
- **依存関係・着手条件**: なし（`origin/main @ 1551f7af` から即時着手）。
- **変更範囲**:
  - `packages/integrations/fastmcp/src/` 内のツール定義＋Zod スキーマのレジストリモジュール分離（未適用の Stage 5B ツール含む `.strict()` 整理要否の確認、外部機能・レスポンス形式無変更）。
  - 評価用アダプタまたはハーネス（`tests/contracts/mcp-sdk-parity.test.ts` 等）での `@modelcontextprotocol/sdk` `McpServer` + `WebStandardStreamableHTTPServerTransport` 試作比較。
  - `docs/adr-0013-mcp-sdk-evaluation.md` 新規作成（DB スキーマ変更なし、API 破壊なし）。
- **前提となる判断**: `06_Application_Integration.md §2` に従い、移行検討のみを理由に業務 Use Case・DB・プロンプトを変更しない。新規 npm 依存は追加しない（既存 `@modelcontextprotocol/sdk ^1.32.2` を使用）。
- **対応する受入条件 ID**: `AC-02`, `AC-03`, `AC-04`, `AC-07`, `AC-08`, `AC-18`, `AC-38`, `AC-39`, `AC-40`, `AC-41`。
- **期待結果と検証方法**:
  - `docs/adr-0013-mcp-sdk-evaluation.md` に「現行維持 vs 公式 SDK 移行」の定量・定性比較表（Zod v4、OAuth JWKS、`Origin` 検査、`mcp-session-id` 束縛、AccessKit `dual`、OTel スパン、エラーペイロード互換）と採否結論が記録されている。
  - Tool Registry 全 76 ツールが「action/resource・必要スコープ・危険度・最大返却件数/サイズ・高リスク非開放理由（`ADR-036`）」を欠落なく宣言していること（単体メタデータ網羅テスト `PASS`）。
  - 検証コマンド: `pnpm build && pnpm typecheck && pnpm check:boundaries && pnpm test:unit && PROOD_TEST_DB=sqlite pnpm vitest run --project db-contracts tests/contracts/mcp-oauth.test.ts tests/contracts/mcp-read-idempotent-create.test.ts tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts`。

---

#### PR 42b（`5C-01b`）[条件付き]: 公式 `@modelcontextprotocol/sdk` への本番 MCP トランスポート移行
- **目的**: PR 42 の `ADR-0013` で「移行を採用」と決定した場合のみ、`/mcp` トランスポート実装を `fastmcp` から `@modelcontextprotocol/sdk` ベースへ置換し、`fastmcp` 依存を撤去する。
- **依存関係・着手条件**: **PR 42 マージ済み、かつ `ADR-0013` が「移行採用（GO）」であること**（`ADR-0013` が「FastMCP 維持」の場合は本 PR をスキップしクローズ）。
- **変更範囲**:
  - `packages/integrations/mcp-sdk`（または `fastmcp` 置換パッケージ）、`apps/server/src/index.ts`、`scripts/check-boundaries.mjs`、`package.json` / `pnpm-lock.yaml`、`docs/mcp-oauth-interop.md`、`docs/project-profile.md`。
  - `@prood/application`・`apps/server/src/app.ts`（`McpHttpHandler` 契約）は原則無変更。
- **前提となる判断**: Tool Registry と HTTP Auth 検証仕様（`401 invalid_token`、`403 insufficient_scope`、`Origin` 拒否、セッション上限/アイドル TTL/トークン期限終了）を 1 ビットも緩和しない。
- **対応する受入条件 ID**: `AC-03`, `AC-04`, `AC-07`, `AC-18`, `AC-38`, `AC-39`, `AC-40`, `AC-41`。
- **期待結果と検証方法**:
  - `fastmcp` 撤去後も既存の全 MCP 契約テスト・`mcp-sessions` 単体テスト・E2E Playwright テスト（`stage2-16-release-journey.spec.ts` / `stage45-32` 等）が 100% 通過する。
  - ロールバック基準: 問題発覚時は `McpHttpHandler` 実装を旧 `fastmcp` へ戻せること。
  - 検証コマンド: `pnpm check:boundaries && pnpm test:unit && pnpm test:db:sqlite && pnpm test:e2e:sqlite`＋PostgreSQL CI 全通過。

---

#### PR 43（`5C-02`）: Enterprise 認証プロファイル分離 & 外部 OIDC / OAuth Resource Server 分離（`SEC-05`）
- **目的**: Standalone（Better Auth 自己完結型）と Enterprise（外部中央 IdP：OIDC Login + 外部 JWKS Resource Server）を明確に分離し、MCP の `"better-auth"` 固定解消・外部 IdP JWT/MFA/失効整合・break-glass 統制を実現する。
- **依存関係・着手条件**: PR 42（Tool Registry・MCP 境界整備済み）後に着手。`docs/adr-0014-stage5c-enterprise-idp.md`（設計仕様）を同梱または先行固定。
- **変更範囲**:
  - [`packages/application/src/auth.ts`](../packages/application/src/auth.ts) / [`packages/application/src/mcp.ts`](../packages/application/src/mcp.ts): `createMcpIdentityUseCase` から `"better-auth"` ハードコードを除去し、検証済みトークンの `authProvider` を受けるよう拡張（既存 `"better-auth"` への後方互換フォールバック維持）。設定によるプロファイル型（`"standalone" | "enterprise"`）を導入。
  - 新規または拡張統合パッケージ（`@prood/integration-enterprise-oidc` 等、[`scripts/check-boundaries.mjs`](../scripts/check-boundaries.mjs) でコア層からの逆依存を禁止）:
    - OIDC Authorization Code + PKCE (`S256`) + `state` + `nonce` フロー、`jose` による外部 IdP JWKS（キャッシュ・ローテーション・`iss` / `aud` / `email_verified` / optional `acr`・`amr` MFA ポリシー）検証。
    - Enterprise 向け `McpTokenVerifier`: 外部 IdP の Discovery メタデータ（`/.well-known/oauth-protected-resource` で外部 Authorization Server を案内）、自前 `/api/auth/oauth2/*`・DCR を Enterprise モードで無効化。
  - [`apps/server/src/app.ts`](../apps/server/src/app.ts) / [`index.ts`](../apps/server/src/index.ts): `PROOD_AUTH_PROFILE=standalone|enterprise` による起動時構成バリデーション（必須 env 欠落時は起動失敗 fail-closed）、Enterprise モード時の通常メール＋パスワード登録/サインイン遮断、break-glass 管理者手順（環境フラグ＋即監査 `auth.break_glass.*` 発火）。
  - DB スキーマ: `auth_identities` は既存 `(auth_provider, auth_subject)` ユニーク制約で対応可（必要時のみ非破壊テーブル追加・移行 `v45`）。
- **前提となる判断**:
  - Standalone プロファイル（Better Auth + MCP OAuth AS）の既存動作は一切回帰させない。
  - 未検証メール（`email_verified !== true`）または異なる `(auth_provider, auth_subject)` によるアカウント乗っ取りを絶対防止する（既存 `EmailVerificationRequiredError` 維持）。
- **対応する受入条件 ID**: `AC-04`, `AC-05`, `AC-06`, `AC-07`, `AC-12`, `AC-19`, `AC-22`, `AC-38`, `AC-40`, `AC-41`。
- **期待結果と検証方法**:
  - 負の試験（Vitest 契約試験＋実ローカルモック OIDC/JWKS サーバー on SQLite & PostgreSQL）:
    - 異なる `issuer` / 誤った `audience` / `resource` / 期限切れ / 署名改ざん / 未検証メール / 同一メール別 IdP の衝突 / 無効化ユーザー（`disabled_at`）・`tokens_valid_after` 失効後トークンがすべて `401/403`＋拒否監査記録で拒否される。
    - Enterprise モード時に `/api/auth/sign-up/email` やローカル DCR が拒否され、`/.well-known/oauth-protected-resource` が外部 Authorization Server を返す。
    - break-glass 使用時に監査イベントが `outbox_events` へ確実に記録される。
  - 検証コマンド: `pnpm typecheck && pnpm check:boundaries && pnpm test:unit && pnpm test:db:sqlite && PROOD_TEST_DB=postgres ...`＋CI PG 16/18。

---

#### PR 44（`5C-02b`）[条件付き]: Enterprise SAML 2.0 / SCIM 2.0 連携
- **目的**: SAML 2.0 SP（SSO）と SCIM 2.0（`/scim/v2/Users` 等によるユーザー自動プロビジョニング／無効化即時同期）を Enterprise プロファイルへ追加する。
- **依存関係・着手条件**: **PR 43 完了、かつ導入予定の IdP 要件で SAML 2.0 または SCIM 2.0 が必須と確定したこと**（確定するまでは PR 43 の OIDC + JIT 構成で運用し保留）。
- **変更範囲**: `@prood/integration-enterprise-saml-scim`（新規、依存ライブラリ導入時に `ENG-02` / `AC-39` ADR・SBOM・脆弱性検査を実施）、`PROOD_SCIM_*` トークン検証とレート制限、SCIM 無効化時の `users.disabled_at` + `tokens_valid_after` + Retraced ViewerSession 同時失効。
- **前提となる判断**: XML 署名検証（Signature Wrapping 対策・XSW 耐性・`InResponseTo` リプレイ防止・Clock Skew 上限）と SCIM トークンのテナント限定。
- **対応する受入条件 ID**: `AC-05`, `AC-06`, `AC-12`, `AC-18`, `AC-19`, `AC-22`, `AC-39`, `AC-41`。
- **期待結果と検証方法**: 偽造 SAML アサーション／リプレイ／クロスワークスペース SCIM 更新が全件拒否され、SCIM による無効化直後に Web・SSE・MCP・Audit Viewer 全入口が 401/403 で遮断される両 DB 結合テスト `PASS`。

---

#### PR 45（`5C-03`）: Retraced Outbox 容量枯渇時操作制御（Capacity-Stop: `OBS-02` / `AC-27`, `AC-42`）
- **目的**: Retraced 長期停止や配信遅延で `outbox_events` backlog が安全上限に達した場合、監査証跡欠落や DB 圧迫を防ぐため高リスク更新操作だけを fail-closed で停止（`503 AUDIT_BACKPRESSURE`）し、参照・復旧・無効化経路を維持する。
- **依存関係・着手条件**: PR 42（高リスク MCP ツールと通常ツールのレジストリ分離済み）後に着手。`docs/deployment-and-recovery.md` へ運用手順を追記。
- **変更範囲**:
  - ドメイン / アプリケーション層:
    - ポリシー設定（env 例: `PROOD_AUDIT_BACKPRESSURE_MODE=off|enforce`、`PROOD_AUDIT_BACKPRESSURE_MAX_PENDING`、`PROOD_AUDIT_BACKPRESSURE_MAX_AGE_SECONDS`）。
    - 短周期キャッシュまたはバックグラウンド更新可能な Outbox Backlog Guard ポート（DB 毎クエリのホットスポット化回避）。
    - **高リスク書き込み操作**の定義と強制点（HTTP / MCP / Webhook / Schedule / Draflow の該当 Use Case 入口でガード、ただし認証無効化・アカウント停止・管理者復旧・Outbox ドレイン自体・読取系は絶対に止めない）。
  - Worker / Metrics / CLI: `ProodWorkerMetrics.outbox` へ `oldestUndeliveredAgeSeconds`・`backpressureActive` を追加し、`docs/deployment-and-recovery.md §7` を更新。
  - スキーマ変更: なし（必要に応じ既存未配送検索を高速化する部分的インデックスのみ非破壊追加を検討）。
- **前提となる判断**: **通常の小規模一時障害時は止まらない**設計を維持する（既定閾値以内は `outbox_events` が吸収し 100% 稼働継続）。発動対象は未決事項表で合意した「高リスク操作リスト＋設定閾値」に厳密限定し、緊急時の解除（環境変数／復旧後の自動解除）を Runbook 化する。
- **対応する受入条件 ID**: `AC-16`, `AC-22`, `AC-24`, `AC-27`, `AC-29`, `AC-38`, `AC-41`, `AC-42`。
- **期待結果と検証方法**:
  - 実 Retraced（または Retraced 障害シミュレーション）を停止して未配送 backlog が閾値を超過した状態を作り、以下を SQLite & PostgreSQL 両 DB で検証:
    1. 高リスク操作（例: 権限変更・公開設定変更・AI 鍵変更・承認確定・一括削除等）が HTTP/MCP ともに `503` で拒否され、DB が 1 行も変更されないこと。
    2. タスク/ノートの読取、検索、監査参照、アカウント無効化・セッション失効は継続すること。
    3. Retraced 再開により Worker が outbox をドレインすると自動でバックプレッシャー状態が解除され、高リスク操作が復旧すること。
  - 検証コマンド: `pnpm test:unit && pnpm test:db:sqlite && PROOD_TEST_DB=postgres ...`＋実 Retraced 試験 `pnpm test:retraced:sqlite` / `postgres`。

---

#### PR 46（`5C-04`）[条件付き]: S3 Object Lock による独立長期監査保全アーカイブ（`OBS-02`）
- **目的**: 配送済み `outbox_events` を削除（retention purge）する前に WORM（S3 Object Lock）有効バケットへ不変アーカイブし、削除保護・定期検証・復元時イベント突合を実現する。
- **依存関係・着手条件**: **PR 45 完了、かつ長期監査保全の法規・社内規程要件（保持期間、COMPLIANCE vs GOVERNANCE、暗号化方式、対象 S3 互換環境）の確定承認**（確定までは保留）。
- **変更範囲**:
  - [`packages/integrations/storage/src/s3.ts`](../packages/integrations/storage/src/s3.ts): 任意署名ヘッダ対応（`Content-MD5`, `x-amz-object-lock-mode`, `x-amz-object-lock-retain-until-date`）と独立 `AuditArchiveStoragePort` 実装。
  - [`packages/application/src/retention.ts`](../packages/application/src/retention.ts) / Outbox リポジトリ / DB 移行（`outbox_events` への追記列または独立アーカイブ台帳 `audit_archive_batches` テーブル）：未アーカイブ行は `purgeDeliveredBefore` で絶対に削除しないインターロック、チャンクバッチ＋SHA-256 マニフェスト記録。
  - CLI (`pnpm audit archive-verify` 等) & [`docs/deployment-and-recovery.md`](./deployment-and-recovery.md) Runbook 更新。
- **前提となる判断**: 添付バイナリと監査アーカイブは同一バケットに混在させない（別プレフィックス／別バケット＋専用最小権限 IAM）。アーカイブ先障害時も通常業務と Retraced 配送はブロックしない（retention 削除のみ抑止）。
- **対応する受入条件 ID**: `AC-19`, `AC-25`, `AC-27`, `AC-29`, `AC-40`, `AC-41`, `AC-42`。
- **期待結果と検証方法**: Object Lock 対応の S3 互換コンテナ（MinIO Object Lock 等）に対する実統合テストで、監査バッチ書込・期限内 `DeleteObject` 拒否確認・マニフェスト改ざん検知・未アーカイブ時の retention 削除抑止を検証。

---

#### PR 47（`5C-05`）: Stage 4.5 / 5B 繰り越し UI 補完（`@mention` 候補・List `startOn`・ビュー設定 & `createdBy` フィルタ UI）
- **目的**: バックエンド・契約・URL ルーティングまで完成している Stage 4.5 / 5B 残課題 UI（`@mention` 候補、`startOn` インライン編集、`subGroupBy` / `columnOrder` / `tab.icon` / `showEmptyGroups` / `createdBy` フィルタ UI）を統合し、日々の操作性を完結させる。
- **依存関係・着手条件**: `origin/main @ 1551f7af` から並行着手可（API / DB スキーマ変更なし）。
- **変更範囲**:
  - [`apps/web/src/task-pane/comments-section.ts`](../apps/web/src/task-pane/comments-section.ts)（または TimelineKit 接続部）: `@` 入力でのアクティブメンバー候補 UI（非メンバー・無効ユーザー除外、`UI-01` 権限/プロジェクト切替破棄、IME 変換中抑止）。
  - [`apps/web/src/task-list.ts`](../apps/web/src/task-list.ts): `startOn` セルのインライン編集・楽観ロック・エラー復帰。
  - [`apps/web/src/task-list/filters.ts`](../apps/web/src/task-list/filters.ts)、[`apps/web/src/project-view-tabs.ts`](../apps/web/src/project-view-tabs.ts)、`apps/web/src/i18n/views-{en,ja}.ts`: `createdBy` フィルタドロップダウン、`subGroupBy` / `columnOrder` / `tab.icon` / `showEmptyGroups` 操作 UI。
- **前提となる判断**: **全新規 UI コードを遅延チャンク内に閉じ、Eager Shell（`<= 12,288 B`）を 1 B も増やさない**。strict CSP 準拠（インライン `<script>` / `<style>` 属性ゼロ）。英語既定＋日本語辞書完備。
- **対応する受入条件 ID**: `AC-03`, `AC-34`, `AC-35`, `AC-38`, `AC-41`。
- **期待結果と検証方法**:
  - `pnpm measure:shell` が `<= 12,288 B` gzip を維持（目標 `6,300 B` 前後）。
  - 実 Chromium Playwright E2E（新規スペック）で、`@mention` 候補選択と通知発火、List 上の `startOn` インライン変更・競合、`subGroupBy`/`columnOrder`/`createdBy` 永続化とリロード再現、日本語 IME 変換中の候補・ショートカット非干渉、Viewer での読み取り専用をゼロ CSP/page/console エラーで検証。
  - 検証コマンド: `pnpm build && pnpm typecheck && pnpm check:boundaries && pnpm measure:shell && pnpm test:unit && pnpm test:e2e:sqlite`。

---

#### PR 48（`5C-06`）[需要採否]: リアクション / いいね ＋ Markdown 遅延レンダラ（Nobita 非混同）
- **目的**: 実需要の確定を条件に、コメント等へのリアクション機能と、タスク説明・コメントの安全な Markdown 遅延レンダリングを提供する。
- **依存関係・着手条件**: PR 47 完了後、**製品オーナーによる「リアクション」および「Markdown 表示」の実需要・仕様確定**（不要と判断された方はスコープ除外）。
- **変更範囲**:
  - リアクション（採用時）: DB 移行（SQLite/PG 共通テーブル `comment_reactions` 等）、アプリケーション Use Case（冪等トグル・レート制限・非公開/削除コメント保護・TimelineKit `projectionVersion` 更新）、Outbox 監査、UI。
  - Markdown 遅延レンダラ（採用時）: 独立遅延パッケージまたは `@prood/web` 遅延モジュール、strict CSP 対応の純粋 DOM 生成（生 HTML・危険 URI スキーム `javascript:`/`data:` 完全拒否）、Nobita 文書 JSON とは一切混同しない旨を設計明記。
- **前提となる判断**: `06 §3 / §5` 準拠（XSS・CSP 緩和禁止、クライアント計算での認可判定禁止、削除コメント上のリアクション秘匿）。
- **対応する受入条件 ID**: `AC-03`, `AC-05`, `AC-10`, `AC-18`, `AC-20`, `AC-22`, `AC-34`, `AC-35`, `AC-39`, `AC-41`。
- **期待結果と検証方法**: XSS 攻撃ベクタ（`<img onerror>`, `javascript:` URL, 長大ネストリスト ReDoS 等）がすべて無害化され CSP 違反 0 件、リアクションの認可負試験＋両実 DB 契約＋Playwright E2E 通過、`measure:shell` 増加 0 B。

---

#### PR 49（`5C-07`）[需要採否]: 公開読み取り専用リンク（厳格オプトイン） & 受付フォーム / メッセージ
- **目的**: 外部閲覧／受付ユースケースの需要が確定した場合に限り、厳格なセキュリティ ADR を前提としてオプトイン公開共有リンクと受付フォームを導入する（さらに分割する場合は `1 PR = 1 delta` でリンクとフォームを別 PR に分ける）。
- **依存関係・着手条件**: **実需要確定 ＋ 専任セキュリティ ADR（公開リンクの可視属性・PII 除外・失効 SLA・匿名レート制限・Nobita/Triage 境界）の事前の正式承認**。需要・承認が揃わない間は着手しない（保留）。
- **変更範囲**: 独立トークンハッシュ保存テーブル、公開専用 closed DTO マッパー（`users.email`/メンバー一覧/内部コメント/非公開添付/AI ログを構造上絶対に含めない）、ワークスペース管理者オプトイン制御・即時無効化、受付フォームの検証・サイズ上限・Triage 連携。
- **前提となる判断**: 単なる URL 秘匿（Security by Obscurity）に依存せず、期限＋失効＋機能オプトイン＋最小射影＋匿名アクセス監査を必須とする。
- **対応する受入条件 ID**: `AC-04`, `AC-05`, `AC-10`, `AC-11`, `AC-12`, `AC-18`, `AC-20`, `AC-22`, `AC-38`, `AC-41`。
- **期待結果と検証方法**: 無効化・期限切れ・未オプトイン時の 404/403 統一応答、非公開情報の非露出検証、匿名大量アクセスへのレート制限、両実 DB 契約・Playwright E2E 通過。

---

#### PR 50（`5C-08`）: Stage 5C 出口検証・ドキュメント統合・Production Gate 判定
- **目的**: Stage 5C で実装・検証した範囲（採用 PR 群、暗号化バックアップ/復元更新、`benchmarks.md`・`deployment-and-recovery.md`・`project-profile.md` 更新）を横断検証し、`12_Acceptance_Checklist.md §2` に基づく `Production Go / Conditional Go` 判定を確定する。
- **依存関係・着手条件**: Core トラック（PR 42, PR 43, PR 45, PR 47）および採用された条件付き PR 群の完了後。
- **変更範囲**:
  - `tests/contracts/stage5c-exit-backup.test.ts`（Stage 5C 新設テーブルがある場合の両 DB 暗号化バックアップ・復元）、`tests/e2e/stage5c-exit.spec.ts`（Enterprise OIDC / Capacity-Stop / UI 補完横断 Playwright）。
  - [`docs/project-profile.md`](./project-profile.md)（`SEC-05` / `OBS-02` / `ENG-02` の `Already Satisfied` 更新または保留項目の明確化）、[`docs/deployment-and-recovery.md`](./deployment-and-recovery.md)、[`docs/benchmarks.md`](./benchmarks.md)（Stage 5C 実測追加）。
- **前提となる判断**: `12_Acceptance_Checklist.md §1` の該当項目について、未実行と成功を混同せず、保留・未検証項目（例: Safari 実機支援技術、未採用 PR 群）を明確に分離記載する。
- **対応する受入条件 ID**: `AC-03`, `AC-25`, `AC-29`, `AC-38`, `AC-39`, `AC-41`, `AC-42`（Production Gate）。
- **期待結果と検証方法**:
  - `pnpm build && pnpm typecheck && pnpm check:boundaries && pnpm measure:shell && pnpm test:unit && pnpm test:db:sqlite && pnpm test:e2e:sqlite` がすべて終了コード 0。
  - GitHub Actions 12/12 CI（PostgreSQL 16/18 契約・SLA・E2E、SQLite、Retraced、Mailpit、Cross-browser）全通過、および Codex / 独立レビュー承認。

---

## 5. Stage 5C 全体の完了条件と未決事項

### 5.1 Stage 5C 全体の完了条件（Exit Criteria）

#### Core スコープ完了条件（Enterprise Production 判定に必須）
1. **企業 IdP 分離 (`SEC-05`)**: `PROOD_AUTH_PROFILE=standalone|enterprise` が分離され、Enterprise 構成で外部 OIDC ログイン＋外部 JWKS OAuth Resource Server（MCP）＋失効/無効化即遮断＋break-glass 監査が両実 DB で合格していること。
2. **MCP 評価完結 (`06 §2`)**: `docs/adr-0013-mcp-sdk-evaluation.md` で公式 `@modelcontextprotocol/sdk` の採用可否が決着し、全 76 ツールが共通 Tool Registry 下で境界・スコープ・`.strict()`・負の試験を満たしていること。
3. **監査容量保護 (`OBS-02` / `AC-42`)**: Retraced backlog 上限超過時の高リスク更新 fail-closed 停止（Capacity-Stop）、読取/無効化継続、自動解除・手動介入が Runbook 化され、実 DB＋Retraced 統合で検証されていること。
4. **繰り越し UI 完結 (`UI-01/02`)**: `@mention` 候補・List `startOn` 編集・ビュー拡張 UI・`createdBy` フィルタが遅延チャンクで完結し、Eager Shell **`<= 12,288 B` gzip**、`check:boundaries` 違反ゼロ、strict CSP エラーゼロを維持していること。
5. **証跡・文書整合**: [`docs/project-profile.md`](./project-profile.md) の Fit & Gap 表・未検証範囲・採用 OSS 表および [`docs/deployment-and-recovery.md`](./deployment-and-recovery.md)・[`docs/benchmarks.md`](./benchmarks.md) が最新実コード・実測値と一致し、12/12 CI と独立レビューを通過していること。

#### 条件付き / 需要駆動スコープの完了扱い
- SAML 2.0 / SCIM 2.0（PR 44）、S3 Object Lock 長期保全（PR 46）、リアクション/Markdown（PR 48）、公開リンク/受付フォーム（PR 49）は、各 PR の着手条件（需要／顧客要件／専用 ADR 承認）を満たして採択されたものについて実装・両 DB 試験を完了する。未採択項目については「理由・非開放範囲・再評価トリガー」を [`docs/project-profile.md`](./project-profile.md) へ明記した状態をもって Conditional Go / スコープ管理完了とする。

### 5.2 未決事項一覧（Open Decisions）

| ID | 論点 | 選択肢 / 判断ポイント | 意思決定者 | ブロッキング対象 PR |
| --- | --- | --- | --- | --- |
| **OD-01** | **公式 MCP SDK 移行採否** | `@modelcontextprotocol/sdk` へ本番トランスポート移行するか、Tool Registry 共通化のみ実施し `fastmcp` を維持するか | Tech Lead / Architect | **PR 42** で評価 ADR 確定（PR 42b 実施要否） |
| **OD-02** | **対象 Enterprise IdP と SAML/SCIM 要否** | 第一弾を OIDC + OAuth 2.1 JWKS に限定するか、初期リリースから SAML 2.0 / SCIM 2.0（Okta / Entra ID 等）を必須とするか | Product Owner / Security | PR 43（対象プロバイダ確定）、**PR 44**（着手判定） |
| **OD-03** | **break-glass 管理アカウント運用** | Enterprise モード時に緊急ローカル管理者アクセスを許可するか、本番環境では環境変数で原則無効化し障害時のみ一時解放するか | Security / SRE | **PR 43** |
| **OD-04** | **Retraced Capacity-Stop 閾値と対象操作分類** | backlog 上限（`pending` 件数 / 経過秒数）の既定値、および「停止する高リスク更新」と「継続する操作」の厳密リスト | SRE / Security / PO | **PR 45** |
| **OD-05** | **S3 Object Lock 保全要件（WORM）** | 保持モード（`GOVERNANCE` vs `COMPLIANCE`）、法規保持年数、アーカイブ周期（時間/日次）、対象オブジェクトストレージ（AWS S3 / MinIO / Garage） | Compliance / Security / SRE | **PR 46**（着手判定） |
| **OD-06** | **コラボ候補の製品需要順位** | リアクション・Markdown 遅延レンダラ・公開共有リンク・受付フォームのうち Stage 5C で実際に導入する機能と優先順位 | Product Owner | **PR 48 / PR 49**（着手判定） |
| **OD-07** | **`ENG-02`（SBOM / 脆弱性監視 SLA）導入** | [`docs/project-profile.md`](./project-profile.md) で `Minor Adjustment` とされている CycloneDX SBOM 自動生成・依存監査 CI を PR 42 以降または PR 50 に組み込むか | Tech Lead / Security | PR 42b / **PR 50** |
| **OD-08** | **`ADR-036`（AI 代理委譲と MCP 一括削除）** | `SEC-04` により保留中の AI エージェント代理委譲・高リスク MCP 一括操作解放を Stage 5C で扱うか、Stage 6+ へ送るか | Product Owner / Architect | PR 42（Registry 分類）/ スコープ外判断 |

---

## 6. Stage 5C 実施結果・Production Gate 判定（PR 50 時点）

> [!IMPORTANT]
> **Production Gate 判定（`2026-12-10` / PR 50）**: **`Conditional Go`**
> Core トラック（**PR 42 / 42b / 43 / 45 / 47 / 50**）はすべて完了し、SQLite および PostgreSQL 16・18 の両実 DB・実ブラウザ Playwright E2E・不変ガードレール（Schema `v44`、Eager Shell `6,286 B` gzip `<= 12,288 B`、boundary violation 0、strict CSP 違反 0）を充足しました。条件付き・需要駆動項目（PR 44 / 46 / 48 / 49、`ADR-036`、`OD-07`）および実ベンダーテナント（Okta / Entra ID / Keycloak）での実機疎通、Safari 実機支援技術、OTel Collector 本番 SLO は引き続き明示的な条件付き・未検証範囲として分離管理します。

### 6.1 PR 実施実績サマリ

| PR | 内容 | 状態 | マージ PR / 基準 SHA | 主な成果・ADR |
| --- | --- | --- | --- | --- |
| **PR 42 (`5C-01`)** | MCP 76 ツール Registry 抽出 & 公式 SDK 互換評価 | **完了** | PR #86 (`f1b9fc8`) | 共通 76 ツールカタログ＋`MCP_WITHHELD_TOOLS` (7 本) 抽出、[adr-0013](./adr-0013-mcp-sdk-evaluation.md) で移行採用決定 |
| **PR 42b (`5C-01b`)** | 公式 `@modelcontextprotocol/sdk` 本番移行・`fastmcp` 撤去 | **完了** | PR #87 (`c005c50`) | `@prood/integration-mcp-sdk` 切替、`fastmcp` 完全撤去、切替前後 OTel スパン比較・ロールバック手順記録（`adr-0013`） |
| **PR 43 (`5C-02`)** | Enterprise 認証プロファイル分離 & 外部 OIDC / JWKS RS | **完了** | PR #88 (`175248b`) | `PROOD_AUTH_PROFILE=standalone\|enterprise`、`@prood/integration-enterprise-oidc`、break-glass 統制、[adr-0014](./adr-0014-stage5c-enterprise-idp.md) |
| **PR 45 (`5C-03`)** | Retraced Outbox Capacity-Stop（高リスク更新遮断） | **完了** | PR #89 (`169e805`) | `PROOD_AUDIT_BACKPRESSURE_*` による `503 AUDIT_BACKPRESSURE` fail-closed 停止と自動復旧、[adr-0015](./adr-0015-stage5c-retraced-capacity-stop.md) |
| **PR 47 (`5C-05`)** | Stage 4.5 / 5B 繰り越し UI 補完 | **完了** | PR #90 (`d17749c`) | `@mention` 候補（IME/`readOnly` 保護）、List `startOn` 編集、`createdBy` フィルタ、`subGroupBy`/`columnOrder`/`showEmptyGroups`/`tab.icon` |
| **PR 50 (`5C-08`)** | Stage 5C 出口検証・ドキュメント統合・Production Gate 判定 | **完了** | 本 PR | 両実 DB 出口バックアップ復元試験 (`tests/contracts/stage5c-exit-backup.test.ts`)、横断 Playwright E2E (`tests/e2e/stage5c-exit.spec.ts`)、`benchmarks.md` / `project-profile.md` / `deployment-and-recovery.md` 統合 |
| **PR 44 (`5C-02b`)** | Enterprise SAML 2.0 / SCIM 2.0 連携 | **条件付き保留** | — | 顧客 IdP での SAML/SCIM 必須化が確定するまで OIDC + JIT + 手動/API 失効で運用 |
| **PR 46 (`5C-04`)** | S3 Object Lock 長期監査保全アーカイブ | **条件付き保留** | — | 法規/規程上の WORM モード・年数・対象ストレージ確定後に着手 |
| **PR 48 (`5C-06`)** | リアクション & Markdown 遅延レンダラ | **需要待ち保留** | — | 実需要・Nobita 非混同スコープ確定後に着手 |
| **PR 49 (`5C-07`)** | 公開読み取り専用リンク & 受付フォーム | **需要待ち保留** | — | 実需要確定＋専任セキュリティ ADR 承認後に着手 |

### 6.2 未決事項（`OD-01` 〜 `OD-08`）の解決状況

| ID | 論点 | Stage 5C 時点の決定・状態 |
| --- | --- | --- |
| **OD-01** | 公式 MCP SDK 移行採否 | **解決済み（`PR 42 / 42b`, `ADR-0013`）**: 公式 `@modelcontextprotocol/sdk` を本番採用し `fastmcp` 撤去完了 |
| **OD-02** | 対象 Enterprise IdP と SAML/SCIM 要否 | **第一弾確定（`PR 43`, `ADR-0014`）**: 標準 OIDC 1.0 + JWKS 採用。実テナント（Okta/Entra/Keycloak）疎通と SAML/SCIM (`PR 44`) は後続条件付き |
| **OD-03** | break-glass 管理アカウント運用 | **解決済み（`PR 43`, `ADR-0014`）**: 既定無効、明示許可リスト＋有効管理者限定＋既定 30 分 TTL＋レート制限＋監査記録 |
| **OD-04** | Retraced Capacity-Stop 閾値・対象分類 | **解決済み（`PR 45`, `ADR-0015`）**: `undelivered >= 10000` / `oldestUndeliveredAgeSeconds >= 1800` / `failed >= 100`、高リスク更新のみ `503`・読取/無効化継続 |
| **OD-05** | S3 Object Lock 保全要件 | **保留（`PR 46` 条件）**: 要件定義確定待ち |
| **OD-06** | コラボ候補の製品需要順位 | **保留（`PR 48 / 49` 条件）**: 需要確定および公開リンク用セキュリティ ADR 承認待ち |
| **OD-07** | `ENG-02`（CycloneDX SBOM / 脆弱性 SLA CI） | **後続継続課題**: `pnpm-lock.yaml` 固定・`fastmcp` 撤去まで実施済み。CI 自動 SBOM 生成は後続 PR で導入可 |
| **OD-08** | `ADR-036`（AI 代理委譲と MCP 一括削除） | **Stage 6+ へ送付（保留継続）**: 対象 7 ツールは共通 Tool Registry の `MCP_WITHHELD_TOOLS` として明示非開放を維持 |
