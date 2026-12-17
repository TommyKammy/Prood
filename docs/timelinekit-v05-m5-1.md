# TimelineKit v0.5 M5-1　タスク詳細の独立レビューと回帰試験

2026年12月17日。[M4](timelinekit-v05-m4.md) 取込後の Prood `dc5d626` が基準。依存は引き続き [M4 固定版](../packages/vendor/timelinekit-UPSTREAM.json)。DB・機能フラグの既定値は変更していない。

[ブラウザ実装](../packages/features/task-timeline/browser/index.ts)で、初回の「しおりから再開」を押してから JS が届くまでに投稿欄へ移ると、入力中なのに再開の GET が発生した。しおりと移動支援のそれぞれの読込完了時にフォーカスを再確認する。利用者が別の操作を始めた場合は再開を中止する。保存操作と失権処理は維持する。

[回帰試験](../tests/e2e/timelinekit-navigation.spec.ts)で2つの JS を個別に遅延させ、余計な GET や履歴移動が起きず、下書きを保ち、再操作で再開できることを確認した。SDK 内のしおり GET・履歴取得中のフォーカス保持と保存確認後の復元は、次の SDK 更新で取り込む。検証用の `0.5.0-m5-1.local.2` は隔離した作業用コピーでのみ使用した。

## Prood の実配信

Chrome 159.0.8154.59、Node 26.13.0（Prood は Homebrew 版、zlib 1.2.12）。履歴・移動支援・しおりを有効化し、各4回実行した。JS・CSS の **gzip B / Brotli B / リクエスト数**。URL ごとに1回加算し、匿名画面とログイン後は別集計。各構成で4回ともサイズ・件数と配信ファイル54件の SHA-256 が一致した。

| 表示段階 | M4 | Prood 修正＋M4 固定版 | Prood 修正＋SDK 修正版（隔離） |
|---|---:|---:|---:|
| 匿名画面 | 140,520 / 119,194 / 32 | 140,522 / 119,238 / 32 | 140,526 / 119,240 / 32 |
| 一覧 | 198,486 / 170,624 / 42 | 198,488 / 170,668 / 42 | 198,492 / 170,670 / 42 |
| 検索 | 203,904 / 175,514 / 44 | 203,906 / 175,558 / 44 | 203,910 / 175,560 / 44 |
| コメント表示 | 277,818 / 240,136 / 49 | 277,866 / 240,200 / 49 | 277,928 / 240,248 / 49 |
| 集計後 | 280,516 / 242,498 / 50 | 280,564 / 242,562 / 50 | 280,624 / 242,614 / 50 |
| 保存・再開・解除後 | 283,094 / 244,712 / 51 | 283,142 / 244,776 / 51 | 283,280 / 244,914 / 51 |
| 検索なしで初回再開した追加分 | 3,818 / 3,352 / 2 | 3,818 / 3,352 / 2 | 3,894 / 3,434 / 2 |

修正版の集計追加は 2,696 B、検索後のしおり追加は 2,656 B。新規ページから直接再開すると移動支援も取得し、上限まで **202 B**。この別経路の追加分を累積値に重ねて加算しない。フォーカス処理を共通モジュールに分ける案ではコメント表示が 278,067 B・50リクエストになったため、分割を増やさない実装を採用した。

## 再現手順

ビルド後、[配信試験](../tests/e2e/tk-m4-comparison.spec.ts)は検索経由と新規ページでの直接再開の両方を検証する。SQLite の例を示す。

```sh
pnpm install --offline --frozen-lockfile
pnpm build
pnpm typecheck
pnpm check:boundaries
pnpm test:unit
export PROOD_TEST_DB=sqlite PROOD_TIMELINE_CHROME=1
pnpm exec vitest run --project db-contracts stage35-task-timeline db-transactions
pnpm exec playwright test timelinekit-navigation stage35-task-timeline phase8.spec stage5c-47-deferred-ui
PROOD_TIMELINE_BENCH=1 PROOD_TIMELINE_HISTORY=1 PROOD_TIMELINE_NAVIGATION=1 PROOD_TIMELINE_BOOKMARK=1 \
  pnpm exec playwright test tk-m4-comparison --grep distribution --reporter=list
```

- ビルド・型・境界・単体667件が成功。SQLite、PostgreSQL 16.13・18.7 で関連契約各13件、上記4ファイル各31件が成功。混在専用各2件は別ビルドが必要で通常実行時はスキップ。Chrome は移動試験と配信試験に使用し、残る3ファイルは Chromium を使用した。
- SDK 修正版は各 DB で移動試験20件成功。旧 Web と新 API の混在を含む。旧 API と新 Web は旧版側の試験で別途各1件成功。v0.3/v0.4 の混在は対象外。
- [M4 の切戻し手順](timelinekit-v05-m4.md)で旧版を `7ac1b45` とし、M4 固定版と SDK 修正版の両方で各 DB 4段階を確認。スキーマは v58 → v59 → v59 → v59。コメントは1～4件に増え、閲覧者の投稿はすべて403。再適用後の再開・復帰も成功。RC 導入時には同じ手順を新しい固定配布物で再実行する。
