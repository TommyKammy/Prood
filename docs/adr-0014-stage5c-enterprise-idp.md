# ADR-0014: Stage 5C (`5C-02`) Enterprise IdP 認証プロファイル分離・外部 OIDC ログイン & 外部 MCP JWKS Resource Server 分離

- **Status**: Accepted — `OD-02` (Option A) & `OD-03` (Option A) Confirmed (`2026-12-09`)
- **Scope**: Stage 5C `PR 43`（`5C-02`: `SEC-05` / `AC-04`, `AC-05`, `AC-06`, `AC-07`, `AC-12`, `AC-19`, `AC-22`, `AC-38`, `AC-40`, `AC-41`）
- **Baseline**: `origin/main` @ `c005c5007495e77ef3583ec6590b43a0a4844311`（`PR 42b` マージ済み・Schema `v44`、`Eager Shell <= 12,288 B` gzip）
- **Related Plans & ADRs**:
  - [`docs/stage5c-implementation-plan.md`](./stage5c-implementation-plan.md)（§2.2, §4 `PR 43`, §5.2 `OD-02` / `OD-03`）
  - [`docs/project-profile.md`](./project-profile.md)（`SEC-05`）
  - [`docs/mcp-oauth-interop.md`](./mcp-oauth-interop.md)
  - [`docs/deployment-and-recovery.md`](./deployment-and-recovery.md)

---

## 1. Existing Decisions Audit (`OD-02` & `OD-03`)

`PR 43` 着手前に、リポジトリ内の [`docs/stage5c-implementation-plan.md`](./stage5c-implementation-plan.md)、[`docs/project-profile.md`](./project-profile.md)、および統合実装計画書を全件照合した結果、以下のとおり 2 つの未決事項（`OD-02`, `OD-03`）は着手時点で **確定済み決定が存在せず未決（Open Decision）** であったため共通基盤実装後にユーザー確認を仰ぎ、`2026-12-09` に双方 **確定（Accepted）** した。

| ID | 論点 | 着手時照合結果 → 確定結果 | リポジトリ根拠 | 本 PR (`5C-02`) での扱い・確定方針 |
| --- | --- | --- | --- | --- |
| **`OD-02`** | **対象 Enterprise IdP**（Okta / Microsoft Entra ID / Keycloak 等と SAML 2.0 / SCIM 2.0 優先度） | 未決 → **確定（案①A 承認）** | `docs/stage5c-implementation-plan.md` §2.2, §5.2（Okta / Entra ID / Keycloak の候補列挙のみ） | 特定ベンダへロックインせず、**標準 OIDC 1.0 Discovery + Authorization Code + PKCE (`S256`) + JWKS**（`scope` および Entra 風 `scp` 配列の両対応含む）を共通基盤として採用する。**Okta / Microsoft Entra ID / Keycloak の実テナント検証および SAML 2.0 / SCIM 2.0 の判断は後続（`PR 44` 等）へ分離する**。 |
| **`OD-03`** | **緊急管理者（Break-Glass）アクセス運用方針**（無効化 vs 制限付許容） | 未決 → **確定（案②A 承認）** | `docs/stage5c-implementation-plan.md` §5.2（既定無効 / 許可リスト + 監査 / 完全廃止の選択肢あり） | Fail-closed 原則に基づき **既定無効（`PROOD_ENTERPRISE_BREAK_GLASS_ENABLED=false`）** とし、明示的有効化時も **許可リスト（`PROOD_ENTERPRISE_BREAK_GLASS_EMAILS`）上の有効なインスタンス管理者だけに限定** し、**短時間セッション（既定 30 分 = `1800s`）・レート制限（送信元 IP / メール）・Better Auth 資格情報主体一致検証・成功／拒否の全試行監査（`auth.break_glass.succeeded` / `auth.break_glass.denied`）** を適用する。 |

---

## 2. Context & Architecture Decisions

従来の Prood は `better-auth` + `@better-auth/oauth-provider` による自己完結型 **Standalone** 構成のみであり、以下が構造的ギャップとして存在した。

1. [`packages/application/src/mcp.ts`](../packages/application/src/mcp.ts) の `createMcpIdentityUseCase` が `"better-auth"` を固定値としていた。
2. `/api/v1` Web 認証・`/.well-known/oauth-authorization-server`・`/mcp` Bearer トークン検証がローカル Better Auth AS に直結していた。
3. 同一メール・別 IdP の衝突時、メール検証済みであれば既存ユーザーへ自動リンクしうる経路が存在し、アカウント乗っ取りリスクがあった。

これらに対し、`1 PR = 1 delta`（**DB スキーマ `v44` 無変更・新規サードパーティ npm 依存 0・Eager Shell 増加 0 B**）で以下を決定・実装した。

### 2.1 `PROOD_AUTH_PROFILE` による認証プロファイル分離（Fail-Closed）

- 環境変数 `PROOD_AUTH_PROFILE` を `"standalone"`（未設定時の既定）または `"enterprise"` に限定し、不正値は起動時に即失敗する（[`resolveAuthProfileFromEnv`](../packages/integrations/enterprise-oidc/src/config.ts)）。
- 新規統合パッケージ [`@prood/integration-enterprise-oidc`](../packages/integrations/enterprise-oidc/src/index.ts)（`AuthPort & McpTokenVerifier` を同時実装、既存 `jose` `^6.0.0` のみ使用）を新設し、[`apps/server/src/index.ts`](../apps/server/src/index.ts) のみがプロファイルに応じてアダプタを切り替える。[`scripts/check-boundaries.mjs`](../scripts/check-boundaries.mjs) により `application` / `server/app.ts` / `apps/web` への漏洩を静的禁止した。
- **Standalone 回帰保証**: `PROOD_AUTH_PROFILE=standalone` では従来どおり Better Auth ログイン・ローカル DCR・Better Auth MCP OAuth 2.1 を維持する。
- 新設公開プロファイルエンドポイント `GET /api/v1/auth/profile` は `Cache-Control: no-store` で現行プロファイル・`oidcLoginPath`・`breakGlassEnabled` を返す。

### 2.2 Enterprise Web OIDC SSO（Authorization Code + PKCE `S256`）と DB 非変更セッション設計

- `GET /api/auth/enterprise/login` が暗号学的ランダムな `state` / `nonce` / PKCE `code_verifier` (`S256`) を署名付き短寿命トランザクション Cookie（`prood_oidc_tx`、`HttpOnly`, `SameSite=Lax`, TTL `300s`）へ保存し、IdP 認可エンドポイントへ `302` リダイレクトする。
- `GET /api/auth/enterprise/callback` は 1 回限りの `txId` 消費（リプレイ拒否）、`state` / `nonce` / `iss`（末尾スラッシュを含む厳密一致保持） / `aud` / `azp` / 非対称署名アルゴリズム限定（`RS256/384/512`, `ES256/384/512`, `PS256`, `EdDSA`）・オプションの `acr`/`amr` MFA ポリシー・ID Token または `userinfo` 由来の `email_verified === true` を厳格検証する。
- **Web UI 導線（Eager Shell 増加 0 B）**: 動的ロードされる [`apps/web/src/login-form.ts`](../apps/web/src/login-form.ts) が `GET /api/v1/auth/profile` を参照し、`profile === "enterprise"` 時はローカル認証フォームを隠して `/api/auth/enterprise/login?returnTo=...` への SSO 導線（および `breakGlassEnabled: true` 時のみ折りたたみ式の緊急管理者フォーム）を表示する。
- **セッション維持・永続失効方式の根拠**: 既存 `auth_session.userId` は Better Auth の `auth_user(id)` への外部キー制約を持つため、外部 OIDC ユーザー用に `auth_session` へ書くと失敗またはスキーマ変更が必要になる。そのため Enterprise セッションはサーバー秘密鍵由来 HMAC-SHA256 署名 JWT Cookie（`prood_ent_session`、`iatMs` ミリ秒保持）で発行し、**毎リクエスト `getSession()` 内で DB `users` テーブルを再照会して `disabled_at`・`tokens_valid_after`（再起動・複数インスタンス間で永続する失効境界）**とプロセス内 `revokedSessionIds` を強制する。`POST /api/auth/sign-out` 時は `revokedSessionIds` に加え DB `users.tokens_valid_after` を更新するため、再起動後や他インスタンスでの Cookie リプレイも即拒否される（後続の再ログイン時は `iatMs > tokens_valid_after` を保証して発行）。

### 2.3 Enterprise `/mcp` 外部 JWKS Resource Server 分離

- `PROOD_AUTH_PROFILE=enterprise` 時：
  - `GET /.well-known/oauth-protected-resource` および `/.well-known/oauth-protected-resource/mcp` は `authorization_servers: [config.issuer]`（外部 IdP Issuer）と `scopes_supported: config.mcpScopes`（既定 `["openid", "profile", "email", "prood:read", "prood:write"]`、`PROOD_OIDC_MCP_SCOPES` で上書き可）を返す。
  - `GET /.well-known/oauth-authorization-server*` および `GET /api/auth/jwks` は無効化（`404`）する。
  - `POST /mcp` は外部 IdP の Discovery/JWKS（`kid` ミス時自動リフレッシュ）を用い、署名・`iss`・`aud`（`PROOD_OIDC_MCP_AUDIENCE` または `mcpResource`）・`resource`・`exp`・非対称アルゴリズム・`cnf` DPoP トークン拒否・`acr`/`amr` MFA・`scope`/`scp` 充足（不足時は `403 insufficient_scope`）・DB `disabled_at`・`tokens_valid_after`（`iat * 1000 <= tokens_valid_after` を拒否）・`email_verified === true`・アカウント衝突を検証する。
- [`createMcpIdentityUseCase`](../packages/application/src/mcp.ts) は `token.authProvider` を透過伝播し、Web ログインと同じ内部 `usr_*` を解決する。

### 2.4 同一メール別 IdP 衝突防御・未検証メール拒否・ローカル認証遮断

- [`resolveUserInTx`](../packages/application/src/auth.ts) において `(authProvider, authSubject)` 一致が存在せずメール一致のみ見つかった場合、当該 `user.id` の既存 `auth_identities` を `listAuthIdentitiesForUser` で確認し、**別の `(authProvider, authSubject)` が既に紐づいている場合は即 `IdentityConflictError`（`403 error.identityConflict` / MCP `401`、監査理由 `IDENTITY_CONFLICT`）として自動リンクを絶対に行わない**。また `authProvider !== "better-auth"` の新規作成時も `emailVerified !== true` を拒否する。
- Enterprise モードでは以下のローカル認証／登録経路をすべて `403` + `outbox_events`（`auth.failed`）で遮断する。
  - `POST /api/auth/sign-up/email`, `POST /api/auth/sign-in/email`（`error.enterpriseAuthOnly`）
  - `POST /api/auth/oauth2/*`（DCR `POST /api/auth/oauth2/register` 含む、`error.enterpriseOAuthDisabled`）
    - `POST /api/v1/bootstrap/admin`, 未認証 `POST /api/v1/invitations/accept`, `POST /api/v1/auth/password-reset/complete`（`error.enterpriseAuthOnly`；OIDC ログイン済み招待受諾は引き続き許可）
- **初期 Enterprise インスタンス管理者プロビジョニング経路**: Enterprise モードでは公開 HTTP `bootstrap/admin` とローカルパスワードを遮断する一方、信頼された演算子向けに [`runAdminCli`](../apps/server/src/index.ts) の **`admin external-admin --email <email> --name <name> [--provider <providerId> --subject <sub>]`**（[`createExternalInitialAdmin`](../packages/application/src/work/admin-use-cases.ts)）を提供する。`--provider`/`--subject` 指定時はその外部 IdP 主体を直接紐付け、省略時は `auth_identities` を持たない `isInstanceAdmin: true` ユーザーを作成して初回検証済み OIDC ログイン時にのみ安全に紐付け、`better-auth` 資格情報の事前作成による衝突を回避する（`activeAdmins > 0` なら `409` で fail-closed 拒否）。

### 2.5 Break-Glass 緊急管理者アクセス（Fail-Closed + 監査）

- 既定 `false`（無効時は `403 error.breakGlassDisabled` + `auth.break_glass.denied`）。
- 有効化には `PROOD_ENTERPRISE_BREAK_GLASS_ENABLED=true` と `PROOD_ENTERPRISE_BREAK_GLASS_EMAILS`（空禁止・起動時検証）が必要。
- `POST /api/auth/enterprise/break-glass` は `trustedOriginMiddleware` + `mutatingApiGuard` で CSRF 保護され、認証試行前のスライディングウィンドウ レート制限（送信元 IP あたり 20 回/60 秒、メールアドレスあたり 5 回/60 秒超過で `429 RATE_LIMITED` + `Retry-After`）、許可リスト一致、アクティブ（`disabled_at IS NULL`）、`isInstanceAdmin === true`、Better Auth パスワード検証一致、および `("better-auth", authSubject)` が対象 `dbUser.id` と一致することを要求し、短寿命（既定 30 分 `1800s`、最大 `14400s`）セッションを発行する。成功・拒否（レート制限超過含む）の双方が `outbox_events`（`auth.break_glass.succeeded` / `auth.break_glass.denied`）へ記録される。

### 2.6 環境変数一覧（Enterprise OIDC）

| 環境変数 | 既定 / 必須 | 説明 |
| --- | --- | --- |
| `PROOD_AUTH_PROFILE` | `standalone`（任意） | `standalone` または `enterprise` |
| `PROOD_OIDC_ISSUER` | Enterprise 時必須 | 外部 IdP Issuer URL（本番 `https://` 必須） |
| `PROOD_OIDC_CLIENT_ID` | Enterprise 時必須 | OIDC クライアント ID |
| `PROOD_OIDC_CLIENT_SECRET` | 任意 | Confidential クライアント用シークレット |
| `PROOD_OIDC_TOKEN_ENDPOINT_AUTH_METHOD` | Discovery 自動判定 (`client_secret_post` / `client_secret_basic`) | Token Endpoint 認証方式（未指定時は Discovery の `token_endpoint_auth_methods_supported` に従い HTTP Basic / POST を選択） |
| `PROOD_OIDC_PROVIDER_ID` | `oidc:<issuer>` | `auth_identities.auth_provider` 識別子（`better-auth` 禁止） |
| `PROOD_OIDC_DISCOVERY_URL` | `<issuer>/.well-known/openid-configuration` | Discovery 上書き URL |
| `PROOD_OIDC_SCOPES` | `openid profile email` | OIDC Web ログイン要求スコープ（`openid` 自動包含） |
| `PROOD_OIDC_MCP_SCOPES` | `openid profile email prood:read prood:write` | `/mcp` Protected Resource Metadata (`scopes_supported`) 広告スコープ |
| `PROOD_OIDC_MCP_AUDIENCE` | `<baseURL>/mcp` | 許可 `aud` リスト（カンマ・空白区切り） |
| `PROOD_OIDC_REQUIRED_ACR_VALUES` | 任意（空） | 必須 `acr` 許容リスト（設定時は照合一致必須） |
| `PROOD_OIDC_REQUIRED_AMR_VALUES` | 任意（空） | 必須 `amr` 許容リスト（例: `mfa`） |
| `PROOD_OIDC_SESSION_TTL_SECONDS` | `28800` | Enterprise Web セッション TTL（最大 7 日） |
| `PROOD_OIDC_ALLOW_INSECURE_HTTP` | `false` | 本番での loopback `http://` テスト許可フラグ |
| `PROOD_ENTERPRISE_BREAK_GLASS_ENABLED` | `false` | 緊急管理者ログイン有効化（fail-closed） |
| `PROOD_ENTERPRISE_BREAK_GLASS_EMAILS` | 有効時必須 | 許可済みインスタンス管理者メールアドレスリスト |
| `PROOD_ENTERPRISE_BREAK_GLASS_SESSION_TTL_SECONDS` | `1800` | Break-Glass セッション TTL（最大 `14400s`） |

---

## 3. Verification Scope Separation (Verified vs Remaining Real-Provider Checks)

| 検証カテゴリ | 実施環境・対象 | 確認内容 |
| --- | --- | --- |
| **実施・合格済み（ローカル完結）** | 単体試験 + 境界検査 + Eager Shell + ローカル HTTP OIDC/JWKS テストサーバー (`127.0.0.1:0`, RSA `RS256` 署名 + live 鍵ローテーション) × **SQLite** & **PostgreSQL 16 / 18** | Config/環境変数 fail-closed、Standalone 回帰、Enterprise OIDC PKCE (`S256`)/`state`/`nonce`/`userinfo` ログイン、Web API → `/mcp`（実 `@modelcontextprotocol/sdk` Client + `scp`/`scope`）、JWKS 鍵ローテーション、サインアウト即失効、不正署名/`iss`/`aud`/`resource`/`exp`/`acr`/`amr`/`scope`/`cnf`/無効化(`disabled_at`)/失効(`tokens_valid_after`)/未検証メール/同一メール別 IdP 衝突非リンク、ローカル登録・DCR・bootstrap 遮断、Break-Glass ポリシー・監査 (`auth.break_glass.*`) |
| **実環境で未確認の残項目（Real Provider & PR 44）** | **実 Okta / Microsoft Entra ID / Keycloak テナント**（外部商用・SaaS IdP 環境） | 実 IdP 固有の `aud` / Entra Application ID URI / Keycloak クライアントマッパー / `scp` vs `scope` / MFA 時 `acr`/`amr` 実値・多要素再認証応答 / Back-channel or RP-initiated logout 挙動、および顧客要望に依存する **SAML 2.0 / SCIM 2.0（`PR 44`）** |

---

## 4. Confirmed Decisions (`OD-02` & `OD-03` — Approved `2026-12-09`)

1. **`OD-02`（対象 IdP と適用範囲 — 案①A 確定）**:
   - `PR 43` は **標準 OIDC 1.0 + JWKS 共通基盤** を採用する。
   - **Okta・Microsoft Entra ID・Keycloak の実テナント検証** および **SAML 2.0 / SCIM 2.0** の着手判断は後続 PR（`PR 44` 等）へ分離し、§3 の残項目として追跡する。
2. **`OD-03`（緊急管理者 Break-Glass アクセス方針 — 案②A 確定）**:
   - Enterprise モードでは緊急管理者アクセスを **既定無効（fail-closed）** とする。
   - 明示的に有効化した際も **許可リスト上の有効なインスタンス管理者だけに限定** し、**短時間セッション（既定 30 分 = `1800s`）・レート制限・成功および拒否の全試行監査** を必須要件として適用する。
