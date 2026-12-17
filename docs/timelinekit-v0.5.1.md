# Prood での TimelineKit v0.5.1 検証記録

2026年12月18日。対象は `codex/timelinekit-050` の未コミット差分。作業開始時の `origin/main` と HEAD はともに `af21f132dc97d723426c372c9c3bbb73209b66f3`。0.5.0 での変更を追跡済み差分・未追跡ファイル・ハッシュとともにリポジトリ外へ保存し、同じ基準から比較環境を分離した。[前回の検証](timelinekit-v0.5.0.md)と[前回の計測値](timelinekit-v0.5.0-p95.csv)は当時の記録。現在の再現には本書末尾の手順を使う。

## 配布物と依存解決

|構成|TimelineKit の固定コミット|Prood 側|
|---|---|---|
|RC 0.5.0-rc.1|`628627a94483f5389f9229777d4005c1326398ab`|main の基準|
|GA 0.5.0|`557e2acb9a21232f385d47cb679f8e3258607224`|退避した未コミット版。辞書更新前後に強制レイアウトあり|
|0.5.1|`4f3e1981aa61fb4522462a0e99b44860e8bb704e`|今回の最終ビルド。上記2箇所を撤去|

[GitHub Release](https://github.com/TommyKammy/TimelineKit/releases/tag/v0.5.1) からバイナリと [SHA256SUMS](https://github.com/TommyKammy/TimelineKit/releases/download/v0.5.1/SHA256SUMS) を直接取得。タグを展開したコミットと指定値が一致。公式一覧は固定ソースの [v0.5.1.sha256](https://github.com/TommyKammy/TimelineKit/blob/4f3e1981aa61fb4522462a0e99b44860e8bb704e/docs/measurements/v0.5.1.sha256) と同一。両ファイルとも公式一覧、依頼時の固定値、vendoring 後の実測値が一致した。

|ファイル|B|SHA-256|インストール後の全ファイル|
|---|---:|---|---|
|timelinekit-core-0.5.1.tgz|143,312|`3b1d1afa13cf327a4292016b9b6c12ad77e77a34780d848556f080f29c3ed380`|117/117 一致|
|timelinekit-element-0.5.1.tgz|101,391|`7ebd68ba3d895af3ee35cac6a83e134a67717f15f3737fd4a1b124768f50f793`|78/78 一致|

- 両 LICENSE はタグの MIT 本文と一致。各 tgz と lockfile の SHA-512、exports 先の実在を確認。ルート、application、contracts、task-timeline と element 内の core は同じ実パス。core の実行時依存なし、element は同版 core のみ。独自パッチなし。
- Prood が使う2パッケージの展開比較では RC → GA は package.json の版指定のみ。GA → 0.5.1 の core も同様。element は版指定に加え dist の navigation.js、view.js、view.d.ts と関連マップが変化。ファイルの増減なし。公開 API と保存形式の変更なし。[リリースノート](https://github.com/TommyKammy/TimelineKit/blob/v0.5.1/docs/release-notes-v0.5.1.md)
- スキーマ v59 のまま。`PROOD_TIMELINE_NEWER`、`PROOD_TIMELINE_SUMMARY`、`PROOD_TIMELINE_NAVIGATION`、`PROOD_TIMELINE_BOOKMARK` はいずれも明示的な `1` の場合だけ有効。既定オフを維持。旧配布物も保持した。

## 変更ファイル一覧

|対象|内容|
|---|---|
|`package.json`、`packages/application/package.json`、`packages/contracts/package.json`、`packages/features/task-timeline/package.json`、`pnpm-lock.yaml`|file 依存と pnpm.overrides の統一|
|`packages/vendor/timelinekit-UPSTREAM.json`、`packages/vendor/timelinekit-{core,element}-{0.5.0,0.5.1}.tgz`（4ファイル）|出所、旧正式版の維持、正式版2点の追加|
|`packages/features/task-timeline/browser/index.ts`|暫定処理とコメントを撤去。移動支援なしでのモード適用順、再試行時の通知を修正|
|`tests/e2e/timelinekit-navigation.spec.ts`、`tests/e2e/stage35-task-timeline.spec.ts`、`tests/e2e/stage5c-47-deferred-ui.spec.ts`|復帰・通信・しおり等の追加試験、macOS WebKit の Option+Tab、CSP を妨げる WebKit の試験用スクリーンショット処理への対応|
|`tests/e2e/tk-m4-comparison.spec.ts`、`scripts/verify-timelinekit-rollback.mjs`|配信照合、復帰性能・描画計測、切戻し対象と権限検証の拡大|
|`docs/adr-0005-stage35-timelinekit-task-timeline.md`、`docs/project-profile.md`、`docs/timelinekit-v0.5.0.md`、`docs/timelinekit-v0.5.0-p95.csv`、`docs/timelinekit-v0.5.1.md`、`docs/timelinekit-v0.5.1-p95.csv`|現行参照先、前回成果の引継ぎ、本報告と各巡の測定値|

## [Issue #27](https://github.com/TommyKammy/TimelineKit/issues/27) と復帰順のレビュー

移動支援オンでは `bindHostNavigation` の `applyMode` でホストの表示変更を同期完了し、行の再探索と次フレームの補正は SDK に任せる。先に隔離ビルドで2箇所を除いて4ブラウザを試験し、作業ツリーからも削除した。SDK 内部には復帰中だけのレイアウト確認がある。Prood 側に強制レイアウト、スクロール量の保存・再設定、追加タイマーはない。

独立にフラグを組み替えると、NEWER と SUMMARY がオン、NAVIGATION がオフの場合は素の `restorePosition` が一度だけ位置を合わせ、直後の辞書再設定で行が再生成されていた。回避策の単純撤去時、WebKit の行上端は **406.75 → 1,215.234375 px**。起動ボタンにフォーカスが戻っても、行は画面外だった。この経路でのみ復帰処理中に一覧更新を購読し、同じ閲覧世代でコメント一覧の取得が確定した時点で表示を切り替える。これで SDK の位置合わせが最後になる。失敗・中止時にも finally で購読を解除する。既存のタブ制御、辞書更新で破棄された行だけにフォーカスを移す処理、入力欄と下書きは維持した。

55件を投稿し、コメント表示から「最近の変更」を開き、`Position 47` を中央に置いて集計ボタンで Enter → `Position 0` →「元の表示に戻る」で Enter。復帰後に起動ボタンがフォーカスを持つことと表示モードを確認し、行上端を6フレーム採取した。値は CSS px。移動支援オン・オフで同じ結果。

|ブラウザ|移動前|復帰後|最大絶対差|6フレーム内の変動|フォーカス|
|---|---:|---:|---:|---:|---|
|Google Chrome 159.0.8154.108|406.890625|406.40625|0.484375|0|起動ボタン|
|Chromium 159.0.8154.6|406.890625|406.40625|0.484375|0|起動ボタン|
|Firefox 159.0|407.36667|407.36667|0|0|起動ボタン|
|WebKit 27.2|406.75|407.234375|0.484375|0|起動ボタン|

往路と復路の anchor 取得は各1回。元の行の可視性、下書き・選択範囲、再移動後の「最新を表示」で最新行全体が画面内にあり中央でヒットすることも確認。別試験で復帰ボタン非表示時に実際のペインを160 pxスクロールし、6フレームにわたり位置を上書きしないことを確認した。遅延応答中に入力した「下書き変換中」、選択範囲 [3,6] と入力フォーカスを維持。IME は composition/input イベントによる変換中の再現で、OS の候補ウィンドウは対象外。WebKit は最終版でこの2経路と再試行をさらに3回ずつ実行し、15/15 成功した。

## 試験結果

Node.js 26.13.0、pnpm 10.34.9、Playwright 1.65.1、macOS。新規展開先で `pnpm install --offline --frozen-lockfile` とビルドを行い、作業ツリーのオフライン clean 再ビルドと `apps/web/dist` 全体が一致した。型検査、境界検査、`measure:shell`、`git diff --check` 成功。単体は68ファイル **667成功、スキップなし**。

|DB|契約 成功 / skip|実 Chrome 成功 / skip|旧API＋新Web の追加成功|切戻し|
|---|---:|---:|---:|---|
|SQLite|458 / 4|38 / 1|1|A・B・C|
|PostgreSQL 16.13|461 / 0|38 / 1|1|A・B・C|
|PostgreSQL 18.7|461 / 0|38 / 1|1|A・B・C|

- DB 契約は各65ファイル。SQLite の4件は PostgreSQL 専用（AccessKit の RLS 1件、worker / SSE 2件、カスタムフィールドの競合1件）。Chrome は旧Web＋新APIを含む。SQLite で Chromium、Firefox、WebKit も各32成功、各1スキップ。いずれも v0.3 と v0.4 の組合せ専用で相手の成果物を指定していない1件。対象の v0.4 と v0.5.1 は両方向を実行。Chrome の計117件と他3エンジン計96件は、反復・性能・切戻しを含まない。
- コメント投稿・編集・削除・競合、メンション、検索、後続、集計、タブ切替・キャンセル、キーボードとコントラスト、CSP、Trusted Types 強制対応、各フラグ無効時、しおりの保存・置換・解除・再読込、他者コメント、編集・削除、複数タブ、応答喪失・再試行、閲覧専用化・失権・再認可を確認。Trusted Types の強制は対応する Chromium 系での結果。非公開メモの除外と利用者分離は DB 契約・実装も照合した。
- PG16 の初回に自動化の権限失効ケース1件が15秒でタイムアウト。3並列に下げた再試験では同ケースは9.49秒で成功したが、作業ツリーでのクリーンビルドと重なり10ファイルが読み込めなかった。そのため別のビルド済みディレクトリと別コンテナで全件再実行し、当該ケースも5.46秒で成功。制限時間は変更していない。上表は完走した試験のみ。
- 単体の OIDC 試験終了時に Better Auth の初期化処理が破棄済み DB に触れるログが出た。修正前の WebKit 試験終了時にも同種のログが一度あった。TimelineKit の試験失敗は伴わず、今回の変更対象外。終了処理の調査余地がある。

## 実配信と遅延読み込み

Chrome で各構成 × 3 DB × 新規コンテキスト4回、計36回。各回で受信した JS・CSS の全パス（重複除外54件）の SHA-256 が対象ビルドと一致。各構成の12回はバイト数、ハッシュ集合、リクエスト数が同じ。圧縮サイズはレスポンス本文と同じファイルを Node の既定設定で個別に再圧縮した合計。HTTP ヘッダーなどの転送コストは含まない。

各セルは **gzip / Brotli**（B）。JS・CSS 本数は全構成共通。最後の行は検索・集計を通らずコメントを表示してからの純増で、他は累計。

|段階|RC|GA ＋回避策|0.5.1|gzip 対RC / 対GA|本数（純増）|
|---|---:|---:|---:|---:|---:|
|匿名シェル|140520 / 119216|140523 / 119199|140520 / 119247|0 / −3|32|
|一覧|198486 / 170646|198489 / 170629|198486 / 170677|0 / −3|42（+10）|
|検索|203904 / 175536|203907 / 175519|203904 / 175567|0 / −3|44（+2）|
|コメント|277922 / 240229|277943 / 240227|278279 / 240551|+357 / +336|49（+5）|
|集計|280619 / 242598|280640 / 242589|280975 / 242917|+356 / +335|50（+1）|
|しおり|283276 / 244882|283297 / 244895|283631 / 245203|+355 / +334|51（+1）|
|検索なし初回再開|3895 / 3410|3897 / 3440|**4012 / 3513**|+117 / +115|+2|

|初回追加 JS|0.5.1 gzip|4,096 B までの余裕|
|---|---:|---:|
|集計|2,696|1,400|
|検索・集計後のしおり|2,656|1,440|
|検索なしのしおり再開（移動支援込み）|4,012|**84**|

- 集計・しおり専用 JS / API の先読みなし。初回再開は移動支援としおりの2 JS。esbuild metafile のシェル、ワークスペース、タスクペインの静的 import をたどっても SDK 本体・専用エントリの混入なし。検索経由では先に移動支援がロードされる。
- 同じ Prood 基準で、0.5.1 へ交換し回避策を外しただけの途中ビルドも測定した。コメント、集計、しおりの累計 gzip は 278193、280889、283545 B。GA との差は +250、+249、+248 B。移動支援オフの修正と通知修正でさらに各 +86 B。検索なし初回再開は途中版も 4012 B。[上流検証](https://github.com/TommyKammy/TimelineKit/blob/v0.5.1/docs/measurements/v0.5.1.md) の全機能 195024 B、分割初期 61100 B、単独しおり 3890 B は上流の別構成。Prood の判定には上記の配信実測を使う。

## 性能と通信

以下は **RC / GA＋回避策 / 0.5.1** の順、単位は回数を除き ms。[各巡の p95](timelinekit-v0.5.1-p95.csv) は小数第3位まで、表は3巡の中央値を小数第2位まで掲載。各履歴操作は5回予熱し30回の昇順29番目を採用。50接続は既存 SSE 試験の10回予熱・50回計測、48番目。書込50は履歴件数から独立した同一値を両行に掲載。復帰・再開の描画は DOM 更新検出後の2回目の requestAnimationFrame まで。ディスプレイの物理的な描画完了を測る値ではない。復帰時のレイアウトとスタイル再計算は CDP Performance カウンター差の p95。

- 表示済みの最新への移動は通信0回（上限100 ms）。未取得の中央・最古、各地点からの後続、24時間・7日集計、最古の再認可付き移動、集計からの復帰はそれぞれ1回。再開は全位置で本人のしおり読取1回＋原文再認可1回。各取得500 ms以内。DB のしおり保存・解除はリポジトリのトランザクション単位で各50 ms以内。50接続の書き込み超過は下記に分けて記載。
- 当初の巡は RC→GA→0.5.1、GA→0.5.1→RC、0.5.1→RC→GA。新たな修正後は同じ試験で 0.5.1 のブラウザ計測3巡をやり直し、その値を掲載した。DB 契約・SSE・他の DB・ブラウザの並列実行があったため、各列の時間差には負荷の影響を含む。サーバー・application・contracts・永続化3パッケージの dist は RC・GA・修正前後の 0.5.1 でバイト単位で一致した。DB 専用の試験にはブラウザ修正前の結果も使用した。

### 履歴と書き込み

|DB|件数|書込50|表示済|中央|最古|後続・中央|後続・最古|24h|7d|再認可|
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
|sqlite|1000|1.67/1.79/1.69|0.3/0.3/0.3|15.4/16/17|5.4/5.7/8.9|15.9/16.2/16.8|14.2/14.3/15.6|5.2/6.4/5.9|5.4/5/5.2|4.5/4.8/5.1|
|sqlite|100000|1.67/1.79/1.69|0.3/0.3/0.3|17.6/16.1/16.9|6.6/5.8/6.1|16.5/22.1/15.7|16/15.6/14.9|20/20.1/19.3|22.6/31.5/21.7|5.7/5.9/4.8|
|pg16|1000|50.69/44.09/43.86|0.3/0.3/0.3|57.8/51.4/56.8|35/30.8/40.5|57/50/49.2|51.2/36.6/42.8|31.7/22.2/31.9|33.9/22.4/29|44.2/29.3/35.9|
|pg16|100000|50.69/44.09/43.86|0.3/0.3/0.3|53.8/46.8/55.2|46.3/34.3/32.9|59.5/59.2/58.4|51.2/46.5/46.7|53.4/56.3/74|81.6/76/81.2|47/29.9/37.8|
|pg18|1000|28.07/29.62/27.86|0.3/0.3/0.3|37/36/52.3|22/23.1/27.8|40.3/36.4/48.6|36.7/33/39.6|20.7/21.4/25.8|18.9/20.6/22.4|23.7/22.3/25.2|
|pg18|100000|28.07/29.62/27.86|0.3/0.3/0.3|43.4/41.5/45.7|26/28.5/26.1|45.9/52.8/53.4|37.3/36/36.9|53.3/51/77.9|40.9/47.6/54.3|29.7/29.5/28|

### 集計からの復帰と描画負荷

|DB|件数|復帰DOM|復帰描画|Layout回|Layout ms|Style ms|
|---|---:|---:|---:|---:|---:|---:|
|sqlite|1000|19.7/22.5/23.9|36.6/36.7/35.5|2/4/4|2.52/2.78/2.97|3/3.17/3.31|
|sqlite|100000|20.4/22.7/23.7|36.8/35.5/37.2|2/4/4|2.5/2.82/3.03|3.18/3.24/3.41|
|pg16|1000|62.9/49.1/64|76.5/60.6/74.7|2/4/4|2.61/2.8/2.9|3.12/3.17/3.31|
|pg16|100000|50.6/42.2/56|62.5/52/66.5|2/4/4|2.51/2.78/2.87|3.2/3.22/3.35|
|pg18|1000|42.3/46.8/46.6|57.9/60.9/60.6|2/4/4|2.59/2.85/2.95|3.14/3.22/3.38|
|pg18|100000|47.5/49.3/46|61.4/61.1/57.9|2/4/4|2.52/2.93/2.81|3.21/3.39/3.37|

### しおりの保存・再開・解除

|DB|件数|位置|保存|解除|読取|原文|再開DOM|再開描画|
|---|---:|---:|---:|---:|---:|---:|---:|---:|
|sqlite|1000|最新|0.27/0.15/0.13|0.38/0.38/0.38|2.4/2.4/2.3|3.6/4/4.2|10.3/11.4/10.9|39.8/40/39.8|
|sqlite|1000|中央|0.16/0.12/0.14|0.39/0.35/0.37|2.2/2.3/2.5|3.6/3.8/3.9|10.8/10.9/10.8|40/40/40|
|sqlite|1000|最古|0.14/0.2/0.13|0.37/0.34/0.4|2.2/2.3/2.3|2.3/2.5/2.6|7.5/7.7/8.7|26.8/26/26.1|
|sqlite|100000|最新|0.19/0.31/0.12|0.39/0.51/0.36|2.4/2.8/2.3|3.8/4.6/3.8|11/11.9/10.5|39.8/40/39|
|sqlite|100000|中央|0.16/0.24/0.13|0.41/0.41/0.41|2.3/2.3/2.4|4/4.8/4.2|10.3/12.5/10.8|39.8/40.3/39.1|
|sqlite|100000|最古|0.15/0.12/0.13|0.39/0.33/0.36|2.5/2.2/2.2|2.3/2.3/2.4|8.3/7.8/8.2|26/25.7/39.8|
|pg16|1000|最新|5.61/5.04/4.91|5.91/5.5/10.74|29.4/23.7/37.1|40.1/30.3/42.9|68.2/57.3/82.5|94.9/66.4/97.9|
|pg16|1000|中央|4.37/5.23/6.27|8.35/6.34/11.95|34.5/38.1/29.3|38.4/36/44.6|73.2/69.6/71.7|88.3/93.4/90.7|
|pg16|1000|最古|5.47/4.53/9.66|6.61/7.34/8.1|40.6/22.2/32.5|30.7/24.2/31.2|73.4/46.2/59.3|91.9/65.3/84.6|
|pg16|100000|最新|5.7/3.79/7.18|5.98/6.71/8.34|27.6/21/28.3|33.3/25.3/32.9|61.4/47.9/62.5|85.1/65.9/83.7|
|pg16|100000|中央|4.99/3.99/4.79|6.35/5.71/6.29|39.8/17.5/25.1|38.5/31.4/37|82/47.8/57|95.5/65.5/66.4|
|pg16|100000|最古|6.89/3.54/5.31|6.67/5.81/7.85|24.7/15.6/25|26.8/17.8/26.2|51.9/60.6/46.6|66.1/66.3/66.5|
|pg18|1000|最新|4.42/5.61/7.45|4.06/7.57/7.37|20.6/17.2/29.7|24.6/26.8/42.8|47.2/44.9/70.5|66.6/66.6/95|
|pg18|1000|中央|3.7/3.52/5.9|4.15/4.25/6.21|17.4/19.3/21|23.3/25.5/32.3|43.8/48.7/54.9|66.6/66.5/65.6|
|pg18|1000|最古|3.95/3.75/4.9|4.67/5.2/7.08|18.1/22.9/23.1|20.1/19/25.5|39.6/41.5/49.8|66/66.7/66|
|pg18|100000|最新|5.07/4.37/5.13|9.07/6.57/6.54|29.9/22.5/19.5|30.4/31.5/26.4|58.7/57.1/49.4|66.4/66.4/65.3|
|pg18|100000|中央|5.12/3.92/5.76|4.51/5.13/5.6|22.1/20.5/20.9|28.9/31.5/31.3|52.2/54.1/55.1|66.9/66/65.9|
|pg18|100000|最古|3.58/4.02/5.2|4.49/8.56/4.17|21/24.3/19.7|26.8/22.4/24.3|48.7/46.4/42.6|66.2/65.9/66.3|

### 超過値と順序を変えた再測定

**PG16 の50接続書き込み**では初回の RC が2巡、0.5.1 が1巡で50 msを超過した。失敗値も含めた結果を示す。契約試験、履歴データ投入やブラウザ操作と DB を共有していたため、同一 DB 上の他試験終了後に 0.5.1→GA→RC、GA→RC→0.5.1、RC→0.5.1→GA の順で3巡再測定した。別コンテナで動く契約試験とはホストを共有した。

|構成|初回3巡|初回中央値|DB 分離後3巡|分離後中央値|
|---|---|---:|---|---:|
|0.5.0-rc.1|43.16 / 53.10 / 50.69|50.69|16.59 / 15.24 / 14.88|15.24|
|0.5.0|44.63 / 42.34 / 44.09|44.09|17.80 / 18.03 / 15.77|17.80|
|0.5.1|40.82 / 43.86 / 50.39|43.86|16.93 / 16.42 / 16.35|16.42|

分離後は全9巡が上限内。0.5.1 は RC 比 +1.18 ms、GA 比 −1.38 ms。3構成で共通に低下し、書き込み経路にコード差はない。並行負荷の影響と整合する。混雑時にも必ず50 msを下回ることは保証できない。

**履歴の追加計測**では、同じ DB で他の試験が終わってから 0.5.1 → GA → RC の順に各1巡を追加した。表記は同じ RC / GA / 0.5.1。下表はこの確認巡のみ。しおり解除は3位置の p95 の最大値。初回3巡の中央値と混ぜていない。

|DB|件数|中央|24h|復帰描画|Layout ms|最新の再開描画|しおり解除の最大値|
|---|---:|---:|---:|---:|---:|---:|---:|
|sqlite|1000|15.10/15.50/16.90|5.60/4.80/4.60|35.50/36.50/44.10|2.43/2.65/2.59|40.00/40.10/40.00|0.35/0.35/0.36|
|sqlite|100000|15.10/15.20/16.80|18.70/19.30/20.00|47.20/36.00/42.50|2.52/2.63/2.67|40.30/40.10/40.10|0.48/0.51/0.38|
|pg16|1000|28.10/28.40/29.30|12.90/14.40/14.00|52.60/50.60/52.10|2.28/2.60/2.63|54.70/53.10/53.10|3.53/3.01/3.80|
|pg16|100000|25.80/27.00/28.20|38.80/47.30/41.00|42.20/48.60/49.40|2.41/2.62/2.59|53.00/52.40/52.40|2.89/9.98/3.81|
|pg18|1000|28.80/29.20/31.00|13.60/13.50/14.40|42.70/51.90/60.40|2.33/2.68/2.54|52.80/53.90/53.80|3.71/3.85/3.68|
|pg18|100000|30.00/30.30/32.20|30.60/28.40/31.40|51.50/49.00/49.60|2.42/2.68/2.58|52.80/53.10/55.00|3.39/4.14/4.12|

- 0.5.1 の初回3巡の中央値で、表示済みは最大0.30 ms、直接移動56.8 ms、後続58.4 ms、集計81.2 ms、再認可付き移動37.8 ms。しおりは保存9.66 ms、解除11.95 ms、読取37.1 ms、原文44.6 ms、再開から描画まで97.9 ms、集計からの復帰描画74.7 msが各最大値。50接続以外の指定上限は各巡でも満たした。
- PG18・10万件の24時間集計で GA 比 +26.9 ms が追加計測では +3.0 ms に縮小した。PG18・千件の最新しおり再開描画も 66.6 → 95.0 ms が 53.9 → 53.8 ms になった。負荷と順序に敏感な差で、同じ規模の悪化は再現しなかった。一方、中央への移動は追加計測でも複数条件で GA より1〜2 ms程度長く、単一の原因は確定していない。
- 復帰のレイアウトは RC の2回から GA と 0.5.1 の4回に増加。Prood の強制読み取りを外しても、SDK が復帰中の同期再描画前後に位置を確認するため、GA に比べて回数が減るわけではない。初回3巡のレイアウト時間は 0.5.1 で最大3.03 ms。追加計測では PG18・千件の復帰描画が GA より8.5 ms長い一方、同条件のレイアウト時間は0.14 ms短い。2フレーム待ちの計測はフレーム境界の影響も受ける。通信増加や一律の描画遅延は確認しなかった。

## 切戻しと再適用

`scripts/verify-timelinekit-rollback.mjs` で4段階を通して同じ DB、ワークスペース、タスク、投稿者・閲覧者を用いた。経路ごとに新しい検証用 DB ファイルまたはスキーマを作成。終了時に専用の PostgreSQL コンテナ3台で検証用スキーマの残存がないことを確認し、コンテナと匿名ボリュームを削除した。古いアプリへ戻すときに DB を巻き戻さない。C の基点は Prood `e7718b74e372eee256c2c31838ee380d29a54390`。

|経路|実行順|実スキーマ|SQLite|PG16|PG18|各段階で照合した JS 応答数|
|---|---|---|---|---|---|---|
|A|RC → 0.5.1 → RC → 0.5.1|59 → 59 → 59 → 59|成功|成功|成功|132 / 133 / 135 / 135|
|B|GA → 0.5.1 → GA → 0.5.1|59 → 59 → 59 → 59|成功|成功|成功|132 / 133 / 135 / 135|
|C|0.4.0 → 0.5.1 → 0.4.0 → 0.5.1|58 → 59 → 59 → 59|成功|成功|成功|132 / 133 / 132 / 135|

- 36段階すべてで、バージョン、依存実体、ビルド入力、配信 JS の SHA-256、適用済みスキーマを検証。各段階で投稿後に再読込し、双方の画面に各投稿が1回ずつ計1 → 2 → 3 → 4件。閲覧者の POST・PATCH は毎回403。閲覧者に投稿・編集 UI なし。
- 初期は機能オフでしおり専用通信なし。初回適用時に GET＋PUT で保存し、A・B は旧版でも GET で再開。C の切戻し段階では通信ゼロのまま DB の保存行を直接確認。全経路で再適用時に GET で再開でき、保存者の対象 ID、原文の版、revision 1 を維持。別利用者は revision 0、対象なし。件数は画面からの通信で、検証用の独立した API 照会を除く。再適用後に集計から直接移動、後続取得、復帰、モード、下書き、キーボードフォーカスを確認した。
- 実際に戻す場合は、対象版に対応する依存定義・ロック・Web と API を一組で再ビルドして切り替える。v59 を維持したまま必要に応じて履歴機能をオフにし、再適用後に保存者と閲覧者の両方で確認する。本試験では隔離環境以外を切り替えていない。

## 独立レビューと判断

実装後に差分から離れ、配布アーカイブ、SDK の navigation / view、Prood のホスト、API、永続化、配信履歴を読み直した。別担当者による承認は含まない。

|観点|結果と対応|
|---|---|
|SDK とホストの責務|移動支援オンの復帰補正は SDK に一任。オフでの808.48 pxのずれは、表示が確定してから位置合わせできるよう Prood で順序を修正。失敗時に先走って表示を変更しない。フラグ両値で6フレーム、選択範囲・手動操作を試験。|
|通信失敗と再試行|復帰の最初の要求を中断すると、再試行に成功してもエラーが読み上げ領域に残ることを修正前の WebKit と Chrome で確認。復帰開始時に過去の通知を消す。失敗時のタブ、再試行後の通知・フォーカスと不要なモジュール取得がないことを回帰試験に追加。|
|競合・遅延応答|履歴のリセットと AbortSignal、アクセス世代、一覧世代、購読解除を確認。SDK の補正は手動スクロールや別のフォーカスを尊重する。ホストによる二重補正は追加していない。|
|認可・分離|`collaboration-use-cases.ts` の taskTimelineBookmark は毎回タスクの読取権と本人を確認し、変更時は書込権・accessVersion を照合。`repositories/collaboration.ts` はワークスペース・タスク・利用者別に更新前の版を条件として更新。応答喪失の再試行は同じ操作・版・内容のみ。削除済み原文は対象を返さず、履歴・集計から note.* を除く。閲覧者変更や失権時の旧表示・下書き・しおり UI の破棄、閲覧専用化後の変更拒否を確認。|
|再現と試験の精度|機能オフの 0.5.x は非表示のコンテナが残るため、存在数だけで判定すると誤検知した。非表示、専用 JS と API の通信ゼロを検証し、0.4.0 は要素自体がないことも検証。旧版の再構成手順は 0.5.0 のソースコメントも復元し、退避版との Web 出力一致を確認。|

## 判定と制約

**PR 作成可。今回の変更範囲ではマージ可**。配布物、復帰位置、権限、切戻し、通信回数、再測定を含む性能・サイズ基準を確認した。残るリスクは検索なし初回再開の余裕84 B、並行負荷時の書き込み超過、計測順で変動する描画時間。初回再開の4 KiB 上限を今後も実配信で監視する。今回の試験はローカルの実ブラウザと隔離 DB に限る。WebKit は Playwright 版で、実機 Safari は未実施。リポジトリ全体の無関係な E2E や本番負荷、リモート CI の判定は含まない。コミット、Push、PR 作成、マージ、本番反映は行っていない。

## 再現手順

Python 3、Bash、Git、GitHub CLI、pnpm、Docker、Chrome、Playwright の各エンジンを使用する。依存キャッシュを用意し、本変更を含む Prood のクリーンな専用ディレクトリから実行する。認証済みの GitHub CLI で Release を取得できること。検証中は既存の DB 接続先を使わない。

```bash
set -euo pipefail
unset DATABASE_URL
export CURRENT="$PWD"
LAB="$(mktemp -d)"
RC="$LAB/rc"
PREV="$LAB/old"
GA="$LAB/ga"
mkdir "$RC" "$PREV" "$GA" "$LAB/release"
base=af21f132dc97d723426c372c9c3bbb73209b66f3
old=e7718b74e372eee256c2c31838ee380d29a54390
git archive "$base" | tar -x -C "$RC"
git archive "$base" | tar -x -C "$GA"
git archive "$old" | tar -x -C "$PREV"
gh release download v0.5.1 -R TommyKammy/TimelineKit -D "$LAB/release" \
  -p SHA256SUMS -p timelinekit-core-0.5.1.tgz -p timelinekit-element-0.5.1.tgz
git clone --depth 1 -b v0.5.1 https://github.com/TommyKammy/TimelineKit.git "$LAB/upstream"
test "$(git -C "$LAB/upstream" rev-parse HEAD)" = 4f3e1981aa61fb4522462a0e99b44860e8bb704e
cmp "$LAB/release/SHA256SUMS" "$LAB/upstream/docs/measurements/v0.5.1.sha256"
(cd "$LAB/release" && grep -E 'timelinekit-(core|element)-' SHA256SUMS | shasum -a 256 -c -)
for name in core element; do
  file=timelinekit-$name-0.5.1.tgz
  cmp "$LAB/release/$file" "packages/vendor/$file"
  mkdir "$LAB/$name"
  tar -xzf "$LAB/release/$file" -C "$LAB/$name"
  cmp "$LAB/upstream/LICENSE" "$LAB/$name/package/LICENSE"
done
# 未コミットだった 0.5.0 ＋ 回避策を一時ディレクトリだけに再構成
cp packages/vendor/timelinekit-*-0.5.0.tgz "$GA/packages/vendor/"
python3 - "$GA" <<'PY'
import hashlib,json,sys
from pathlib import Path
ga=Path(sys.argv[1])
for sub in ['.', 'packages/application','packages/contracts','packages/features/task-timeline']:
    p=ga/sub/'package.json'
    p.write_text(p.read_text().replace('0.5.0-rc.1.tgz','0.5.0.tgz'))
p=ga/'packages/vendor/timelinekit-UPSTREAM.json'
m=json.loads(p.read_text())
m.update(commit='557e2acb9a21232f385d47cb679f8e3258607224',syncedAt='2026-12-17',
         sourceState='Official v0.5.0 release assets verified against SHA256SUMS.',
         release='https://github.com/TommyKammy/TimelineKit/releases/tag/v0.5.0')
for pkg in m['packages']:
    file=p.parent/pkg['tarball'].replace('-rc.1','')
    pkg.update(version='0.5.0',tarball=file.name,bytes=file.stat().st_size,
               sha256=hashlib.sha256(file.read_bytes()).hexdigest())
p.write_text(json.dumps(m,indent=2)+'\n')
p=ga/'packages/features/task-timeline/browser/index.ts'
line='    timelineEl.dictionary = buildDictionary(currentLocale, value);'
notes="    // On return, WebKit can anchor to the toolbar instead of the restored row\n    // if it batches the filter resize, row replacement and removal of Back.\n    // Settle layout on either side of the dictionary's synchronous remount."
flush='    if (originComments !== undefined) void toolbar.offsetHeight;'
assert p.read_text().count(line)==1
p.write_text(p.read_text().replace(line,'\n'.join([notes,flush,line,flush])))
PY
(cd "$GA" && pnpm install --offline --lockfile-only)
for dir in "$RC" "$GA"; do
  cp tests/e2e/tk-m4-comparison.spec.ts "$dir/tests/e2e/"
done
cp tests/e2e/timelinekit-navigation.spec.ts "$PREV/tests/e2e/"
for dir in "$CURRENT" "$PREV" "$RC" "$GA"; do
  (cd "$dir" && pnpm install --offline --frozen-lockfile && pnpm build)
done
for name in core element; do
  diff -qr "$LAB/$name/package" "packages/features/task-timeline/node_modules/@timelinekit/$name"
done
pnpm clean
pnpm install --offline --frozen-lockfile
npm_config_offline=true pnpm build
pnpm typecheck
pnpm check:boundaries
pnpm test:unit
pnpm measure:shell
git diff --check
```

実 Chrome の試験で全ファイルに同一のブラウザ設定を適用するため、一時設定を使う。PostgreSQL はループバックの動的ポートで起動する。下記のコンテナ ID はこの手順で起動したものに限る。

```bash
cat > "$LAB/chrome.mjs" <<'JS'
export default {
  testDir: process.cwd() + "/tests/e2e", timeout: 180000, expect: { timeout: 15000 },
  workers: 1, retries: 0, use: { browserName: "chromium", channel: "chrome",
    headless: true, viewport: { width: 1440, height: 900 } }
};
JS
chrome() { pnpm exec playwright test -c "$LAB/chrome.mjs" --reporter=list "$@"; }
benchmark() {
  (cd "$1"
   export PROOD_TIMELINE_BENCH=1 PROOD_TIMELINE_HISTORY=1
   export PROOD_TIMELINE_NAVIGATION=1 PROOD_TIMELINE_BOOKMARK=1
   pnpm exec playwright test tk-m4-comparison -g "$2" --timeout 360000 --reporter=list)
}
export PROOD_TEST_DB=sqlite
for engine in chromium firefox webkit; do
  PROOD_TIMELINE_M4_WEB="$PREV/apps/web/dist" pnpm exec playwright test --browser="$engine" \
    timelinekit-navigation stage35-task-timeline phase8.spec stage5c-47-deferred-ui \
    -g 'timelinekit-navigation|stage35-task-timeline|mention autocomplete|comment search|search opens' --reporter=list
done
pnpm exec playwright test --browser=webkit timelinekit-navigation --repeat-each=3 \
  -g 'a failed return|visible row offset|return alignment' --reporter=list
for db in sqlite 16 18; do
  (
    if [ "$db" != sqlite ]; then
      pw="$(openssl rand -hex 16)"
      id="$(docker run --rm -d -p 127.0.0.1::5432 -e POSTGRES_DB=prood_test \
        -e POSTGRES_PASSWORD="$pw" "postgres:$db-alpine")"
      trap 'docker stop "$id" >/dev/null' EXIT
      port="$(docker port "$id" 5432/tcp | cut -d: -f2)"
      export PROOD_TEST_DB=postgres DATABASE_URL="postgresql://postgres:$pw@127.0.0.1:$port/prood_test"
      until docker exec "$id" pg_isready -h 127.0.0.1 -U postgres -d prood_test; do sleep 1; done
      docker exec "$id" postgres --version
    fi
    workers=4
    if [ "$db" = 16 ]; then workers=3; fi
    pnpm exec vitest run --project db-contracts --maxWorkers="$workers"
    PROOD_TIMELINE_M4_WEB="$PREV/apps/web/dist" chrome timelinekit-navigation phase8.spec \
      stage35-task-timeline stage5c-47-deferred-ui
    (cd "$PREV" && PROOD_TIMELINE_M4_WEB="$CURRENT/apps/web/dist" \
      chrome timelinekit-navigation -g 'mixed v0.4 and v0.5')
    for prior in "$RC" "$GA" "$PREV"; do
      node scripts/verify-timelinekit-rollback.mjs "$prior" "$PROOD_TEST_DB"
    done
    for dir in "$RC" "$GA" "$CURRENT"; do benchmark "$dir" distribution; done
    for round in 1 2 3; do
      order=("$RC" "$GA" "$CURRENT")
      if [ "$round" = 2 ]; then order=("$GA" "$CURRENT" "$RC"); fi
      if [ "$round" = 3 ]; then order=("$CURRENT" "$RC" "$GA"); fi
      for dir in "${order[@]}"; do
        (cd "$dir" && pnpm exec vitest run --project db-sla)
        benchmark "$dir" indexed
      done
    done
    # 他の試験が同じ DB を使っていない状態での確認
    if [ "$db" = 16 ]; then
      for round in 4 5 6; do
        order=("$CURRENT" "$GA" "$RC")
        if [ "$round" = 5 ]; then order=("$GA" "$RC" "$CURRENT"); fi
        if [ "$round" = 6 ]; then order=("$RC" "$CURRENT" "$GA"); fi
        for dir in "${order[@]}"; do (cd "$dir" && pnpm exec vitest run --project db-sla); done
      done
    fi
    for dir in "$CURRENT" "$GA" "$RC"; do benchmark "$dir" indexed; done
  ) 2>&1 | tee "$LAB/$db.log"
done
```

`TKMEASURE` は各段階の `jsGzip + cssGzip`、`brotli`、`requests` と受信ハッシュを出力する。`M4BENCH.results` は表の移動・集計の列順。`TKBOOK.metrics` は最新・中央・最古の順で、各要素に保存、解除、読取、原文、DOM、描画の p95 がある。`TKRETURN` は復帰の DOM、描画、レイアウト回数・時間、スタイル再計算時間を出力する。CSV は同じ DB・版・件数の第1〜3巡を使い、各列の中央の値を採る。件数の空欄は追加の SSE 試験のみ、write50 の空欄は追加の履歴計測のみ。ログを保管後、今回専用の `$LAB` のみ削除する。
