# ADR-0004: Stage 3 事前設計決定 — Nobita 取込方式・CSP 適合・外部貼り付け画像・添付配信セキュリティ

- **Status**: Accepted（Stage 3 着手前ゲート承認済み）
- **Date**: 2026-12-02
- **Scope**: Stage 3（PR `17` 添付ストレージ基盤・PR `18` Nobita Knowledge、および以降のノート／添付利用機能全般）
- **参照ベースライン**:
  - Prood: `main @ fa34044`（Stage 0–2 完了時点、DB スキーマ `v12`）
  - Nobita: `https://github.com/TommyKammy/Nobita.git` `main @ a493770`（`@nobita/core@0.1.0`・`@nobita/element@0.1.0`、MIT ライセンス、実行時外部依存ゼロ）
- **現行の取込版（2026-12-27）**: [Nobita v0.1.1](../packages/vendor/nobita-UPSTREAM.json)（core・element）。文書の保存形式は v1 のまま。

## Context

Stage 3 では、PR `17` で添付ストレージ基盤と同一オリジン認可プロキシを導入し、PR `18` で `<nobita-editor>`（`@nobita/core`・`@nobita/element`）を用いた Knowledge ノート編集基盤を導入する。計画書（`new-atlas-stage3-5-pr-plan.md`）では、Stage 3 着手前の判断ゲートとして以下 4 点を ADR で事前確定することを必須としている。

1. **Nobita の CSP 適合方式**（基準 CSP `default-src 'self'; frame-ancestors 'none'` との整合）
2. **外部貼り付け画像および Doc 内画像 URL の扱い**
3. **npm 未公開の Nobita パッケージ取込方式**
4. **添付配信セキュリティ（同一オリジン認可プロキシ・書込契約・安全な孤児回収）**

加えて、本 ADR 策定および設計レビューでの実コード監査（`Prood @ fa34044` および `Nobita @ a493770`）により、以下の具体的な技術事実を確認した。

### 実コード監査で確認した事実

1. **Prood の現行 CSP と共通シェル予算**:
   - `apps/server/src/index.ts` はすべての HTML レスポンスに `Content-Security-Policy: default-src 'self'; frame-ancestors 'none'`、`X-Frame-Options: DENY`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer` を付与している。
   - `apps/web` の共通シェル転送量は現在 **`16,219 B` gzip**（Stage 2 ハード上限 `16,384 B` に対し残余 `165 B`、Stage 3 実測目標 `<= 12,288 B`）。一方、`@nobita/element/dist/nobita.js` 単体は **`419,931 B` raw / `114,636 B` gzip**（うち `styles.js` が `71,608 B` raw / `11,727 B` gzip）であり、共通シェルへの静的混入は一切許容されない。
2. **Nobita のスタイル注入箇所**:
   - `packages/element/src/editor.ts`（L352–353, L379）が ShadowRoot 初期化時に `document.createElement('style'); style.textContent = styles;` を生成・挿入しており、これは `default-src 'self'`（`style-src 'self'` 継承）下で**確実に CSP 違反となる**。
   - `packages/element/src/styles.ts` に外部 `url(...)`、`@import`、`data:` URI は**1 件も存在しない**。
   - `packages/element/src/table-of-contents.ts`（L37）が `list.style.cssText = '...'` を使用している（他はすべて個別 CSSOM プロパティ `element.style.prop = ...`）。
   - `packages/element/src/*` の `innerHTML` 使用箇所はすべて固定 SVG アイコン定数（`icons.ts`）のみであり、ユーザー入力の挿入はない。`packages/core/src/{text.ts,serialize.ts}` の `style="..."` はクリップボード／HTML エクスポート用文字列生成であり、エディタ描画 DOM には使用されない。
3. **Nobita 内の画像・メディア URL 流入経路**:
   - 画像ファイル貼り付け・D&D（`editor.ts`）は `ImageUploadHandler` を経由するが、以下の経路では現在 **`safeImageSrc` が `http:` / `https:` / `data:image/` / `blob:` を無条件に許可**し、かつ独自クリップボード形式は HTML パーサーを経由せず直接モデルへ挿入される。
     - Nobita 独自クリップボード形式 `application/x-nobita+json`（`clipboard.ts` L531 — `text/html` より先に優先デコードされる）
     - Database 行コピー／貼り付け独自形式 `DATABASE_ROWS_MIME`（`database-view.ts` L3475）
     - HTML ペースト時の `<img src="...">`（`clipboard.ts` L405–418）
     - Markdown ペースト時の `![alt](url)`（`core/src/markdown.ts` L530–536）
     - 画像ブロックの URL 直接入力 UI（`block-view.ts` L484–495）
     - Database `image` カラムの URL 直接入力 UI（`database-popovers.ts` L1028–1053）
     - Database `files` カラム（`DatabaseFile.url`）および `people` カラム（`DatabasePerson.avatarUrl`）
4. **Nobita のページリンク保持構造とフォールバック挙動**:
   - `packages/element/src/inline-dom.ts`（L452–459）および `packages/element/src/block-view.ts`（L383–386）は、`resolvePage(pageId)` が `null` を返した場合に Doc JSON 内の生タイトル（`marks.page.title`・`run.text`・`block.props.pageTitle`）へフォールバック表示する。
   - さらに `packages/core/src/types.ts`（L49–55, L132–157）の構造上、`TableCell` および `DatabaseCell` は `runs?: InlineRun[]` に加えてプレーンテキスト投影 `text` を併せ持ち、`DatabaseRow` は行詳細本文 `row.page?.content: InlineRun[]` を持つ。`runs` だけをマスクしても `cell.text` や `row.page.content` に元タイトルが残留し得る。

---

## Decision

### 1. Nobita の CSP 適合：Constructable Stylesheets を採用し、基準 CSP を無例外維持する

Prood の HTML 基準 CSP は Stage 3 以降も **`default-src 'self'; frame-ancestors 'none'`** を維持し、`'unsafe-inline'`・`'unsafe-eval'`・外部オリジン・`data:` の例外を追加しない。

#### 採用方式
- `<nobita-editor>` の Shadow DOM スタイル適用を、`<style>` 要素の動的生成から **Constructable Stylesheets（`new CSSStyleSheet()` + `sheet.replaceSync(styles)` + `shadowRoot.adoptedStyleSheets`）** へ置き換える。
  - モジュールスコープで単一の `CSSStyleSheet` インスタンスを遅延生成・共有し、複数の `<nobita-editor>` インスタンスで再利用する。
  - W3C CSP Level 3 および対象ブラウザ（Chromium 73+ / Firefox 101+ / Safari 16.4+）において、Constructable Stylesheets はインライン `<style>` 要素を生成しないため、**`'unsafe-inline'` も nonce も不要で `default-src 'self'` のまま動作する**。
  - 静的プリロード済みの `index.html`・ETag・`Cache-Control` 設計を変更せずに済む。
- 併せて以下を適用する：
  - `table-of-contents.ts` の `list.style.cssText = '...'` を個別 CSSOM プロパティ設定またはスタイルシート内クラスへ置換する（ブラウザ差異による `style-src-attr` 誤検知を防止）。
  - `styles.ts` に外部 `url(...)`、`@import`、`data:` URI を含めない契約を維持する。
  - ユニットテスト用の軽量 DOM（`CSSStyleSheet.prototype.replaceSync` 非対応環境）に限り安全なフォールバック経路を許容し、**実ブラウザ（`adoptedStyleSheets` 対応環境）では `<style>` 要素を一切生成しない**。

#### 検討した代替案と不採用理由
| 案 | 評価 | 結論 |
|---|---|---|
| **Constructable Stylesheets（採用）** | `'unsafe-inline'`・nonce 不要。静的 HTML 配信を維持でき、ShadowRoot 間でシート共有可能。主要 3 エンジンすべて標準対応 | **採用** |
| リクエスト毎の CSP `nonce` 発行 | 静的 `index.html` を動的テンプレート化する必要があり、ETag／キャッシュ構造と Web Component への `nonce` 伝搬 API が複雑化 | 不採用 |
| `style-src 'self' 'unsafe-inline'` 緩和 | 基準 CSP 方針に反し、CSS インジェクション耐性を低下させる | 不採用 |
| ShadowRoot 内 `<link rel="stylesheet" href="/assets/...">` | 追加 HTTP ラウンドトリップと FOUC（未スタイル描画）が発生し、esbuild のチャンク管理と別経路のアセット URL 受け渡しが必要 | 不採用 |

---

### 2. Nobita 依存取込方式：コミットピン留め Vendoring を採用する

`@nobita/core` および `@nobita/element` は現時点で npm レジストリ未公開であり、同一オーナーのリポジトリ（`TommyKammy/Nobita`）でモノレポ構成（`"@nobita/core": "workspace:*"`）として管理されている。

#### 採用方式
- 上流 `TommyKammy/Nobita` の特定コミット（Constructable Stylesheets 対応および後述 §3 のメディア参照検証フックを含むピン留め SHA）を基準に、**Prood リポジトリ配下へソースコードごと Vendoring** する。
  - 配置先：`packages/vendor/nobita-core`（パッケージ名 `@nobita/core`）および `packages/vendor/nobita-element`（パッケージ名 `@nobita/element`）。`pnpm-workspace.yaml` に `packages/vendor/*` を追加し、通常の workspace パッケージとして `tsc -b`・esbuild・Vitest から透過的に参照する。
  - 上流由来と差分を追跡するため、`packages/vendor/nobita-core/UPSTREAM.json` および `packages/vendor/nobita-element/UPSTREAM.json`（`repository`, `commit`, `syncedAt`, `license`, `localPatches`）と上流 `LICENSE`（MIT）を同梱する。
  - CSP 適合パッチおよびメディア参照検証フックは原則 `TommyKammy/Nobita` 上流にも PR 還元し、Prood 側の独自パッチ残存をゼロまたは最小に保つ。
  - 将来 `@nobita/core`・`@nobita/element` が npm レジストリに正式公開された場合は、インポート名（`@nobita/core`, `@nobita/element`）を変えずに `package.json` のバージョン指定へ差し替えられる。

#### 2026-12-04 追補：ローカルパッチ 0 件の tarball Vendoring への移行（Nobita `0bf531e`）
- Prood 側で維持していた 5 件のローカルパッチ（strict CSP Constructable Stylesheets & `style.cssText` 除去、メディア URL サニタイズフック `sanitizeMediaUrl` / `onBlockedMediaUrl`、Safari/WebKit `getComposedRanges`＋後方選択向き保持、タイトル欄 IME 確定 Enter ガード、`disconnectedCallback` 同期 reparenting 耐性）はすべて `TommyKammy/Nobita` 上流へ還流・マージ済み（Issues #40〜#44 / PRs #45〜#49、固定 SHA `0bf531ecb19c18d1414ec15b55e8b7d31df619aa`）。
- これに伴い、TimelineKit（ADR-0005）と同じく、ソースコピー（`packages/vendor/nobita-core/`, `packages/vendor/nobita-element/`）を撤去し、固定 SHA から `pnpm pack` した `packages/vendor/nobita-core-0.1.0.tgz` / `packages/vendor/nobita-element-0.1.0.tgz`＋ルート `pnpm.overrides["@nobita/core"]`＋`packages/vendor/nobita-UPSTREAM.json`（SHA-256・`localPatches: []`）方式へ移行した。公開インポート（`@nobita/core`, `@nobita/element`, `@nobita/element/locales/ja`）と境界・オフライン `--frozen-lockfile` 再現性はそのまま維持される。

#### パッケージ境界（`scripts/check-boundaries.mjs` 強制）
- `@nobita/core`（純粋 TypeScript・DOM/Node 依存ゼロ）：`packages/features/knowledge/server`（文書パース・サイズ検証・メディア URL 検証・ページリンク権限サニタイズ・ページ参照表示名を除外した検索用プレーンテキスト抽出）および `packages/features/knowledge/browser` の双方から import 可。
- `@nobita/element`（ブラウザ専用 Web Component）：`packages/features/knowledge/browser` からのみ import 可。**サーバー側（`apps/server`, `apps/worker`, `packages/features/*/server`）および共通シェル（`apps/web/src/shell-entry.ts` の eager グラフ）からの import を `pnpm check:boundaries` で禁止する**。
- `apps/web` は `packages/features/knowledge/browser` を `dynamic import()` のみで遅延読込し、`pnpm measure:shell` により共通シェルへの混入が 0 B であることを CI で継続検証する。

#### 検討した代替案と不採用理由
| 案 | 評価 | 結論 |
|---|---|---|
| **コミットピン留め Vendoring（採用）** | オフライン・Docker ビルド・CI で 100% 再現可能。`workspace:*`・`tsc -b`・esbuild 分割・境界検査と完全整合。将来 npm 移行もインポート変更不要 | **採用** |
| コミットピン留め git 依存（`github:...#<sha>`） | モノレポ内サブパッケージ参照（`workspace:*`）の解決やビルド時 `git`／外部ネットワーク／認証依存が Dockerfile・CI の破壊要因になる | 不採用 |
| npm 公開を待って導入 | Stage 3 実装を外部公開作業にブロッキングさせてしまう | 不採用 |

---

### 3. 外部貼り付け画像・Doc 内メディア URL の扱い：Strict Allowlist・既存失効参照の編集継続・全ペースト形式の共通検証

ノート内の外部画像 URL は、(1) 閲覧者の IP・閲覧時刻・User-Agent を第三者へ漏洩させるトラッキングピクセル、(2) `img-src 'self'` CSP 違反、(3) サーバー代理取得時の SSRF／DNS リバインディング／内部ネットワーク探索／帯域枯渇、の原因となる。

#### 3.1 サーバー側検証契約（形式は常時厳格・権限／存在は差分検証）
1. **サーバー側代理フェッチ（外部 URL からの自動ダウンロード取込）は採用しない**。
2. **形式検証（全メディア参照に対して常時必須）**:
   - ノート JSON 内のすべてのメディア参照フィールド（`image` ブロックの `props.src`、Database `image` カラムセルの `text`、Database `files` カラムの `DatabaseFile.url`、Database `people` カラムの `avatarUrl`）について、保存を許可する文字列形式は **Prood PR 17 の同一オリジン添付プロキシ正規相対パスのみ**とする：
     - 形式：`/api/v1/attachments/<attachmentId>`（`<attachmentId>` は `att_<26文字小文字Crockford Base32>`。クエリ文字列・フラグメント・`..`・スキーム・ホスト名不可）
   - 任意の外部 URL（`http://`, `https://`, `//`）、`data:`、`blob:`、不正パスは、新規・既存・履歴復元を問わず**サーバー側で無条件に `422`（`INVALID_NOTE_MEDIA_REFERENCE`）拒否し、DB へ永続化しない**。
   - **例外（通常のハイパーリンク）**：テキストのリンクマーク（`marks.link`）や Database `url` カラムはクリック遷移先であり自動読込（サブリソース取得）されないため、引き続き `safeHref`（`http:` / `https:` / `mailto:` / 相対パス）を許可し、`rel="noopener noreferrer"` 付きで開く。
3. **権限・存在・MIME の検証（参照位置＋用途ベースの差分検証と既存失効参照の編集継続）**:
   - ノートエディタから新規アップロードされる画像は原則そのノート自身（`ownerType = "note", ownerId = noteId`）を所有先として作成するが、同一ワークスペース内の別タスク／別ノートの添付を参照するケースや、参照先添付が後日削除・権限変更されるケースを考慮し、比較単位と判定規則を厳密に定義する。
   - **比較単位（タプル集合 `R`）**：単なる `attachmentId` の集合ではなく、**安定した参照位置キー・用途・添付 ID の 3 つ組 `(slotKey, usageKind, attachmentId)`** で比較する。
     - `usageKind`：`'image' | 'file' | 'avatar'`（`'image'`・`'avatar'` は検証済み安全ラスタ画像 MIME 必須、`'file'` は一般許可添付 MIME を許可）
     - `slotKey`（Nobita の安定 ID に基づく参照位置。本文編集やブロック順序の並べ替え・インデント変更では変化しない）：
       - `image` ブロック：`block:<block.id>:image`（用途 `'image'`）
       - Database `image` セル：`db:<block.id>:row:<row.id>:col:<column.id>:image`（用途 `'image'`）
       - Database `files` セル要素：`db:<block.id>:row:<row.id>:col:<column.id>:file:<file.id>`（用途 `'file'`）。Nobita の `parseFiles` は `file.id` が欠落した要素も受理するため、**`file.id` が欠落・空の要素は新規参照として厳格検証したうえで、初回保存時にサーバー側で不変の安定 ID を採番・正本 Doc JSON へ永続化し、応答にも採番済み `file.id` を返す**。これにより Prood に保存済みのすべての `DatabaseFile` 要素が安定 `slotKey` を保持し、以後の権限剥奪・失効後も本文編集を継続できる。
       - Database `people` セル要素：`db:<block.id>:row:<row.id>:col:<column.id>:person:<person.id>:avatar`（用途 `'avatar'`）
   - **新規追加・変更・複製・用途変更された参照（`R_next \ R_prev`、新規作成時は `R_next` 全体）**：
     - 別ブロック／別セルへの追加・複製（`slotKey` の新規出現）、同一位置での添付差し替え（`attachmentId` 変更）、および一般ファイル（`'file'`）から画像／アバター（`'image'` / `'avatar'`）への用途変更（`usageKind` 変更）はすべて新規参照とみなし、以下を厳格検証する：
       - 当該ワークスペースに属し、`upload_status = 'ready'` かつ `deleted_at IS NULL` であること
       - 保存実行者がその添付（および所属先）の閲覧権限を持つこと
       - `usageKind` に適合するサーバー検証済み MIME であること（`'image'`・`'avatar'` は安全ラスタ画像 MIME 必須）
     - いずれかに違反した場合は **`422` で保存を拒否**する（他添付 ID 推測による勝手な新規差し込み、一般添付の画像フィールド流用、失効参照の複製を防止）。
   - **直前保存版から引き継がれた未変更参照（`R_next ∩ R_prev`）**：
     - 同一の `(slotKey, usageKind, attachmentId)` が直前保存版にそのまま存在する場合のみ「未変更」とみなし、参照先添付が削除済みまたは編集者の閲覧権限喪失済みであっても、**本文の他箇所編集・ブロック並べ替え・その失効参照自体の削除を `422` で妨げない**（保存を許可する）。
     - 取得・表示時は PR 17 の同一オリジン認可プロキシが毎リクエスト再認可で `404` を返すため、非閲覧者・削除済み添付の実体は一切配信されない。UI では壊れた参照をプレースホルダー表示しつつ、編集者が削除・差し替えできる。
   - **履歴復元（revert / restore revision）**：
     - 同一ノートの過去リビジョン `rev` を復元する専用操作では、`rev` に正規記録されていたタプル集合 `R_rev` を `R_prev` と同等の許可済み既存集合として扱い、失効済み添付が含まれていても**履歴復元を `422` でブロックしない**（形式検証のみ必須、配信はプロキシ `404` で遮断）。
     - 過去リビジョン復元の専用経路を経ずにクライアントが任意ペイロードを送信する場合は、常に直前保存版 `R_prev` との差分として新規参照を厳格検証する。
   - **受入条件**：(a) 既存の `files` セルにある PDF 添付 ID を同一ノートの `image` ブロックへ設定すると `422` 拒否、(b) 失効済み添付参照を別ブロックへ複製すると `422` 拒否、(c) 失効済み添付参照を未変更のまま残す本文編集・ブロック順序変更・失効参照の削除・同一ノート過去リビジョン復元は成功し、`GET` は `404` となること、(d) **`file.id` なしの `DatabaseFile` 要素を権限あり状態で初回保存（サーバーが安定 `file.id` を採番・保持）→ 添付の権限剥奪／削除 → 本文だけ編集して保存が成功する**こと、を両 DB 契約テストで検証する。

#### 3.2 クライアント側の全入力経路制御（Nobita 独自クリップボード形式を含む）
HTML・Markdown 文字列の変換時だけにフィルタを置くと、`application/x-nobita+json`（`clipboard.ts` L531）や Database 行コピー形式 `DATABASE_ROWS_MIME`（`database-view.ts` L3475）がバイパスして外部 URL や不正参照を描画モデルへ持ち込み、CSP 違反や自動保存 `422` を引き起こす。

- **採用方式（モデル挿入前の共通サニタイズ層）**：
  - クリップボード形式（`application/x-nobita+json`、`DATABASE_ROWS_MIME`、`text/html`、`text/plain`（Markdown 含む））の種別に依らず、**各形式のデコード完了後・編集モデル（`EditorStore` / `DatabaseData`）への挿入・コミット前**に、共通のメディア参照検証フック（例：ホストが `<nobita-editor>` へ注入する `sanitizeMediaUrl(url, kind)` コールバック）を必ず通す。
  - **クリップボード画像ファイル・ファイル選択・ドラッグ&ドロップ**：`ImageUploadHandler` 経由で PR 17 添付アップロード API へ送信し、返却された `/api/v1/attachments/<attId>` をモデルへ挿入する。
  - **外部 `http(s)://` 画像 URL**（HTML / Markdown / `x-nobita+json` / `DATABASE_ROWS_MIME` / URL 手入力 UI すべて）：自動取得せずモデル挿入前に除去（画像ブロックは除去または空プレースホルダー化、Database セルは空化）し、「外部画像は自動取得されません。画像ファイルを貼り付けまたはアップロードしてください」と非侵入トーストで通知する。外部ホストへ 1 リクエストも発生させない。
  - **`data:image/*` ペースト**：許可ラスタ画像 MIME（PNG/JPEG/WebP/GIF/AVIF）かつサイズ上限内の場合のみブラウザ側で `File` へ変換して `ImageUploadHandler` 経由アップロードを任意サポートし、失敗時や SVG・上限超過時は除去する。未アップロードの `data:` URI はモデルに確定保存させない。
  - **URL 直接入力 UI（画像ブロック／Database 画像・ファイルポップオーバー）**：アップロード導線を主経路とし、同一オリジンの `/api/v1/attachments/<attId>` 形式以外の入力は共通検証フックで弾く。
  - **ブラウザ CSP による最終防衛線**：基準 CSP `default-src 'self'`（`img-src 'self'` 継承）により、万一外部 URL や `data:` / `blob:` の `<img src>` が DOM へ乗ってもブラウザ自身がネットワーク取得・描画を遮断する。

---

### 4. 添付ストレージ基盤と同一オリジン認可プロキシ（PR 17 セキュリティ・書込契約）

#### 4.1 署名 URL 直接配布の禁止とエンドポイント・べき等性・競合契約
- S3 互換ストレージの事前署名 URL（Presigned URL）は発行後に権限剥奪・プロジェクト非公開化・添付削除が起きても有効期限まで取消不能となるため、**ブラウザへ一切渡さない**。
- `attachments` テーブルには **`version INTEGER NOT NULL DEFAULT 1`** および **`upload_status TEXT NOT NULL`（`'uploading' | 'ready' | 'deleting'`）** を持たせ、Stage 3 共通制約に従い新規書込経路の認可・べき等性・楽観ロック・監査を以下の通り確定する：

1. **`POST /api/v1/attachments`（アップロード・べき等契約）**
   - 入力：`workspaceId`、`ownerType: "task" | "note"`、`ownerId`、ファイル本体、および任意（Web クライアント標準付与）の `Idempotency-Key` ヘッダー（既存 `normalizeIdempotencyKey` 規約に準拠）。
   - べき等キーのスコープ：`(actorUserId, operation = "attachment.upload", idempotencyKey)`。
   - リクエスト指紋（request fingerprint）：`(workspaceId, ownerType, ownerId, normalizedFilename, verifiedMime, sizeBytes, contentSha256)` の正規化ハッシュを保存する。
   - **再送時の応答契約**：
     - 同一キーかつ指紋一致・既存添付が `upload_status = 'ready'`：新たな添付 ID・ストレージ書込・重複監査イベントを作成せず、**同一の `attachmentId` とメタデータを返す**。ただし返却前に**現在の閲覧権限および未削除状態を再確認**し、権限剥奪済み／削除済みなら `404` を返す（既存 `createTask` の再応答権限再確認契約と同一）。
     - 同一キーかつ指紋一致・既存添付が `upload_status = 'uploading'` または `'deleting'`（先行リクエストが書込中または期限切れ回収中）：二重書込を防ぐため **`409 CONFLICT`（`ATTACHMENT_UPLOAD_IN_PROGRESS` / `ATTACHMENT_UPLOAD_EXPIRED`）** を返す。
     - 同一キーかつ指紋不一致（内容 SHA-256・所属先・ファイル名等のいずれかが異なる）：**`409 CONFLICT`（`error.idempotencyConflict`）** を返す。
2. **`GET /api/v1/attachments/:attachmentId`（同一オリジン認可プロキシ配信）**
   - **毎リクエストで**セッション認証（および将来スコープ付きトークン）と所属先（`task` / `note` → `project` / `workspace`）の最新閲覧権限を再判定する。
   - 未存在・`upload_status !== 'ready'`・他ワークスペース・非公開プロジェクトへの権限剥奪後・添付または所属先の論理削除済み（`deleted_at IS NOT NULL`）の場合は、存在有無を区別せず即座に **`404`** を返す。
3. **`DELETE /api/v1/attachments/:attachmentId`（論理削除・楽観ロック・べき等契約）**
   - 入力：`expectedVersion`（Web 経路は必須、MCP 等の将来経路は任意／指定時は一致検証）および任意の `Idempotency-Key`（スコープ `(actorUserId, "attachment.delete", idempotencyKey)`、指紋は `attachmentId`）。
   - 権限不足・未存在・他ワークスペースは `404`。
   - 未削除かつ `expectedVersion !== current.version` の場合は **`409 VERSION_CONFLICT`（`currentVersion` 同梱）** を返す。
   - 正常削除時は DB トランザクション内で `deleted_at` を設定し `version` をインクリメントし、Outbox 監査イベント（`attachment.deleted`）を原子的に記録する（削除直後から `GET` は即 `404`）。
   - **再送時の応答契約**：
     - 同一 `Idempotency-Key` かつ対象 `attachmentId` 一致で削除完了済みの場合：現在の所属先アクセス権を確認のうえ、重複監査を出さず冪等成功応答（同一の `attachmentId`, `version`, `deletedAt`）を返す（対象不一致は `409 CONFLICT`）。
     - `Idempotency-Key` なしの再送で既に `deleted_at IS NOT NULL` の場合：存在非露出契約に従い **`404`** を返す。

#### 4.2 配信レスポンスヘッダ（必須）
`GET /api/v1/attachments/:attachmentId` の正常レスポンスには、画像・一般添付を問わず以下すべてのヘッダを無条件で付与する：

```http
Content-Type: <検証・正規化済み安全MIME（未知許可バイナリは application/octet-stream）>
Content-Disposition: attachment; filename="<ASCIIサニタイズ済みファイル名>"; filename*=UTF-8''<RFC5987エンコード名>
X-Content-Type-Options: nosniff
Content-Security-Policy: sandbox; default-src 'none'; frame-ancestors 'none'
Cache-Control: private, no-store
Referrer-Policy: no-referrer
Cross-Origin-Resource-Policy: same-origin
```

- **ノート内 `<img src>` 表示と `Content-Disposition: attachment` の両立根拠**：
  - ブラウザの `<img src="/api/v1/attachments/att_...">` はサブリソース読込であり、`Content-Disposition: attachment` が付与されていても画像としてデコード・表示される（Chromium / WebKit / Gecko 標準挙動。PR 17 / PR 18 の Playwright 実ブラウザ E2E で実機検証する）。
  - 一方、利用者が当該 URL を直接ブラウザタブで開いた場合は強制ダウンロードとなり、ドキュメントとして解釈・スクリプト実行されない。仮にダウンロードを抑止・迂回するクライアントであっても、`X-Content-Type-Options: nosniff` と `Content-Security-Policy: sandbox; default-src 'none'; frame-ancestors 'none'` が同一オリジン実行・埋め込みを遮断する。
  - `Cache-Control: private, no-store` により、権限剥奪後に共有プロキシやブラウザキャッシュから旧添付が再表示されるリスクを抑止する。

#### 4.3 MIME 許可リストとマジックバイト検証（能動的コンテンツ完全拒否）
- アップロード時にクライアント申告の `Content-Type` やファイル拡張子を信用せず、**サーバー側で実バイナリのマジックバイトおよび先頭バイト列を検査（Fail-Closed）**する。
- **明示拒否（能動的・スクリプト実行可能 MIME）**：
  - `text/html`, `application/xhtml+xml`, `image/svg+xml`, `text/xml`, `application/xml`, `application/javascript`, `text/javascript`, `application/ecmascript`, `text/css`, `application/x-shockwave-flash` 等、ブラウザ上でスクリプト実行やアクティブ解釈され得る形式は**すべてアップロード時点で拒否（`415 UNSUPPORTED_MEDIA_TYPE`）**する。
  - 拡張子偽装・MIME 偽装（例：`evil.png` / `Content-Type: image/png` と申告しつつ中身が `<svg`, `<!DOCTYPE html>`, `<html>`, `<script`, `<?xml` で始まるもの）をマジックバイト不一致として確実に拒否する。
- **許可リスト（Stage 3 初期基準）**：
  - **インライン画像許可（ノート内 `<img src>`・タスク添付共通）**：
    - `image/png`（`89 50 4E 47 0D 0A 1A 0A`）
    - `image/jpeg`（`FF D8 FF`）
    - `image/gif`（`GIF87a` / `GIF89a`）
    - `image/webp`（`RIFF` + `WEBP`）
    - `image/avif`（ISO BMFF `ftyp` + `avif` / `avis`）
  - **一般ダウンロード添付許可（タスク添付／Database `files`）**：
    - 上記画像に加え、`application/pdf`（`%PDF-`）、`text/plain`（UTF-8 妥当性検証＋HTML/SVG/XML タグスニッフィング拒否）、`text/csv`、`application/json`、`application/zip`（`PK\x03\x04`）、Office Open XML（`.docx`/`.xlsx`/`.pptx`、`application/octet-stream` 配信可）。
  - 配信時の `Content-Type` はサーバー検証で確定した正規 MIME のみを使用する。
- **サイズ上限（環境変数で上書き可能、既定値）**：
  - 単一添付サイズ上限：`10 MiB`（`PROOD_ATTACHMENT_MAX_BYTES`、ハード上限例 `50 MiB`）
  - ノート JSON ドキュメント上限：`2 MiB`（`PROOD_NOTE_MAX_BYTES`、PR 18）

#### 4.4 ストレージ境界・3 状態アップロード排他・成否不明保護・安全な孤児 GC
- **ストレージアダプター分離**：`packages/integrations/storage`（`@prood/integration-storage`）に S3 互換アダプターとローカル開発用ファイルシステムアダプターを実装し、アプリ層にはポートインターフェース（`AttachmentStoragePort`）のみを公開する。
  - S3 認証情報・バケット名・エンドポイントはサーバー起動時のみ読み込み、`scripts/check-boundaries.mjs` で `apps/web` および `packages/features/*/browser` からの `@prood/integration-storage` import を禁止する。
- **トランザクション外 I/O と 3 状態排他ステートマシン（`'uploading' | 'ready' | 'deleting'`）**：
  - オブジェクト書込・読込・物理削除は**必ず DB トランザクション外**で実行する。
  - ストレージ I/O が DB トランザクション外にある前提で、アップロード確定（Step 3）と GC 物理削除の競合によって公開済みファイルが消失することを構造的に不可能とするため、以下の排他遷移契約を必須とする：
    1. **Step 1（事前検証＋DB 予約トランザクション）**：
       - リクエスト受信・サイズ上限検証・マジックバイト検証・`contentSha256` 算出を完了する。
       - 短い DB トランザクション内で、所属先の書込権限および `Idempotency-Key` を検証したうえで、`attachments` に **`upload_status = 'uploading'`**、`storage_key = ws/<workspaceId>/att/<attachmentId>`、`version = 1`、`created_at` を予約挿入（あわせて仮べき等レコードを登録）してコミットする。
       - この状態は公開対象外であり、`GET` からは `404` となる。**DB 予約コミット前にストレージへ書き込む経路は禁止する**。
    2. **Step 2（トランザクション外ストレージ書込）**：
       - DB トランザクション外で `AttachmentStoragePort.put(storageKey, body)` を実行する。
    3. **Step 3（条件付き確定トランザクション — 1 行更新必須）**：
       - 短い DB トランザクション内で、所属先の最新権限・未削除を再検証したうえで、条件付き更新 **`UPDATE attachments SET upload_status = 'ready', ... WHERE id = ? AND upload_status = 'uploading'`** を実行する。
       - **更新行数（affected rows）が厳密に `1` 行である場合のみ**、同トランザクション内で Outbox 監査イベント（`attachment.uploaded`）を記録してコミットし、公開パスを返す。
       - 更新行数が `0` 行（すでに GC または補償処理により `'deleting'` へ遷移済み・回収済み）の場合は、トランザクションをロールバックして公開・監査を行わず、`409 ATTACHMENT_UPLOAD_EXPIRED` を返す。
       - **`upload_status = 'ready'` の 1 行更新コミット完了を確認するまで公開パスを返さない**。
- **失敗時の補償削除と「コミット成否不明」時の保護ルール**：
  - Step 2（ストレージ書込）が明示失敗した場合、または Step 3 が**確定的なロールバックエラー**（権限喪失・所属先削除・アプリ業務エラー・明示的ロールバック）を返した場合は、まず DB トランザクションで **`UPDATE attachments SET upload_status = 'deleting' WHERE id = ? AND upload_status = 'uploading'`**（1 行更新成功）をコミットして回収権を確定してから、トランザクション外でオブジェクトをベストエフォート削除し、削除成功後に `'deleting'` 行と仮べき等レコードを削除する（物理削除失敗時は `'deleting'` 行を残しワーカー GC へ引き継ぐ）。
  - Step 3 で**コミット成否が不明なエラー**（DB 接続断・ソケットタイムアウト・コミット応答喪失など）が発生した場合は、**ストレージオブジェクトを即座に削除してはならない**。
    - 必ず別接続／新規読み取りトランザクションで当該 `attachmentId` の `upload_status` を再照合する。
    - 再照合で `upload_status === 'ready'` と確認できた場合は、実体はコミット済み正常添付として**保護する**（絶対に削除しない）。
    - 再照合自体も失敗したか、依然 `upload_status === 'uploading'` の場合は補償削除を行わず、後述のワーカー GC（猶予時間経過後の原子的 `'deleting'` 遷移）に委ねる。
- **ワーカー孤児 GC の安全条件（`apps/worker` — 回収権確定後の物理削除）**：
  - 物理削除の前に、**必ず DB トランザクションで回収権を原子的に確定・コミット**してから、トランザクション外で `AttachmentStoragePort.delete(storageKey)` を実行する：
    1. **期限切れアップロード予約の回収権確定（DB TX）**：最小猶予時間（`PROOD_ATTACHMENT_UPLOAD_GRACE_SECONDS`、既定 `3600` 秒＝1 時間）を超過した予約行に対し、条件付き更新 **`UPDATE attachments SET upload_status = 'deleting' WHERE id = ? AND upload_status = 'uploading' AND created_at < <now - grace>`** を実行し、**厳密に `1` 行更新できた行のみ**をコミットする。一度 `'deleting'` へコミットされた行は Step 3 の `WHERE upload_status = 'uploading'` が必ず `0` 行となるため、以後 `'ready'` へ遷移することは DB の原子性により不可能となる。
    2. **ゴミ箱保持期限超過の論理削除行の回収権確定（DB TX）**：保持期限を超過した論理削除行に対し、条件付き更新 **`UPDATE attachments SET upload_status = 'deleting' WHERE id = ? AND upload_status = 'ready' AND deleted_at IS NOT NULL AND deleted_at < <now - retention>`** が **1 行更新できた行のみ**をコミットする。
    3. **トランザクション外物理削除と DB 最終掃除**：`'deleting'` 遷移コミット済み（および前回物理削除リトライ待ちの `'deleting'` 行）の `storage_key` のみを対象に `AttachmentStoragePort.delete(storageKey)` を実行する（NotFound は成功扱い）。物理削除成功後にのみ DB トランザクションで `DELETE FROM attachments WHERE id = ? AND upload_status = 'deleting'`（および対応する未完了仮べき等レコード）を削除する。
    4. **DB 未登録ストレージオブジェクトの必須定期スイープ回収**：Step 2 の `put` 完了前に予約が期限切れとなり、GC が `uploading -> deleting`・`NotFound`・DB 行削除を完了した後で遅延 `put` が完了した場合、Step 3 は `0` 行更新で `409` を返す一方、ストレージ側に DB 行のない実体が残存する。この経路の回収を保証するため、`apps/worker` はストレージプレフィックス（`ws/`）配下の **DB 未登録オブジェクト定期スイープ回収を必須定期処理として実行**する。具体的には、オブジェクトの `lastModified` が最小猶予時間（`PROOD_ATTACHMENT_UPLOAD_GRACE_SECONDS`）を超過しており、かつ DB の `attachments` テーブルに当該 `storage_key` の行（`'uploading'`・`'ready'`・`'deleting'` いずれの状態も）が存在しないことを削除直前に確認したオブジェクトを物理削除する（新規アップロードは毎回一意な新 ULID の `storage_key` を発行し、かつ Step 1 の DB 予約コミット前に `put` しないため、正常・進行中アップロードとは衝突しない）。あわせて Step 3 で `0` 行更新（`409`）となった側も、再照合で `ready` 行が存在しないことを確認したうえで即時ベストエフォート削除してよい。
  - **受入条件**：SQLite / PostgreSQL 両 DB およびストレージアダプター試験で、(a) 期限切れ予約に対する **Step 3（`uploading -> ready`）と GC（`uploading -> deleting`）の競合試験**を実施し、どちらか一方のみが `1` 行更新に成功すること（GC 勝利時は Step 3 が公開・監査せず、Step 3 勝利時は GC が物理削除せず `'ready'` 行の実体が必ず残ること）、(b) **Step 2 の `put` 完了前に GC が `deleting` → `NotFound` → DB 行削除を完了し、その後に遅延 `put` が完了して Step 3 が `409` となる順序**でも、最小猶予時間経過後の必須定期スイープ GC によって残存実体が確実に削除され、同時存在する `'ready'` オブジェクトは一切影響を受けないこと、を検証する。
- **監査・バックアップ**：
  - アップロード成功・拒否、ダウンロード成功・拒否、削除成功・拒否を Outbox／Retraced へ記録する（ADR-0003 の `group.id` 3 階層規則に準拠）。
  - `attachments` メタデータテーブルは Stage 2 PR 16 の全テーブル暗号化バックアップ・復元および `prood restore finalize` 検証に自動編入される。添付バイナリ実体（ローカルボリュームまたは S3 互換バケット）の保全・復元整合チェック手順は PR 17 で `docs/deployment-and-recovery.md` へ追記する。

---

### 5. `[[` ページリンク・`page` ブロックの権限解決と検索漏洩防止（PR 18 / PR 22 契約）

実コード監査で確認したとおり、(a) Nobita は `resolvePage(pageId)` が `null` を返すと保存済み生タイトルへフォールバックし、(b) `TableCell`・`DatabaseCell` は `runs` とは別にプレーンテキスト `text` を保持し、(c) `DatabaseRow.page.content` も `InlineRun[]` を持ち、(d) 共通の検索テキストへ参照先タイトルを含めると検索ヒット有無・件数から非公開タイトルを推測できる。これらをすべて塞ぐため、以下を必須契約とする。

#### 5.1 サーバー読取時の完全走査とサニタイズ（現行版・履歴・エクスポート共通）
- ノートの**現行版取得 API、改定履歴一覧・個別改定取得 API、およびエクスポート系 API のすべて**は、レスポンスを返す前に `@nobita/core` のモデル走査で Doc JSON 内の以下**全箇所**を漏れなく走査する：
  1. `block.text`（再帰的な `block.children` を含む）内の `marks.page`
  2. `block.type === 'page'` の `props.pageId` / `props.pageTitle` / `props.pageIcon`
  3. `block.props.table.rows[].cells[colId]` の `runs` 内の `marks.page` **およびプレーンテキスト `cell.text`**
  4. `block.props.database.rows[].cells[colId]` の `runs` 内の `marks.page` **およびプレーンテキスト `cell.text`**
  5. `block.props.database.rows[].page.content`（行詳細本文 `InlineRun[]`）内の `marks.page`
  6. `block.props.database` の他ページリレーション参照（`column.relation?.pageId` が非閲覧対象の場合、`relations[].label` も含めて非閲覧マスク）
- 現在の閲覧者に対して参照先 ID を一括権限判定し、以下のように書き換える：
  - **閲覧可能な対象**：最新の正式タイトル・アイコンへ書き換えて返す（保存時の古い `pageTitle` を信用しない）。
  - **非閲覧・非公開・論理削除済み・未存在の対象**：
    - `marks.page.title`・`run.text`・`block.props.pageTitle`・非閲覧 `relations[].label` を**固定の非漏洩プレースホルダー（例：`"Restricted"`）**へ、`icon` を空へ上書きする。
    - **`TableCell` および `DatabaseCell` に `runs` が存在する場合は、サニタイズ済みの `runs` から `cell.text = plainText(sanitizedRuns)` を必ず再生成する**（`cell.text` に元タイトルを残さない）。
    - 「権限なし」と「未存在」の応答差を出さない。
- **受入条件**：非閲覧者が現行版 API および改定履歴 API を取得した際の**生 JSON レスポンス文字列全体**に、非公開ページ／非公開課題の元タイトルが 1 箇所も含まれないことを SQLite / PostgreSQL 両 DB 契約テストで検証する。

#### 5.2 検索テキスト抽出からのページ参照表示名・他ページリレーションラベルの一律除外（オラクル漏洩防止）
- ノート保存時に生成する共通の検索抽出テキスト（`search_text`、および PR 22 で追加する SQLite FTS5 / PostgreSQL `tsvector`・`pg_trgm` 索引）はノート単位の共有索引であるため、保存者の閲覧権限に一切依存させてはならない。以下は**保存者の権限の有無にかかわらず共通索引から一律に除外する**：
  - `block.type === 'page'` の `props.pageTitle`・`props.pageId`
  - `block.text`、`table` セルの `runs`、`database` セルの `runs`、`row.page.content` のいずれにおいても、`marks?.page` を持つ `InlineRun` の `text` および `marks.page.title`（セル抽出時は `cell.text` をそのまま使わず、必ず `runs` があるセルは `marks?.page` ランを除外して連結する）
  - **他ページを参照するリレーション列（`column.relation?.pageId` を持つ列）の `relations[].label`**（保存者に参照先ページの閲覧権限がある場合であっても一律除外する）
- 将来「リンク先タイトルや他ページリレーションラベルでもノートを検索したい」要件を追加する場合は、共通 `search_text` に混ぜるのではなく、リンク関連テーブル（`note_page_links`）経由で**検索実行者自身が閲覧可能な対象だけに絞って照合**する方式に限定する。
- **受入条件**：非公開ページ／非公開課題への閲覧権限を持つ編集者 A が共有ノートへページリンクまたは他ページリレーションを保存した状態で、閲覧権限を持たない利用者 B（および後から閲覧権限を剥奪された利用者 A 自身）がその非公開タイトル語・リレーションラベル語で検索した際、**スニペットに現れないだけでなく、検索結果に当該共有ノートが 0 件（ヒットせず）、総件数にも加算されない**ことを PR 18 および PR 22 の両 DB 契約テストで検証する。

#### 5.3 クライアント側リアルタイム同期
- 編集 UI では `setPageProvider`（閲覧可能なノート／課題のみサジェスト）、`resolvePage`（サーバーから渡された認可済みマップを参照し、未収載 ID は同一プレースホルダーを返す）、`refreshPageLinks()`（SSE 更新・権限変更・タイトル改名時の再同期）を接続する。

---

### 6. 共通シェル予算・多ブラウザ検証ゲート

- **共通シェル予算**：`apps/web` の eager シェルに `@nobita/*` および `@prood/integration-storage` が混入していないことを `pnpm check:boundaries` と `pnpm measure:shell` で毎 PR 検証する（Stage 2 ハード上限 `16,384 B` gzip を絶対超過させず、Stage 3 目標 `<= 12,288 B` gzip に向けて PR `21` で整理する）。
- **CSP 違反ゼロ＆画像描画の実ブラウザ自動検証**：Playwright E2E で `securitypolicyviolation` イベントリスナーを全テストページに張り、`<nobita-editor>` 初期化・編集・`Content-Disposition: attachment` 付き同一オリジン画像の描画（`naturalWidth > 0`）・添付ダウンロードの全操作で **CSP 違反 0 件** を必須とする。
- **日本語 IME 多ブラウザ検証（PR `18`）**：Chromium に加え WebKit および Firefox（Gecko）で、IME 変換中（`compositionstart`〜`compositionend`）の Enter 確定・Escape キャンセル・スラッシュコマンド／ショートカット誤爆ゼロを検証する。

---

## Consequences

### Positive
- Prood の HTML 基準 CSP（`default-src 'self'; frame-ancestors 'none'`）を Stage 3 でも無例外で維持でき、静的配信・ETag 設計を保ったまま `<nobita-editor>` を統合できる。
- Nobita のコミットピン留め Vendoring により、CI・Docker・オフライン環境でのビルド再現性を確保しつつ、サーバー側とブラウザ側で同一の `@nobita/core` 文書モデルを共有できる。
- 3 状態排他遷移（`'uploading'` → `'ready'` / `'deleting'` の条件付き 1 行更新）・コミット成否不明時の再照合・回収権確定後の物理削除 GC・べき等キー／`expectedVersion` 契約により、並行アップロード・ネットワーク断・再送・GC 競合のいずれでも正常ファイル消失や二重作成を防げる。
- 形式検証（常時）と `(slotKey, usageKind, attachmentId)` タプル単位の権限／存在／MIME 差分検証を分離することで、一般添付の画像流用・失効参照の複製・他添付の勝手な新規差し込みを防ぎつつ、参照先失効後も本文編集・ブロック並べ替え・失効参照削除・同一ノート履歴復元が阻害されない。
- 全クリップボード形式（`x-nobita+json`・`DATABASE_ROWS_MIME`・HTML・Markdown）のデコード後共通検証、およびサーバー読取時の `cell.text` 再生成・`row.page.content` 走査・共通検索テキストからのページ参照名および他ページリレーションラベルの一律除外により、XSS・トラッキング・タイトル漏洩の抜け道を包括的に塞げる。

### Trade-offs & Mitigations
- **上流 Nobita との同期コスト**：Vendoring したパッケージは上流更新を手動同期する必要がある。`UPSTREAM.json` で基準 SHA と差分を明記し、CSP パッチおよびメディア参照検証フックを上流 `TommyKammy/Nobita` に還元することで差分を最小に保つ。
- **外部 URL 画像の直貼り非対応**：Web ページからコピーした外部 `<img>` が自動表示されなくなるが、トラッキング遮断・CSP 維持・SSRF 回避を優先し、クリップボード画像ファイル貼り付け・D&D・アップロードボタンによる代替導線と明快な UI 通知を提供する。
- **リンク先タイトル文字列での横断検索非対応（初期）**：共通 `search_text` からページ参照表示名を除外するため、リンク先タイトル語だけで参照元ノートはヒットしないが、非閲覧タイトルの検索オラクル漏洩を構造的に防止できる（必要時は認可付きリンク表 JOIN で段階拡張可能）。
- **添付ダウンロードのプロキシ帯域**：全添付取得が Prood サーバーを経由するため帯域負荷が増えるが、Node.js ストリーミング（Web ReadableStream）でメモリ消費を抑え、将来大規模配信が必要になった場合は独立 ADR で再検討する。

---

## PR 17 / PR 18 実装対応表（Stage 3 着手チェックリスト）

| 決定項目 | PR `17`（添付ストレージ＋プロキシ） | PR `18`（Nobita Knowledge） |
|---|---|---|
| Constructable Stylesheets / CSP 無例外 | 添付応答に sandbox CSP + `nosniff` + `attachment` + `private, no-store` 付与、実ブラウザで `<img src>` 描画検証 | `editor.ts` を `CSSStyleSheet`/`adoptedStyleSheets` 化、`table-of-contents.ts` の `cssText` 解消、Playwright `securitypolicyviolation` = 0 検証 |
| Nobita Vendoring と境界強制 | `@prood/integration-storage` のブラウザ混入禁止を `check-boundaries.mjs` へ追加 | `packages/vendor/nobita-{core,element}` + `UPSTREAM.json` 配置、eager シェルへの `@nobita/*` 混入禁止を `check-boundaries.mjs` へ追加 |
| アップロード 3 状態排他・べき等性・競合・安全 GC | `upload_status` (`uploading`/`ready`/`deleting`) + `version`、Step 3 は `uploading -> ready` 1 行更新成功時のみ公開・監査、GC は `uploading -> deleting` コミット後に物理削除（両 DB 競合試験）＋猶予超過の DB 未登録オブジェクト必須定期スイープ回収（遅延 `put` 回収試験）、`POST` べき等キー＆指紋一致時同一 ID 返却（権限再確認）／不一致 `409`、`DELETE` `expectedVersion` (`409 VERSION_CONFLICT`)＆べき等再送、成否不明時再照合保護 | `ImageUploadHandler` が `Idempotency-Key` を付与して PR 17 API へアップロード |
| 外部画像遮断・位置/用途差分検証・全ペースト形式検証 | マジックバイト検証・能動的 MIME `415` 拒否、`POST/GET/DELETE /api/v1/attachments` 実装 | 形式検証は常時 `422`、権限/存在/MIME は `(slotKey, usageKind, attachmentId)` の新規・変更・複製・用途変更参照のみ厳格検証（`file.id` 欠落は初回保存時にサーバー採番・正本保持。PDF→画像流用・失効複製は `422`、未変更の失効参照を含む本文編集・並べ替え・除去・同一ノート履歴復元は許容）。`x-nobita+json`・`DATABASE_ROWS_MIME`・HTML・Markdown デコード後に共通メディア検証フックを通す |
| ページリンク権限解決・検索オラクル防止 | 毎リクエスト再認可、削除/剥奪/他WS で即 `404`、Retraced 監査 | 現行版・改定履歴 API で `block.text` / `page` / `TableCell` (`runs`+`text`再生成) / `DatabaseCell` (`runs`+`text`再生成) / `row.page.content` / `relation` を完全サニタイズ（生 JSON に元タイトル 0 件）。共通 `search_text` からページ参照表示名および他ページ `relations[].label` を保存者権限によらず一律除外し、閲覧者保存→非閲覧者検索でヒット 0 件・件数非加算を検証 |
| 多ブラウザ・両 DB・復元整合 | SQLite / PG 16 / PG 18 契約試験、バックアップ/復元編入、`docs/deployment-and-recovery.md` 更新 | SQLite / PG 16 / PG 18 契約試験、`409` 競合＆履歴復元、Chromium + WebKit + Firefox IME 検証 |
