# Prood への TimelineKit v0.4.0 導入記録

2026-12-16 に正式配布物を同期し、12-17 に検証した。Prood の基準は `ac81545ea096d498dbd676a327e89261f5c863f2`（M5-1）。同じコミットに未コミットの M5-3 を重ねた状態を RC 比較元とした。切戻しには v0.4 導入前の `dfd8c411faa401e80fb76c9745d46be669deccd2` を使う。

## 正式配布物

[GitHub Release](https://github.com/TommyKammy/TimelineKit/releases/tag/v0.4.0) の注釈付きタグを解決したコミットは `b40663d496d6fcebb7d50d57b099b94a96579fe5`。[移行手順](https://github.com/TommyKammy/TimelineKit/blob/v0.4.0/docs/release-notes-v0.4.0.md) と[配布ガイド](https://github.com/TommyKammy/TimelineKit/blob/v0.4.0/docs/distribution-guide.md) に従い、MIT の配布物を変更せずに使用した。[UPSTREAM](../packages/vendor/timelinekit-UPSTREAM.json) と [SHA256SUMS](https://github.com/TommyKammy/TimelineKit/releases/download/v0.4.0/SHA256SUMS) を照合した。

| ファイル | B | SHA-256 |
|---|---:|---|
| timelinekit-core-0.4.0.tgz | 141,711 | `824a01a91ef77448b0b95c1a570605b707361c1945864a8b180288546cfd80ed` |
| timelinekit-element-0.4.0.tgz | 91,695 | `cfcaee3457d29aeb645f28728fbcb45a1669f42ce012805df53436b50d153a10` |

RC の core（113ファイル）と element（70ファイル）を個別に展開比較した。ファイル名・モード・内容を照合し、各 package.json の version と element の core 依存を正規化すると差分はゼロ。ルート、application、contracts、task-timeline、element から解決した core の実パスも一致した。pnpm overrides は正式版に固定。旧正式版の2ファイルを残し、M5-1 と RC の配布物は除外した。Nobita アダプター、新しいランタイム依存、DB 移行は追加していない。

[導入・停止手順](timelinekit-v04-m4.md) は従来どおり。既定は両機能オフ。後続移動は `PROOD_TIMELINE_NEWER=1`、集計にはさらに `PROOD_TIMELINE_SUMMARY=1` が必要。設定変更後はサーバーを再起動して画面を開き直す。

## レビューと回帰試験

- 集計から最初の活動に移動した直後、Prood が辞書を切り替えると SDK が行を再構築し、移動先のフォーカスが失われた。幅390 px の Chrome で修正前の失敗を確認した。表示変更前にフォーカスのあった行だけを ID で引き直し、再構築後にスクロールさせずにフォーカスを戻す。同じモードへの復帰では辞書の再設定を省いた。
- キーボードで活動へ移動し、復帰時のコメント・絞り込み、メンションを含む下書きと選択範囲、集計の操作ボタンへのフォーカス、Escape 後の起点を確認した。検索で65件前のコメントを開いた後の復帰、IME 変換中のフォーム送信抑止、閲覧者の編集拒否、異なる accessVersion の集計を受け取ったときの一覧・入力欄の破棄を追加した。IME はブラウザの composition イベントを使った自動試験。
- 認可はサーバーの一覧・後続・集計で都度確認する。タスクへのアクセスだけでは読めない `note.*` は履歴・集計・先頭 ID から除外する。期間は UTC の開始を含み終了を含まない。DB 契約で同時刻の混在順序、削除、別閲覧者、失権を確認した。既存の遅延応答、通信断と再試行、キャンセル、タブ切替、ダークモードのコントラスト、CSP と Trusted Types の試験も対象とした。
- 切戻しスクリプトに旧・新版の固定、pnpm の override と実際の core 解決先の一致、遅延チャンクの存在確認、各起動時の実スキーマ検査、再適用後の集計から最初の投稿への移動・後続取得・復帰を追加した。匿名シェルの要求を消去する前にも集計専用 JS と API の先読みがないことを検査する。

## 実測環境

Node.js 22.23.5、pnpm 10.34.9、Google Chrome 159.0.8154.59。SQLite はテストごとの一時ファイル、PostgreSQL はローカルループバックだけに公開した使い捨てコンテナとテスト専用スキーマを使用した。既存のサーバー、開発DB、本番環境には接続していない。

## Chrome の配布量

SQLite。各段階の重複を除いた JS ファイルを個別に gzip 圧縮した合計（B）。匿名シェルは別ページで計測し、一覧以降は同一ページでの累積。RC と正式版を各4回、オフラインのクリーン再ビルドでも正式版を4回測定し、各版内のサイズとハッシュが全回一致した。各回で Chrome の受信本文とビルド済み JS・CSS 計49ファイルの SHA-256 を照合した。

| 段階 | RC | 正式版 | 差 | JS・CSS 要求数 |
|---|---:|---:|---:|---:|
| 初期シェル | 97,945 | 97,945 | 0 | 31 |
| 一覧 | 150,266 | 150,266 | 0 | 39 |
| 検索 | 155,676 | 155,676 | 0 | 41 |
| コメント | 227,250 | 227,352 | +102 | 45 |
| 集計展開後 | 229,970 | 230,071 | +101 | 46 |
| 集計初回の追加分 | 2,720 | 2,719 | −1 | 1 |

正式配布物のみの差し替えではコメント時 227,248 B、展開後 229,967 B。フォーカス修正を含めると JS の生サイズが290 B増えた。初回展開までは集計専用 JS と集計要求がともにゼロで、展開時に各1件。追加 JS は上限4,096 B以内。

## 機能試験と切戻し

クリーンな frozen lockfile インストール、ビルド、型検査、境界検査、単体67ファイル661件が成功。各DBで DB 契約全件を実行し、閲覧者の編集拒否を追加後に Stage 3.5 契約を個別再実行した。再実行は下表に重複計上しない。

| 環境 | DB 契約成功 | スキップ | Chrome 重点 | Chrome 関連4ファイル合計 | 新 Web＋旧サーバー |
|---|---:|---:|---:|---:|---:|
| SQLite | 455 | 4 | 14 | 25 | 1 |
| PostgreSQL 16.16 | 458 | 0 | 14 | 25 | 1 |
| PostgreSQL 18.7 | 458 | 0 | 14 | 25 | 1 |

最終結果は失敗0件。SQLite のスキップは PostgreSQL 専用。重点は timelinekit-navigation 13件と stage35-task-timeline 1件で、旧 Web＋新サーバーを含む。関連4ファイルにはさらに phase8 8件と stage5c-47-deferred-ui 3件を含む。混在両方向で閲覧、直接移動、投稿、未対応の newer・summary 要求0件を確認。SQLite 上で Chromium、Firefox、WebKit でも狭幅キーボード操作、遅延応答の破棄、閲覧者変更の各3件が成功した。

| 各DBでの切替 | 機能設定 | 再読込後の件数 | スキーマ | 閲覧者の投稿 |
|---|---|---:|---|---|
| 0.3.0 | 旧版 | 1 | v57 | 403 |
| 0.4.0 | 既定 | 2 | v57 | 403 |
| 0.3.0 | 旧版に切戻し | 3 | v57 | 403 |
| 0.4.0 | 後続・集計を有効化 | 4 | v57 | 403 |

[検証スクリプト](../scripts/verify-timelinekit-rollback.mjs) を3環境で実行し、全12段階成功。各環境内で同一DB・同一タスク・同じ2ユーザーを維持した。各回で投稿と再読込、投稿者と閲覧者の本文・件数・重複なし、閲覧者の編集操作なし、実配信された TimelineKit 関連チャンクの SHA-256 を照合。再適用では4件目を投稿する前に既存3件の集計、先頭投稿への移動、後続取得、元のコメント表示への復帰も確認した。

運用上は先に追加機能をオフにして再起動する。バイナリの切戻しが必要なら、上記 dfd8c41 の Web とサーバーを一緒に戻し、タブを再読込する。v57 の DB は保持する。v57 より前への移行や本番環境での切替は検証対象外。

## 性能

### 過去の基準との比較

単位は p95（ms）。各欄は **M5-3 の記録 → 今回の RC 再測定 → 正式版**。履歴は10万件。計測時期とマシン負荷が異なり、PostgreSQL 16 は 16.13 から 16.16 に変わったため、更新の影響は後ろ2値を中心に判断した。

| DB | 50接続中の書き込み | 中央から後続 | 24時間集計 |
|---|---:|---:|---:|
| SQLite | 1.72 → 3.30 → 3.01 | 13.2 → 14.6 → 14.4 | 18.0 → 18.1 → 17.9 |
| PostgreSQL 16 | 16.10 → 14.66 → 16.16 | 25.9 → 32.6 → 31.7 | 33.6 → 49.1 → 48.9 |
| PostgreSQL 18 | 20.70 → 17.41 → 14.12 | 38.5 → 26.0 → 28.6 | 38.7 → 24.9 → 24.7 |

書き込みは SSE 50接続を維持し、予熱10回、本測定50回でトランザクションの p95 を取得した。両版各DBで3巡ずつ全18回成功。正式版は SQLite 3.01、3.00、3.25 ms、PostgreSQL 16 は16.16、14.92、20.07 ms、18 は14.12、13.70、15.21 ms。全回で50 ms以内。PostgreSQL 16 の中央値は RC 再測定比 +1.50 ms。タスク更新の実装と DB 定義に差分はなく、過去基準との差は +0.06 ms。

### 実 Chrome での履歴移動と集計

以下は本検証での RC 再測定 → 正式版。単位は ms、p95 の3巡の中央値。新旧の統合状態を交互に測定した。履歴試験の一部は別の隔離試験と同時に走っており、ハードウェアや DB 製品間の比較には用いない。

| DB | 履歴 | 中央へ直接 | 最古へ直接 | 中央から後続 | 最古から後続 | 24時間集計 | 7日間集計 | 原文再認可 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| SQLite | 1,000 | 14.8 → 16.3 | 5.6 → 5.9 | 14.2 → 14.6 | 13.2 → 13.8 | 4.6 → 4.5 | 4.9 → 4.6 | 4.4 → 4.4 |
| SQLite | 100,000 | 15.1 → 15.6 | 5.9 → 5.8 | 14.6 → 14.4 | 14.5 → 13.0 | 18.1 → 17.9 | 18.6 → 18.6 | 4.1 → 4.4 |
| PostgreSQL 16 | 1,000 | 25.7 → 23.4 | 14.7 → 15.2 | 27.8 → 21.6 | 21.7 → 19.9 | 12.9 → 10.1 | 12.3 → 8.5 | 14.1 → 11.1 |
| PostgreSQL 16 | 100,000 | 25.4 → 23.3 | 13.1 → 12.8 | 32.6 → 31.7 | 20.0 → 19.9 | 49.1 → 48.9 | 48.9 → 47.2 | 11.5 → 11.3 |
| PostgreSQL 18 | 1,000 | 23.8 → 24.9 | 12.7 → 13.1 | 23.1 → 23.2 | 20.5 → 20.6 | 8.9 → 10.8 | 9.8 → 9.3 | 10.6 → 10.6 |
| PostgreSQL 18 | 100,000 | 21.9 → 22.6 | 11.7 → 11.9 | 26.0 → 28.6 | 19.4 → 20.4 | 24.9 → 24.7 | 25.3 → 23.3 | 11.1 → 10.9 |

表示済みの最新行は0要求で p95 が0.2〜0.3 ms。表の各操作はすべて1要求。正式版3巡の個別 p95 の最大は61.6 msで、目標の500 msを下回った。直接移動・後続移動・集計の通信回数の増加はない。PostgreSQL 16 の24時間集計は過去の RC 記録より遅かったが、今回の RC と正式版はほぼ同じ。PostgreSQL 18 の10万件の中央からの後続移動は RC 再測定比 +2.6 ms。各巡は RC が25.6、26.2、26.0、正式版が30.4、28.6、25.4 ms。サーバー側 SQL と配布物内の実装は RC と同一で、各巡で増加が続く傾向は見られなかった。

追加確認として他の試験を終えてから PostgreSQL 18 を正式版 → RC の順に1巡測定した。10万件の中央からの後続移動は27.8 → 25.4 ms。フォーカス修正前の正式配布物だけを差し替えたビルドでも28.0 msだった。RC と差し替えのみのビルドは TimelineKit 統合チャンクの参照先ファイル名のハッシュを正規化するとバイト列が一致し、後続移動はどちらも1要求。少差は残るが、今回のホスト修正が原因とは判断できない。追加巡は上の中央値に含めていない。

## 最終レビュー

試験後に差分と実際の依存解決、認可処理、移動中断、配信物、切戻しログを再点検した。インストールした core・element 全ファイルは配布物と一致し、マニフェストとロックファイルには先行版の参照がない。旧 v0.3.0 は切戻し用に保管。表示切替時のフォーカス消失と検証漏れを修正した後、未解決のマージ阻害事項はなかった。次の PR では GitHub Actions と自動レビューの結果を別途確認する。

## 再現手順

### 版と配布物の準備

作業コピーのルートで実行する。以下は bash の例。既存の DB 接続設定は解除する。Chrome と Playwright の各ブラウザをインストールしておく。

```bash
set -euo pipefail
unset DATABASE_URL PROOD_TIMELINE_NEWER PROOD_TIMELINE_SUMMARY
ROOT=$PWD
TMP=$(mktemp -d)
PREVIOUS=$TMP/old
mkdir "$PREVIOUS" "$TMP/download"
git archive dfd8c411faa401e80fb76c9745d46be669deccd2 | tar -x -C "$PREVIOUS"
gh release download v0.4.0 -R TommyKammy/TimelineKit -D "$TMP/download" \
  -p SHA256SUMS -p timelinekit-core-0.4.0.tgz -p timelinekit-element-0.4.0.tgz
(cd "$TMP/download" && grep -E 'timelinekit-(core|element)-' SHA256SUMS | shasum -a 256 -c -)
for name in core element; do
  file=timelinekit-$name-0.4.0.tgz
  cmp "$TMP/download/$file" "packages/vendor/$file"
done
(cd "$PREVIOUS" && pnpm install --frozen-lockfile && pnpm build)
pnpm install --frozen-lockfile
pnpm build
pnpm typecheck
pnpm check:boundaries
pnpm test:unit
```

RC 再測定には M5-3 の未コミット変更と RC の配布物を保持した別の作業コピーが必要。main の ac81545 だけでは M5-1 となる。[M5-3](https://github.com/TommyKammy/TimelineKit/blob/v0.4.0/docs/measurements/v0.4-m5-3.md) の RC tarball の SHA-256 は core が `b6398f0dbff94f3ad0276260686adcd3d3d849c87c31dd5743d3ff732ca0409b`、element が `470bbb0994eb8b2632cf017f7ed4fc53d5db0ff1a859bc7ba9dfcb7a1de8d19d`。展開比較は各 tgz を別ディレクトリに展開し、比較用のコピーで package.json の version と element の dependencies["@timelinekit/core"] だけを揃えて diff -r を取る。配布物は書き換えない。

### 各DBでの機能試験と性能測定

先に SQLite を実行し、次に PostgreSQL 16 と18それぞれの空のテスト専用 DB に対して同じコマンドを実行する。以下の関数は一時コンテナをループバックの空きポートに割り当てる。データボリュームは共有しない。

```bash
cat > "$TMP/chrome.config.ts" <<CONFIG
import config from "$ROOT/playwright.config.ts";
export default { ...config, testDir: "$ROOT/tests/e2e", use: { ...config.use, channel: "chrome" } };
CONFIG

verify_timelinekit() {
  pnpm exec vitest run --project db-contracts --maxWorkers=2 --minWorkers=1
  pnpm exec vitest run --project db-sla
  PROOD_TIMELINE_OTHER_WEB="$PREVIOUS/apps/web/dist" PROOD_TIMELINE_CHROME=1 \
    pnpm exec playwright test --config="$TMP/chrome.config.ts" --reporter=list \
    timelinekit-navigation stage35-task-timeline phase8.spec stage5c-47-deferred-ui
  node scripts/verify-timelinekit-rollback.mjs "$PREVIOUS" "$PROOD_TEST_DB"
  (cd "$PREVIOUS" && PROOD_TIMELINE_OTHER_WEB="$ROOT/apps/web/dist" \
    PROOD_TIMELINE_CHROME=1 pnpm exec playwright test mixed.spec --reporter=list)
  PROOD_TIMELINE_BENCH=1 PROOD_TIMELINE_HISTORY=1 \
    pnpm exec playwright test tk-m4-comparison -g 'indexed timeline' --reporter=list
}

# 旧サーバーの一時コピーだけで配信先を切替可能にし、混在試験を移植する。
python3 - "$PREVIOUS" <<'PY'
from pathlib import Path
import sys
dest = Path(sys.argv[1]) / "tests/e2e"
helper = dest / "helpers.ts"
text = helper.read_text().replace("export interface StartE2EServerOptions {",
    "export interface StartE2EServerOptions {\n  webDistDir?: string;")
helper.write_text(text.replace("mountWebShellAssets(app, resolve(",
    "mountWebShellAssets(app, options.webDistDir ?? resolve("))
src = Path("tests/e2e/timelinekit-navigation.spec.ts").read_text()
case = src[src.index('test("mixed v0.3'):src.index("for (const stopSummary")]
(dest / "mixed.spec.ts").write_text(src[:src.index("for (const missing")] +
    case.replace("{ webDistDir, timelineHistory: { newer: true, summary: true } }", "{ webDistDir }"))
PY

export PROOD_TEST_DB=sqlite
verify_timelinekit
PROOD_TIMELINE_BENCH=1 PROOD_TIMELINE_HISTORY=1 \
  pnpm exec playwright test tk-m4-comparison -g 'distribution comparison' --reporter=list
for browser in chromium firefox webkit; do
  pnpm exec playwright test timelinekit-navigation --browser="$browser" --reporter=list \
    -g 'keyboard navigation to|summary for a different viewer|discards a late summary'
done

for image in postgres:16 postgres:18-alpine; do
  (
    id=$(docker run --rm -d -p 127.0.0.1::5432 -e POSTGRES_USER=prood \
      -e POSTGRES_PASSWORD=prood -e POSTGRES_DB=prood_test "$image")
    trap 'docker stop "$id" >/dev/null' EXIT
    until docker exec "$id" pg_isready -h 127.0.0.1 -U prood -d prood_test; do sleep 1; done
    export DATABASE_URL="postgres://prood:prood@$(docker port "$id" 5432)/prood_test"
    export PROOD_TEST_DB=postgres
    verify_timelinekit
  )
done
```

比較計測では RC・正式版の各ルートを同じ条件でビルドする。上の distribution comparison は1実行で4回測定する。各DBで db-sla と indexed timeline の各コマンドをそれぞれ RC、正式版の順に交互に3巡実行する。M4BENCH の results は表示済み、中央、最古、中央から後続、最古から後続、24時間、7日間、再認可の順。p95 は各巡で5回予熱後の30回のうち昇順29番目、表は3巡の中央値。requests は30回分の合計。
