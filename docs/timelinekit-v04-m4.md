# TimelineKit v0.4 の導入と切戻し

現行版は [v0.4.0 正式版](timelinekit-v0.4.0.md)。検証結果・再現コマンドと配布物の照合手順を同文書に記録した。以下の設定と認可仕様は正式版でも有効。M5-3 以降の履歴欄は各時点の実測記録である。

2026年12月16日。基準は Prood [dfd8c41](https://github.com/TommyKammy/Prood/commit/dfd8c411faa401e80fb76c9745d46be669deccd2) の TimelineKit v0.3.0。Node サーバーのタスク詳細で使う。DB は既存の v57 のままで、マイグレーションと新規ランタイム依存はない。

## 導入と停止

起動するサーバープロセスに環境変数を渡す。変更後はプロセスを再起動し、既存のタスク詳細を開き直す。複数台なら全台を同じ段階に揃えてから次へ進む。

| 段階 | PROOD_TIMELINE_NEWER | PROOD_TIMELINE_SUMMARY | 確認する操作 |
|---|---|---|---|
| 既定 | 未設定 | 未設定 | 一覧、投稿、検索からの直接移動 |
| 後続移動 | 1 | 未設定 | 古いコメントを検索し「この後の履歴」を選ぶ |
| 集計 | 1 | 1 | 「最近の変更」を開き、24時間と7日間を切り替える |

集計だけを停止する場合は SUMMARY を外す。NEWER を外すと両方が停止する。値が `1` のときだけ有効になる。両方を停止しても v0.3 の取得・投稿・検索経路を利用できる。環境変数は既存の利用者セッションに機能を即時配信する仕組みではない。

## 認可とページの順序

* 認可済みの一覧応答に `X-Prood-Timeline: newer` または `X-Prood-Timeline: newer,summary` を付ける。ヘッダーがないときは追加 API を呼ばない。旧クライアントはヘッダーを読み飛ばす。機能停止中の追加 API はログイン済みの要求に 501 を返す。
* `GET /api/v1/tasks/:taskRef/timeline/newer` は `workspaceId`、`anchorId`、`limit` と任意の `eventType` を受ける。境界を含む最も近い行をコメントと活動から取り出して新しい順に返す。`hasNewer` は外側の応答に付ける。`page.nextCursor` は従来どおり古い側に進む。境界が消えた場合は空のページを返す。
* `GET /api/v1/tasks/:taskRef/timeline/summary` は `workspaceId` と `periodHours=24` または `168` を受ける。サーバーの UTC 時刻を終端とし、始点を含み終点を含まない。コメントの作成時刻と活動の記録時刻を使う。表示中の絞り込みは適用しない。件数と最初の ID を同じ SQL 文で取得し、本文や変更内容を送らない。
* 一覧・後続・集計の各要求でタスクの閲覧権限を確認する。アクセス世代は閲覧者とプロジェクト、ロール、ワークスペース管理権限に結び付ける。既存カーソルは別に閲覧者 ID を照合するため、v57 の保存形式を維持する。
* 集計と後続から削除コメントを除く。既存の古い側へのページングでは削除表示を維持する。自動化が作ったメモのイベントにもタスク ID が付くため、タスクの閲覧権限だけで内容や存在を開示できない `note.*` は従来の活動一覧を含めて除外する。タスク側から閲覧可能なメモもこの対象に含まれる。
* 集計から原文への移動は再認可し、絞り込みを解除して「すべての活動」に切り替える。「元の表示に戻る」で元の絞り込みを復元する。アクセス変更で表示を破棄した場合は、タスクを開き直して再認可する。

## M5-3 の配布候補と切戻し（履歴）

2026年12月16日。Prood [ac81545](https://github.com/TommyKammy/Prood/commit/ac81545ea096d498dbd676a327e89261f5c863f2) の先行版を `0.4.0-rc.1` に更新した。[RCの配布記録](https://github.com/TommyKammy/TimelineKit/blob/v0.4.0/docs/measurements/v0.4-m5-3.md) の基準は TimelineKit の [M5-2マージ](https://github.com/TommyKammy/TimelineKit/commit/5762b0e3d78ac03af77747afec70351d95fd99b5)。そのソースにRC用のバージョン指定を適用して作成した core と element を改変せずに取り込んだ。element の core 依存もRC完全一致。Nobita アダプターは導入していない。

### 確認した切替順序

| 段階 | サーバーとWebクライアント | 設定 | 投稿後の件数 |
|---|---|---|---:|
| 更新前 | v0.3.0 | 旧版 | 1 |
| 更新 | 0.4.0-rc.1 | 既定で両機能オフ | 2 |
| 切戻し | v0.3.0 | 旧版 | 3 |
| 再適用 | 0.4.0-rc.1 | 後続履歴・集計を両方オン | 4 |

[切戻し試験](../scripts/verify-timelinekit-rollback.mjs) は、同じ隔離DB・ワークスペース・タスクで段階ごとにサーバーを再起動する。Chromeで毎回1件投稿し、再読込した投稿者と別セッションの閲覧者の双方で全本文の一意性と件数を照合する。閲覧者には投稿欄・投稿操作・行操作がなく、コメント投稿APIは12段階すべてで403を返した。実際に受信した TimelineKit の JS は、両ビルドのメタファイルから特定したファイルの SHA-256 と一致した。再適用時は集計を開くまで専用JSを読み込まず、保存済みコメント3件の集計を確認した。

ChromeでSQLite・PostgreSQL 16.13・18.7の全環境を検証した。各環境で重点E2E 12件が成功。旧Web＋RCサーバーに加え、旧版の隔離コピーにテスト用のWeb配信先切替と混在試験だけを移し、RC Web＋旧サーバーでも閲覧、直接移動、投稿と、未対応APIへの要求0件を確認した。

| Prood | DB契約 | 50接続時の書き込みp95 | 重点E2E | RC Web＋旧サーバー | 切替 |
|---|---|---:|---:|---:|---:|
| SQLite | 455成功・4スキップ | 1.72 ms | 12成功 | 1成功 | 4/4 |
| PostgreSQL 16.13 | 458成功 | 16.10 ms | 12成功 | 1成功 | 4/4 |
| PostgreSQL 18.7 | 458成功 | 20.70 ms | 12成功 | 1成功 | 4/4 |

SQLiteの4スキップはPostgreSQL専用。書き込みp95はSSE 50接続時に50 ms以内が基準。別ディレクトリに依存関係をオフラインで再導入してビルドし、実Chromeが受信した49ファイルすべてとSHA-256の一致を確認した。

### 再実行と運用上の切戻し

比較元は [dfd8c41](https://github.com/TommyKammy/Prood/commit/dfd8c411faa401e80fb76c9745d46be669deccd2)。別ディレクトリにこの版を展開し、両方のルートで `pnpm install --frozen-lockfile` と `pnpm build` を実行する。次の例では `PREVIOUS` を旧版のルートの絶対パスに設定する。PostgreSQLでは各バージョンのテスト専用DBに対し、ホストからSQL接続できることを確認してから実行する。

```sh
node scripts/verify-timelinekit-rollback.mjs "$PREVIOUS" sqlite
# DATABASE_URL をテスト専用DBに向け、16 と 18 でそれぞれ実行
node scripts/verify-timelinekit-rollback.mjs "$PREVIOUS" postgres
```

機能単位の停止は上記のフラグを無効にして再起動する。旧版へ戻す場合はサーバーとWeb配布物を組で戻し、開いているタブを再読込する。両版ともDB v57で、今回の変更にDB移行やデータの巻き戻しは不要。v57より前のスキーマとの互換性は検証していない。

## M5-1 の更新と配布元

[M5-1時点のUPSTREAM](https://github.com/TommyKammy/Prood/blob/ac81545ea096d498dbd676a327e89261f5c863f2/packages/vendor/timelinekit-UPSTREAM.json) に `0.4.0-m5.1` のファイル名、サイズ、SHA-256、ソースの照合値を記録した。TimelineKit の [M5-1](https://github.com/TommyKammy/TimelineKit/commit/cda85733be85cd3949d4451a67e28ff3ba0fd812) とソースの照合値が一致する検証用ビルド。

タブ変更などで履歴移動を終了するときは `resetNavigation()` を呼び、ホストと SDK の両方で復帰位置を破棄する。集計のみを停止した場合はパネルだけを破棄し、元の表示へ戻れるようにする。既定のフラグと DB v57 に変更はない。

再作成時は M5-1 のソースをビルドし、core の dist、schema、LICENSE、package.json と element の dist、LICENSE、package.json を別々の一時ディレクトリーにコピーする。両方の version と element の core 依存を `0.4.0-m5.1` に固定し、各ディレクトリーで `pnpm pack` を実行する。RC では上記のとおり再作成した配布物に差し替えた。

2026年12月16日の再検証では、SQLite・PostgreSQL 16.13・18.7 の各環境で Stage 3.5 の DB 契約試験1件と Chrome の重点 E2E 12件が成功した。旧 v0.3 クライアントと新サーバーの組み合わせを含む。Chrome で各4回測定した JS の gzip 合計はコメント表示で 227,381 → 227,256 B、集計展開後で 230,189 → 229,976 B。以下の M4 時点の切戻し記録はプレビュー版の結果で、RC の切戻し結果は上記の M5-3 を参照。

## 検証の再実行

Node.js 22.23.5、pnpm 10.34.9 とローカル Chrome を使用。PostgreSQL の場合はテスト専用 DB の DATABASE_URL を設定し、PROOD_TEST_DB を postgres に切り替えて 16 と 18 で繰り返す。

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm typecheck
pnpm check:boundaries
pnpm test:unit
export PROOD_TEST_DB=sqlite
pnpm exec vitest run --project db-contracts --maxWorkers=2 --minWorkers=1
pnpm exec vitest run --project db-sla
PROOD_TIMELINE_CHROME=1 pnpm exec playwright test timelinekit-navigation stage35-task-timeline
PROOD_TIMELINE_BENCH=1 PROOD_TIMELINE_HISTORY=1 pnpm exec playwright test tk-m4-comparison
pnpm measure:shell
```

旧クライアントは `PROOD_TIMELINE_OTHER_WEB` に比較元の apps/web/dist の絶対パスを指定し、`timelinekit-navigation` の mixed テストを実行する。逆向きは比較元の一時コピーに同テストと helpers.ts の webDistDir 切替部分だけを写し、M4 の dist を指定する。

切戻しはビルド済みの比較元のルートを第1引数、sqlite または postgres を第2引数にして `node scripts/verify-timelinekit-rollback.mjs` を実行する。隔離 DB で v0.3.0 → M4 既定 → v0.3.0 → M4 両機能有効と切り替え、各段階で投稿する。再適用時は集計展開前後の受信 JS と保存済みの投稿も照合する。この検証の範囲は同じ v57 を使う組み合わせに限る。

## M4 時点の結果

SQLite、PostgreSQL 16.13、18.7 の各環境で、重点 E2E 9件、旧版との相互運用2通りと切戻しを確認した。Chrome 159.0.8154.59 での各4回の比較で、一覧と検索の JS 生サイズと要求数は変わらず、CSS は gzip で94 B増加した。コメント到達時の JS・CSS の gzip 合計は 266,596 → 269,535 B。集計の初回展開時に JS 2,808 B が追加され、合計272,343 Bとなった。

10万件の履歴を用い、5回予熱後に30回ずつ測った p95 の3巡の中央値を比較した。中央からの後続取得は SQLite 14.7 ms、PostgreSQL 16 37.9 ms、18 35.6 ms。24時間集計は同じ順に18.9、46.4、30.6 ms。いずれも1回の API 要求で完了した。PostgreSQL では10万件の中央から直接移動・後続移動を行った際、どちらも索引から51行を読み取った。件数の集計では期間内の全件を読み取る。

TimelineKit 側の `docs/measurements/v0.4-m4.md` と `docs/measurements/v0.4-m4-assets.json` に条件、計測表、配信ファイルの SHA-256 を保存した。
