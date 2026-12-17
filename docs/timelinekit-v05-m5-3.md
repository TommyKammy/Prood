# TimelineKit 0.5.0-rc.1 の導入・切戻し検証

2026年12月17日。Prood `b9c44ee` で使っていた M4 の core と element を RC に更新した。[固定情報](../packages/vendor/timelinekit-UPSTREAM.json) の commit は [TimelineKit #24 マージ後のソース](https://github.com/TommyKammy/TimelineKit/commit/628627a94483f5389f9229777d4005c1326398ab) を指す。RC の版指定はソースに追加して梱包した。公開タグは未作成。

| ファイル | バイト数 | SHA-256 |
|---|---:|---|
| timelinekit-core-0.5.0-rc.1.tgz | 143,315 | `85451ba9fdbeb33d725e8ef09dc1b3ed64d1b9efa49d338008f8bdf23670aa13` |
| timelinekit-element-0.5.0-rc.1.tgz | 100,554 | `1281dfdc0d11dbbd0e74a0def079da0413ece20a819ea0aff15d172a298ee8da` |

ルートの overrides、application、contracts、task-timeline と lockfile を揃えた。独自パッチ、新規ランタイム依存、追加マイグレーションはない。移動支援としおりは既定オフ。M4 と旧正式版の配布物を保持した。

## 切戻しの判断

- しおりだけを止める場合は `PROOD_TIMELINE_BOOKMARK` を無効化する。移動支援は `PROOD_TIMELINE_NAVIGATION` で独立して制御できる。
- v0.4.0 に切り戻す場合は Web と API をともに Prood `e7718b74e372eee256c2c31838ee380d29a54390` に戻す。**DB は v59 のまま維持**し、しおりのテーブルを取り除かない。旧版ではしおりが使えない。再適用で Web・API を RC に揃え、元の機能設定に戻す。
- [切戻しスクリプト](../scripts/verify-timelinekit-rollback.mjs) は使い捨ての DB または専用スキーマを作る。既存のサービスや本番 DB は対象外。バックアップからの復元、v58 へのダウングレードはこの試験の範囲外。

## 再現手順

Homebrew Node.js 26.13.0、pnpm 10.34.9、Chrome 159.0.8154.59 を使用。旧版には作業ディレクトリ外の空の一時ディレクトリを使用する。オフライン導入には依存キャッシュが必要。

```sh
set -e
pnpm install --offline --frozen-lockfile
pnpm build
pnpm typecheck
pnpm check:boundaries
pnpm test:unit
PREVIOUS="$(mktemp -d)"
git archive e7718b74e372eee256c2c31838ee380d29a54390 | tar -x -C "$PREVIOUS"
(cd "$PREVIOUS" && pnpm install --offline --frozen-lockfile && pnpm build)
cp tests/e2e/timelinekit-navigation.spec.ts "$PREVIOUS/tests/e2e/"
CURRENT="$PWD"
```

以下は SQLite の例。PostgreSQL 16・18 ではそれぞれ検証専用 DB の `DATABASE_URL` を設定し、`PROOD_TEST_DB=postgres` にして同じ操作を繰り返す。旧版へコピーするのは混在試験のみ。

```sh
export PROOD_TEST_DB=sqlite PROOD_TIMELINE_CHROME=1
pnpm exec vitest run --project db-contracts --maxWorkers=4
pnpm exec vitest run --project db-sla
PROOD_TIMELINE_M4_WEB="$PREVIOUS/apps/web/dist" pnpm exec playwright test \
  timelinekit-navigation phase8.spec stage35-task-timeline stage5c-47-deferred-ui --reporter=list
(cd "$PREVIOUS" && PROOD_TIMELINE_M4_WEB="$CURRENT/apps/web/dist" \
  pnpm exec playwright test timelinekit-navigation -g 'mixed v0.4 and v0.5' --reporter=list)
node scripts/verify-timelinekit-rollback.mjs "$PREVIOUS" "$PROOD_TEST_DB"
export PROOD_TIMELINE_BENCH=1 PROOD_TIMELINE_HISTORY=1 PROOD_TIMELINE_NAVIGATION=1 PROOD_TIMELINE_BOOKMARK=1
pnpm exec playwright test tk-m4-comparison -g distribution --timeout 360000 --reporter=list
for round in 1 2 3; do
  pnpm exec playwright test tk-m4-comparison -g indexed --timeout 360000 --reporter=list
done
```

## 実配信の比較

[前回](timelinekit-v05-m5-1.md)と同じ4回の新規コンテキストで JS・CSS を測定。M4 は SQLite、RC は3環境で各4回。毎回54ファイルの SHA-256 がビルドと一致した。専用 JS と API の先読みなし。単位は gzip B。

| 操作 | M4 固定版 | RC | 増減 |
|---|---:|---:|---:|
| 匿名画面 | 140,522 | 140,520 | −2 |
| 一覧 | 198,488 | 198,486 | −2 |
| 検索 | 203,906 | 203,904 | −2 |
| コメント表示 | 277,866 | 277,922 | +56 |
| 集計後 | 280,564 | 280,619 | +55 |
| 保存・再開・解除後 | 283,142 | 283,276 | +134 |
| 検索なしの初回再開追加分 | 3,818 | 3,895 | +77 |

検索経由の追加量は集計2,697 B、しおり2,657 B。検索なし初回再開では移動支援を含めて2リクエスト、上限4,096 Bまで **201 B**。最後の行は別経路での差分。正式版の実ファイルで再測定する。

## 回帰試験と切替結果

ビルド、型検査、境界検査、単体667件成功。DB 契約は全65ファイル。公式 Node.js 26 で再梱包した配布物と初回の Homebrew 版で、展開した tar、導入したパッケージ、Web とサーバーのビルド結果が一致した。公式版で各 DB の重点契約13件、E2E、両方向の混在、切戻し、配信を再確認した。

| DB | 契約成功 / スキップ | 書込 p95（50接続） | 関連 E2E | 旧 API ＋ RC Web | 切替 |
|---|---:|---:|---:|---:|---:|
| SQLite | 458 / 4 | 1.54 ms | 32 | 1 | 4段階成功 |
| PostgreSQL 16.13 | 461 / 0 | 20.22 ms | 32 | 1 | 4段階成功 |
| PostgreSQL 18.7 | 461 / 0 | 29.48 ms | 32 | 1 | 4段階成功 |

SQLite の4件は PostgreSQL 専用。各 DB の関連 E2E は旧 Web ＋ RC API の1件を含み、v0.3 と v0.4 の混在専用1件はスキップ。両方向で集計・復帰・投稿が動作し、しおり API と任意モジュールの読込は0件。PostgreSQL 18 で初回の配信計測前に Node.js 内部エラーが1回発生し、同条件での再実行と再梱包後の試験に成功した。

各 DB で同じタスクに投稿を追加して再読込した。投稿は1→2→3→4件、実スキーマは v58→59→59→59。閲覧者の投稿は全段階で403。初回 RC でしおりを保存し、旧版では専用通信なし、再適用後に保存先と版が一致した。閲覧者のしおりは空。キーボードで保存先に移動し、下書きとフォーカスを保って切戻し中の投稿に復帰できた。

1千件・10万件の最新・中央・最古で5回予熱後30回を3巡した。10万件の再開全体の p95 の中央値は SQLite 12.3 / 11.8 / 10.1 ms、PostgreSQL 16 で 42.7 / 36.6 / 35.3 ms、18 で 39.0 / 45.0 / 41.7 ms。再開は読取と原文確認の2回、表示済み行の通常移動は通信0回。全条件で各取得500 ms、しおり書込50 ms の上限内。
