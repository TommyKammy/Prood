# TimelineKit 0.3.0 の導入と RC への切戻し

この記録の手順は [v0.3.0 統合時の Prood](https://github.com/TommyKammy/Prood/tree/dfd8c411faa401e80fb76c9745d46be669deccd2) で実行する。現行の検証スクリプトは [v0.4.0 と v0.3.0 の切替](timelinekit-v0.4.0.md) を対象にしている。

2026年12月16日。Prood の M4・RC 統合を含む `6cc25759c38def33f87a642117940bcc4680381f` を比較元・切戻し先とする。この更新による DB 定義と API の変更はない。

## 配布元と検証

[GitHub Release v0.3.0](https://github.com/TommyKammy/TimelineKit/releases/tag/v0.3.0) のタグをコミット `3f7c15a593d22217716cafae9a62a413466e5c82` まで解決した。[配布ガイド](https://github.com/TommyKammy/TimelineKit/blob/v0.3.0/docs/distribution-guide.md) に従い、MIT の core と element を同じ版で固定した。配布物の再梱包、独自パッチ、Nobita アダプターの追加は行っていない。[UPSTREAM](../packages/vendor/timelinekit-UPSTREAM.json) に出典、バイト数、SHA-256 を記録している。

配布物の再確認はリポジトリのルートから行う。個別の配布物を上書きせず、リリース側のチェックサムと vendor の実ファイルを両方照合する。

```sh
set -eu
assets=$(mktemp -d)
gh release download v0.3.0 --repo TommyKammy/TimelineKit -D "$assets" \
  -p SHA256SUMS -p timelinekit-core-0.3.0.tgz -p timelinekit-element-0.3.0.tgz
for name in core element; do
  file="timelinekit-$name-0.3.0.tgz"
  (cd "$assets" && grep -F "  $file" SHA256SUMS | shasum -a 256 -c)
  cmp "$assets/$file" "packages/vendor/$file"
done
```

[正式版の修正](https://github.com/TommyKammy/TimelineKit/blob/v0.3.0/docs/release-notes-v0.3.0.md) は、空の一覧や削除済みアンカーへの復帰を中断した後に遅い応答が一覧とフィルターを戻す問題を防ぐ。Prood の検索は `revealEntry` で対象を開く。復帰時の競合は、[統合試験](../tests/e2e/timelinekit-navigation.spec.ts) でタスク詳細にマウントされた要素の `restorePosition` を直接呼び出して検証する。

- 実際のコメントと API 応答を使い、空のページと復帰先の欠落をブラウザで模擬する。中断を無視する通信を遅延させ、キャンセルまたは次の移動後に応答を解放する。表示行、選択フィルター、フォーカスを検査する。RC でこの2件が失敗することも確認した。
- 別の試験で通信断、再試行、下書き保持、閲覧者への降格、アカウント無効化後の表示破棄を確認する。このページに限り CSP に `require-trusted-types-for 'script'; trusted-types 'none'` を追加する。Prood 側の DOM クリアは `replaceChildren()` を使う。配信時の CSP 設定は変更しない。

## 切替手順

1. RC のサーバー、対応する静的ファイル、設定、DB バックアップを確保する。未送信の下書きは切替前に保存する。
2. RC と正式版を別ディレクトリに構築する。更新・切戻しともサーバーと Web 配布物を一式で切り替える。tarball の交換だけでは配信済み JS は変わらない。
3. ページを開き直し、タスク詳細で既存コメントと新規投稿を確認する。不具合があれば RC 一式へ戻し、正式版で保存した投稿の閲覧と追加投稿を確認する。この2版の間では DB を巻き戻さない。
4. データ不整合を検出したら書き込みを止め、DB を保全して原因を確認する。データ復旧はアプリの切戻しとは別に判断する。

## 隔離環境での再現

Node.js 26.13.0、pnpm 10.34.9、Google Chrome、Playwright の Chromium を使用した。新しい作業ディレクトリで実施する。PostgreSQL はスキーマの作成と削除が可能な使い捨て DB を用意し、その接続先だけを `DATABASE_URL` に設定する。DB 契約試験とブラウザ試験は順に実行する。多数のスキーマを同じインスタンスで同時に作成すると PostgreSQL のロック用共有メモリが不足し得る。

```sh
set -eu
previous=$(mktemp -d)
git archive 6cc25759c38def33f87a642117940bcc4680381f | tar -x -C "$previous"
(cd "$previous" && pnpm install --frozen-lockfile --ignore-scripts && pnpm build)
pnpm install --frozen-lockfile --ignore-scripts
pnpm build
pnpm typecheck
pnpm check:boundaries
pnpm test:unit
for db in sqlite postgres; do
  export PROOD_TEST_DB="$db"
  pnpm exec vitest run --project db-contracts --maxWorkers=2 --minWorkers=1
  pnpm exec vitest run --project db-sla
  pnpm exec playwright test phase8.spec stage35-task-timeline stage5c-47-deferred-ui timelinekit-navigation --workers=1
  node scripts/verify-timelinekit-rollback.mjs "$previous" "$db"
done
```

[切戻し検証](../scripts/verify-timelinekit-rollback.mjs) は各版の tarball、lockfile の integrity、インストール版、両パッケージの Web ビルドへの組み込み、Chrome が受信した JS の SHA-256 を照合する。ループバックの専用サーバーを段階ごとに再起動し、新規ページでログインする。SQLite は一時ファイル、PostgreSQL はランダム名の専用スキーマを4段階で共用し、終了時に削除する。展開した RC のディレクトリは再試験用に残る。

| 段階 | 配布版 | 起動時の件数 | 投稿後の件数 |
| --- | --- | ---: | ---: |
| 更新前 | 0.3.0-rc.1 | 0 | 1 |
| 更新 | 0.3.0 | 1 | 2 |
| 切戻し | 0.3.0-rc.1 | 2 | 3 |
| 再適用 | 0.3.0 | 3 | 4 |

SQLite、PostgreSQL 18.7 ともに全段階で成功した。最後に再読み込みし、4件の本文がそれぞれ1回だけ現れることを確認した。旧タブを開いたままの切替や異なる版の同時稼働は対象外。

## 回帰試験の記録

- 単体661件、SQLite の DB 契約455件（4件スキップ）、PostgreSQL の DB 契約458件が成功した。SSE 50接続での書き込み p95 はそれぞれ 1.65 ms と 18.82 ms で基準の 50 ms 以内だった。
- 上記の重点14件を含む Chromium の通常 E2E は両 DB で各179件成功した。通常実行でスキップする計測2件は下記の手順で両 DB で別途実行する。
- RC への切戻し先は初期の M4 ではなく、下書き保持と検索再試行を含む `6cc2575`。過去の M4 と RC 間の [検証記録](https://github.com/TommyKammy/Prood/blob/6cc25759c38def33f87a642117940bcc4680381f/docs/timelinekit-rc-rollback.md) には macOS arm64 の Node.js 22.13.0 で旧版の SQLite 起動に失敗した事例がある。今回の結果は Node.js 26.13.0 での確認に限る。

## 配布サイズと直接移動

```sh
current=$PWD
(cd "$previous" && pnpm measure:shell)
pnpm measure:shell
export PROOD_TIMELINE_BENCH=1
for run in 1 2 3 4 5; do
  pattern='indexed timeline'
  if [ "$run" = 1 ]; then pattern='indexed timeline|distribution comparison'; fi
  for db in sqlite postgres; do
    if [ "$db" = sqlite ] && [ "$run" -gt 3 ]; then continue; fi
    first="$previous"; second="$current"
    if [ "$run" = 2 ] || [ "$run" = 4 ]; then first="$current"; second="$previous"; fi
    for dir in "$first" "$second"; do
      (cd "$dir" && PROOD_TEST_DB="$db" pnpm exec playwright test tk-m4-comparison --grep "$pattern" --workers=1 --reporter=list)
    done
  done
done
```

Chrome 159.0.8154.59 で RC と正式版を各 DB 4回ずつ測定し、各版内で同じサイズを得た。「配布物だけ更新」は Prood 側の DOM 修正前に SQLite で4回測定した。初期シェルは HTML・CSS・初期 JS の合計。その他の累積値は取得した JS をパスで重複排除し、ファイルごとの Node.js 既定 gzip サイズを加算した。ネットワーク上の実転送量とは異なる。

| gzip（B） | RC | 配布物だけ更新 | 正式版＋Prood 修正 | RC 差 |
| --- | ---: | ---: | ---: | ---: |
| 初期シェル | 6,788 | 6,788 | 6,786 | −2 |
| 一覧までの JS | 150,233 | 150,233 | 150,219 | −14 |
| 検索までの JS | 155,655 | 155,655 | 155,637 | −18 |
| コメントまでの JS | 224,329 | 224,446 | 224,428 | +99 |
| TimelineKit を含むチャンク | 37,544 | 37,661 | 37,661 | +117 |

TimelineKit の増加はコメントを開いた時点で発生する。検索から過去のコメントを開く際の履歴通信は初期取得1回とアンカー指定1回。カーソルによる順次取得はない。

### 履歴の直接移動

[比較試験](../tests/e2e/tk-m4-comparison.spec.ts) は対象行を表示してフォーカスを確認するまでの時間を測る。各位置でウォームアップ1回を除く30回のうち、昇順29番目を p95 とした。表は各巡の p95 の中央値（ms）で、左が RC、右が正式版。SQLite は3巡、PostgreSQL はばらつきを確認するため追加2巡を含む計5巡。偶数巡は正式版を先に実行した。

| DB | 件数 | 最新 | 中央 | 最古 |
| --- | ---: | ---: | ---: | ---: |
| SQLite | 1,000 | 0.2 → 0.2 | 13.4 → 13.9 | 8.3 → 8.3 |
| SQLite | 100,000 | 0.2 → 0.2 | 12.3 → 12.2 | 11.5 → 7.8 |
| PostgreSQL | 1,000 | 0.2 → 0.2 | 22.5 → 20.8 | 11.1 → 12.2 |
| PostgreSQL | 100,000 | 0.2 → 0.2 | 21.3 → 22.1 | 11.6 → 11.8 |

移動1回あたりの履歴取得は全試行で最新0回、中央1回、最古1回。初期読込と次の試行に備える再読込は含めない。

最大の増加は PostgreSQL 1,000件の最古で +1.1 ms。各巡の p95 は RC 10.5〜12.7 ms、正式版 10.7〜13.7 ms で範囲が重なる。10万件の最古では +0.2 ms。通常の ID 指定移動は今回追加された復帰用の先頭ページ再取得を通らず、DB クエリも変更していない。測定差の原因は特定できず、件数に伴う通信増加や一貫した遅延拡大は観測しなかった。
