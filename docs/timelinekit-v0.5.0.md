# TimelineKit 0.5.0 正式版の導入と検証

2026年12月17日。基準は [Prood #107](https://github.com/TommyKammy/Prood/pull/107) を取り込んだ `af21f132dc97d723426c372c9c3bbb73209b66f3`。同じソースで **RC、正式配布物への交換のみ、WebKit 対応を含む最終版** を区別した。比較対象の RC は `0.5.0-rc.1`。本番への適用は行っていない。

## 配布物と依存関係

[GitHub Release](https://github.com/TommyKammy/TimelineKit/releases/tag/v0.5.0) の公開済み正式版から直接取得した。注釈付きタグ `v0.5.0^{}`、Release の target、タグから取得したソースの HEAD はいずれも `557e2acb9a21232f385d47cb679f8e3258607224`。[SHA256SUMS](https://github.com/TommyKammy/TimelineKit/releases/download/v0.5.0/SHA256SUMS) 自体の SHA-256 は `4e69d7499f010120d6e1fb34a10063372649420bf54742d34120982e9b20b84b` で、[固定コミットの一覧](https://github.com/TommyKammy/TimelineKit/blob/557e2acb9a21232f385d47cb679f8e3258607224/docs/measurements/v0.5.0.sha256) とバイト単位で一致した。

| 配布物 | B | SHA-256 実測 | 公式・依頼の固定値 |
|---|---:|---|---|
| timelinekit-core-0.5.0.tgz | 143,312 | `69b6f4041a43a56ded503aceec636a9caf7720c1c6457ec2c2fa97ad513d62ab` | 一致 |
| timelinekit-element-0.5.0.tgz | 100,554 | `40dc2514f35cb85b7dd7d36cc1b75b5dcb71f38f4fb7a08eb5d7b312ecd8125a` | 一致 |

RC は[前回の記録](timelinekit-v05-m5-3.md)にある SHA-256 も確認した。core 117、element 78 の計195ファイルでパス集合は同一。違いは両 manifest の version と element の core 完全一致指定のみ。版文字列を揃えると全バイトが一致した。上流の[全278ファイルの検証](https://github.com/TommyKammy/TimelineKit/blob/v0.5.0/docs/measurements/v0.5-m5-4.md)のうち、Prood で使わない Nobita アダプター83ファイルは今回の比較対象外。

両パッケージは MIT。各 LICENSE は固定コミットのルート LICENSE と同一。インストール後の全ファイルも配布物と照合した。ルート、application、contracts、task-timeline、element の core は同じ実パスを参照し、lockfile の SHA-512 と exports の実在も確認。core に外部依存はなく、element の実行時依存は core のみ。旧版のアーカイブを保持し、独自パッチ、新規ランタイム依存、スキーマ変更はない。`PROOD_TIMELINE_NAVIGATION` と `PROOD_TIMELINE_BOOKMARK` は引き続き明示的な `1` で有効、既定オフ。PROOD_TIMELINE_NEWER と PROOD_TIMELINE_SUMMARY の既定値も維持した。

## 変更ファイル

- `packages/vendor/timelinekit-core-0.5.0.tgz`、`packages/vendor/timelinekit-element-0.5.0.tgz`、`packages/vendor/timelinekit-UPSTREAM.json` に正式配布物と出所を固定。
- `package.json` の直接依存と `pnpm.overrides`、`packages/application/package.json`、`packages/contracts/package.json`、`packages/features/task-timeline/package.json`、`pnpm-lock.yaml` の参照を統一。
- `packages/features/task-timeline/browser/index.ts` で履歴から戻る際の WebKit の位置ずれを修正。
- `tests/e2e/timelinekit-navigation.spec.ts`、`tests/e2e/stage35-task-timeline.spec.ts`、`tests/e2e/stage5c-47-deferred-ui.spec.ts` で復帰、再認可、削除、IME、ブラウザ別のキーボードと CSP 検証を補強。
- `tests/e2e/tk-m4-comparison.spec.ts` で別ページの同一 URL も含めて配信レスポンスを照合し、描画までの時間を追加。`scripts/verify-timelinekit-rollback.mjs` は RC 経路、保存行、配信 JS とライセンスを検査。
- `docs/project-profile.md`、`docs/adr-0005-stage35-timelinekit-task-timeline.md` に現行版の参照を追加。本書 `docs/timelinekit-v0.5.0.md` と[各巡の p95](timelinekit-v0.5.0-p95.csv)に結果を記録。

## 回帰試験

macOS arm64、Node.js 26.13.0（zlib 1.2.12）、pnpm 10.34.9、Playwright 1.65.1、実 Chrome 159.0.8154.59。専用ディレクトリで frozen-lockfile による新規導入、ビルド、clean 後のオフライン導入と再ビルド、型検査、境界検査、単体68ファイル667件、`git diff --check` に成功。隔離ビルドと作業ツリーで `apps/web/dist` の全ファイルが一致した。

| DB | 契約（成功 / 除外） | 実 Chrome | 旧 API ＋ 新 Web の別実行 |
|---|---:|---:|---:|
| SQLite | 458 / 4 | 34 | 1 |
| PostgreSQL 16.13 | 461 / 0 | 34 | 1 |
| PostgreSQL 18.7 | 461 / 0 | 34 | 1 |

DB 契約は各65ファイル。SQLite の4件は PostgreSQL 専用。Chrome の34件には旧 Web ＋ 新 API を含む。SQLite で Chromium 159、Firefox 159、WebKit 27.2 も各28件成功。各ブラウザで対象外の v0.3 と v0.4 の混在専用試験1件をスキップ。Firefox と WebKit で復帰・しおり・投稿編集の3件を各3回追加実行し、各9件成功した。

- しおりは他者のコメントに保存し、再読込、再開、置換、解除、編集後の通知を確認。削除後は読取結果から ID が消え、原文照会も発生しない。競合する別タブの更新が古い解除操作で失われず、応答だけを破棄した PUT の再試行は同じ本文と操作 ID を使用した。
- member から viewer への変更後は読取専用となり、無効化で内容と操作を破棄した。再有効化と再ログイン後は、閲覧者として元のしおりに再開でき、保存ボタンは出ない。権限世代の不一致では下書きも破棄した。
- 検索の直接移動、最近の変更、後続ページ、手動タブ変更、復帰、通信断と再試行、集計と動的 import の遅延を確認した。狭幅でのモード・選択範囲・フォーカスに加え、復帰後の行位置の差が 2 CSS px 未満であることを検査。「最新を表示」後は最新本文の全体がビューポート内で、中央のヒットテストも本文に到達した。
- 投稿、編集、削除、バージョン競合、メンションの通知と取り消し、キーボード、フォーカスリング、WCAG AA コントラスト、strict CSP と Chrome の Trusted Types 強制を検査。IME は composition と input イベントで未確定文字列、選択範囲、候補抑止、誤送信防止を再現した。OS の日本語入力ソフト自体の手動試験は含まない。
- 機能無効時と v0.4 Web ＋ v0.5 API、その逆の混在で基本操作を確認。混在時のしおり通信、しおり・移動支援の専用 JS は0件。DB 契約では非公開メモ由来の `note.*` を履歴・件数・移動先から除き、タスクへのアクセス喪失後に再照会できないことを確認した。

## 配布サイズ

各列は **RC → 配布物交換のみ → 最終版**。各構成で SQLite、PostgreSQL 16、18 ごとに Chrome の新規コンテキストで4回ずつ、計36回測定。各構成内の12回でサイズ、リクエスト数、ハッシュ集合は同一。リクエスト数は JS・CSS のみ。圧縮値は受信した内容に一致するビルドファイルを Node.js の既定設定で個別に再圧縮した合計で、HTTP ヘッダーは含まない。

| 段階 | gzip B | Brotli B | リクエスト数（全構成共通） |
|---|---:|---:|---:|
| 匿名 | 140,520 → 140,522 → 140,523 | 119,216 → 119,278 → 119,199 | 32 |
| 一覧 | 198,486 → 198,488 → 198,489 | 170,646 → 170,708 → 170,629 | 42 |
| 検索 | 203,904 → 203,906 → 203,907 | 175,536 → 175,598 → 175,519 | 44 |
| コメント | 277,922 → 277,929 → 277,943 | 240,229 → 240,291 → 240,227 | 49 |
| 集計後 | 280,619 → 280,626 → 280,640 | 242,598 → 242,653 → 242,589 | 50 |
| しおり操作後 | 283,276 → 283,283 → 283,297 | 244,882 → 244,959 → 244,895 | 51 |
| 検索なし初回再開の追加分 | 3,895 → 3,897 → 3,897 | 3,410 → 3,440 → 3,440 | 2 |

- 最終版の集計追加は 2,697 B（残り 1,399 B）、検索経由のしおりは 2,657 B（残り 1,439 B）。別経路の初回再開は移動支援を含め **3,897 B、残り199 B**。いずれも gzip 上限 4,096 B 以内。
- 毎回54パスの JS・CSS を検査し、同じパスを別ページで取得した場合も全レスポンスの SHA-256 が一致。匿名・一覧・検索入力まで任意モジュールの読込なし。集計展開前の集計 JS・API と、しおり操作前のしおり JS・API は0件。検索を使わない場合の移動支援も再開まで未取得。
- 基準コミットで RC と配布物交換のみの実測は、それぞれ提示値に一致。配布物だけの交換で gzip は +2〜7 B。Web 全93個の JS・CSS は参照先ファイル名のハッシュを正規化すると内容が一致した。Prood の WebKit 修正により匿名〜検索にさらに +1 B、コメント以降に +14 B。初回再開の追加分に変化はない。

## 性能比較

単位は ms。表の矢印は RC → 最終版。履歴は各条件で5回予熱、30回計測して昇順29番目を p95 とし、3巡の p95 の中央値を採用。1・3巡は RC が先、2巡は正式版が先。50接続は既存の DB SLA 試験に合わせて予熱10回、計測50回の48番目を各巡の p95 とした。計測はローカル環境で、DB ごとに別の専用環境を使用した。同じマシン上で別 DB の試験が並行した時間帯もある。DB 契約と SQLite・PG 16 の書込試験は表示修正前に実行した。修正はブラウザ側だけで、サーバー、application、contracts、永続化層のビルドは RC と最終版でバイト単位で一致した。

| SSE 50接続 | RC 3巡 | 正式版 3巡 | 書込 p95 中央値 |
|---|---|---|---|
| SQLite | 1.65 / 1.63 / 1.54 | 1.62 / 1.61 / 1.54 | 1.63→1.61 |
| PG 16 | 17.39 / 14.54 / 15.43 | 16.8 / 16.44 / 12.89 | 15.43→16.44 |
| PG 18 | 18.61 / 18.43 / 13.67 | 20.85 / 19.78 / 14.09 | 18.43→19.78 |

| DB | 件数 | 表示済み最新 | 直接・中央 | 直接・最古 | 後続・中央から | 後続・最古から | 24時間 | 7日 | 最古の再認可付き移動 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| SQLite | 1千 | 0.30→0.30 | 15.60→15.80 | 5.50→5.70 | 17.30→15.10 | 15.30→14.80 | 5.40→5.30 | 5.20→5.00 | 4.50→4.60 |
| SQLite | 10万 | 0.30→0.30 | 16.10→16.40 | 5.80→5.80 | 15.20→15.40 | 13.70→14.20 | 19.30→19.70 | 18.90→19.40 | 4.60→4.70 |
| PG 16 | 1千 | 0.30→0.30 | 28.10→25.90 | 15.40→14.50 | 24.90→25.60 | 23.70→21.60 | 10.80→11.00 | 10.70→10.40 | 12.30→11.80 |
| PG 16 | 10万 | 0.30→0.30 | 30.80→25.70 | 19.40→12.70 | 31.30→29.70 | 27.60→21.30 | 33.30→34.60 | 35.80→35.30 | 20.30→12.80 |
| PG 18 | 1千 | 0.30→0.30 | 28.10→30.60 | 16.30→15.60 | 28.60→28.80 | 24.30→25.90 | 12.10→14.00 | 12.80→12.90 | 16.80→14.90 |
| PG 18 | 10万 | 0.30→0.30 | 30.90→31.70 | 20.90→22.00 | 31.80→32.30 | 28.30→31.20 | 28.90→26.60 | 26.30→26.70 | 17.30→20.70 |

しおりの対象は最新、中央、最古の3か所。保存と解除は DB トランザクションを計測。読取と原文照会は Resource Timing、再開全体は操作開始から再開メッセージと対象行の DOM 反映まで。描画込みはその後2回目の requestAnimationFrame までの近似値で、画面への物理出力時刻は測っていない。CSV は各巡の値を ms 単位で小数第3位まで記載した。各指標を別々に集計したため、個別の p95 の和は総時間の p95 と一致しない。

| DB | 件数 | 位置 | 保存 | 解除 | 読取 | 原文再認可 | 再開全体（DOM） | 描画込み |
|---|---:|---|---:|---:|---:|---:|---:|---:|
| SQLite | 1千 | 最新 | 0.14→0.13 | 0.35→0.34 | 2.30→2.30 | 3.70→3.70 | 10.60→10.80 | 40.30→40.00 |
| SQLite | 1千 | 中央 | 0.12→0.13 | 0.33→0.37 | 2.10→2.40 | 3.50→3.70 | 10.50→11.00 | 40.30→40.20 |
| SQLite | 1千 | 最古 | 0.15→0.13 | 0.36→0.34 | 2.20→2.30 | 2.40→2.60 | 7.50→7.80 | 27.30→26.30 |
| SQLite | 10万 | 最新 | 0.13→0.13 | 0.34→0.39 | 2.30→2.20 | 3.80→3.90 | 10.50→10.80 | 40.40→40.10 |
| SQLite | 10万 | 中央 | 0.17→0.13 | 0.36→0.36 | 2.20→2.20 | 4.20→3.80 | 11.10→10.90 | 40.80→40.10 |
| SQLite | 10万 | 最古 | 0.14→0.12 | 0.35→0.35 | 2.10→2.30 | 2.30→2.40 | 7.50→7.80 | 26.50→26.20 |
| PG 16 | 1千 | 最新 | 1.53→1.34 | 1.89→2.57 | 9.60→9.50 | 14.00→12.10 | 25.80→23.80 | 53.80→54.10 |
| PG 16 | 1千 | 中央 | 1.61→1.45 | 1.92→2.25 | 9.70→9.00 | 12.00→12.50 | 24.60→23.60 | 53.20→53.30 |
| PG 16 | 1千 | 最古 | 1.80→1.55 | 2.12→2.14 | 9.80→8.60 | 11.30→8.60 | 24.20→19.70 | 55.10→41.30 |
| PG 16 | 10万 | 最新 | 1.56→1.51 | 2.26→2.35 | 16.10→9.10 | 19.70→14.40 | 40.00→24.50 | 55.30→54.50 |
| PG 16 | 10万 | 中央 | 1.67→2.36 | 1.91→2.47 | 15.10→11.10 | 19.00→14.30 | 38.10→28.70 | 54.20→52.70 |
| PG 16 | 10万 | 最古 | 1.65→1.83 | 2.13→2.37 | 15.00→9.50 | 15.40→9.90 | 32.00→20.70 | 57.10→41.10 |
| PG 18 | 1千 | 最新 | 2.34→2.01 | 2.86→2.66 | 11.20→11.70 | 15.20→15.50 | 29.00→29.40 | 54.60→53.80 |
| PG 18 | 1千 | 中央 | 1.90→1.96 | 2.42→2.57 | 10.30→11.80 | 15.80→15.30 | 29.00→29.90 | 54.60→53.80 |
| PG 18 | 1千 | 最古 | 1.76→2.01 | 2.92→2.59 | 10.90→12.60 | 12.50→12.90 | 24.70→28.60 | 54.70→55.50 |
| PG 18 | 10万 | 最新 | 1.65→2.01 | 2.39→2.60 | 15.00→15.70 | 17.00→20.40 | 33.90→40.60 | 54.90→65.80 |
| PG 18 | 10万 | 中央 | 1.42→2.03 | 2.51→2.84 | 13.00→16.20 | 15.90→21.70 | 31.30→41.10 | 55.00→65.80 |
| PG 18 | 10万 | 最古 | 1.89→1.95 | 2.63→3.21 | 14.80→19.10 | 12.60→21.40 | 29.60→41.30 | 56.60→55.30 |

全条件で基準を満たした。正式版の本測定3巡の p95 の最大値も、50接続の書込 20.85 ms、しおりの保存 4.56 ms・解除 5.79 ms で上限 50 ms 以内。表示済みの最新行は最大 0.30 ms で全回通信0件（上限 100 ms）。中央・最古への直接移動は最大 34.3 ms、後続取得 37.9 ms、24時間 35.1 ms、7日 43.6 ms。再開は毎回しおり読取1件＋原文再認可1件で最大 26.4 ms と 38.5 ms。いずれも取得ごとの上限 500 ms 以内。再開全体は DOM まで最大 68.1 ms、描画込み最大 77.7 ms。

### ばらつきの確認

- PG 16 の10万件・最新再開は正式版の2巡目に 68.1 ms まで延びた。同じ巡で読取 26.4 ms、原文 38.5 ms と両方が伸び、3巡の中央値は 24.5 ms。配布物だけを交換した先行比較では 27.6 → 40.4 ms だったが、最終構成の再比較では 40.0 → 24.5 ms と逆転した。
- PG 18 の10万件・中央再開は RC が 48.6 / 31.3 / 24.8 ms、正式版が 41.1 / 41.4 / 24.7 ms。中央値が 9.8 ms 増えた一方、3巡目はほぼ同値。読取と原文の両方に差があり、移動・集計が一律に遅くなる傾向はなかった。
- 両版で10万件の履歴に `task_comments_task_idx` と `timeline_comment_page` を使用した。少数行のしおりテーブルでは PostgreSQL が主キー検索または逐次走査を選択した。実行時の SDK、サーバー、クエリは同じ。ホスト修正は表示モードの復帰時に限定され、計測した再開中のリクエスト増加はない。

### 単独での追加測定

上の3巡と分けて、ほかの検証を止めて正式版を先に1巡ずつ測定した。SSE 50接続の p95 は PG 16 で RC 20.13 ms、正式版 27.59 ms、PG 18 で RC 26.80 ms、正式版 15.30 ms。PG 16 は本測定を含む4巡とも先に測った側が遅く、PG 18 は単独測定で大小が逆転した。いずれも 50 ms 以内。

PG 18 の10万件で同じ条件の再開を追加測定した。最新 / 中央 / 最古の順で、DOM まで RC 37.6 / 33.3 / 28.2 ms、正式版 22.0 / 23.7 / 19.7 ms。描画込みは RC 55.9 / 55.9 / 57.0 ms、正式版 48.4 / 53.4 / 41.4 ms。中央の読取は 13.4 → 9.7 ms、原文は 17.4 → 11.0 ms と取得時間の大小も逆転した。測定順と並行負荷の影響を個別に定量化はできないが、今回の版変更による一貫した悪化は再現しなかった。追加測定は本測定3巡の中央値には含めていない。

## 切戻し・再適用

各 DB で次の2経路をそれぞれ同じ DB・スキーマ・タスク・利用者で完走した。旧 Web・API はソースアーカイブから別々にビルドし、各段階で専用サーバーを再起動した。

| 経路 | 導入済みの実スキーマ | 再読込後のコメント数 | 閲覧者の投稿 | 段階ごとの JS 応答照合数 |
|---|---|---|---|---|
| 0.4.0 → 0.5.0 → 0.4.0 → 0.5.0 | 58 → 59 → 59 → 59 | 1 → 2 → 3 → 4 | 全段階 403 | 132 / 133 / 132 / 135 |
| RC → 0.5.0 → RC → 0.5.0 | 59 → 59 → 59 → 59 | 1 → 2 → 3 → 4 | 全段階 403 | 132 / 133 / 135 / 135 |

- 3 DB × 2経路 × 4段階の全24段階で、投稿者と閲覧者の双方から各本文を1件ずつ確認。消失・重複なし。起動時の適用済みマイグレーションと v59 の実テーブル、依存解決、両利用者が受信した JS の SHA-256 を検査した。
- 初回の正式版で最初の投稿に保存。旧正式版ではしおり専用通信0件。切戻し中も同じタスクとワークスペースの保存行、原文 ID、原文の版と revision 1 を確認した。RC に戻した段階と正式版再適用後は再開操作も成功した。閲覧者は revision 0 で保存先なし。
- 再適用後にキーボードで再開し、最初の投稿にフォーカス、復帰後に再開ボタンと下書きを確認。集計からの直接移動と後続取得で切戻し中の投稿まで到達し、コメント表示へ復帰した。

運用でしおり機能だけを止める場合は `PROOD_TIMELINE_BOOKMARK` を無効にする。版を戻す場合は Web と API を同時に、旧正式版なら `e7718b74e372eee256c2c31838ee380d29a54390`、RC なら `af21f132dc97d723426c372c9c3bbb73209b66f3` のビルドへ切り替える。**既存 DB は v59 のまま**使用し、テーブルの削除や v58 への復元は行わない。旧正式版ではしおりは使えない。再適用は本変更の Web と API を揃え、元の機能設定を戻し、読取権限、保存先と版、投稿履歴を再確認する。v58 から始めたのは使い捨ての新規 DB のみ。

## 独立観点での再レビュー

依存更新の差分だけでなく、利用側の実装、正式版ソース、テストの観測点、配信物を改めて照合した。以下は同じ作業者による別観点のレビュー。

1. **復帰位置のずれを修正**。WebKit で55件のコメントを用意し、最近の変更のボタンにフォーカスしたまま8行目を中央に置き、Enter で最古に移動して復帰した。RC と配布物交換直後の両方で再現。RC の追跡では行の上端が 406.75 px から一度 407.23 px に戻った後、1,215.23 px にずれた。Prood がフィルターを切り替え、辞書の設定で行を再生成し、復帰ボタンを隠す一連の処理が原因。辞書更新を外す対照実験、更新前後でレイアウトを確定する実験で切り分けた。ホストの `displayMode` で復帰元があるときだけ辞書変更の前後に高さを読み、行位置とフォーカスを検査する E2E を追加した。通常の描画、デザイン、TimelineKit 本体は変更していない。
2. **試験方法を修正**。macOS WebKit ではボタンを含む移動に Option+Tab を使用。しおり保存はキーボードで実行し、操作後もボタンにフォーカスが残ることを検証した。Playwright の WebKit 撮影準備は `body {}` を含む style を挿入し、共有ページの終了時に CSP 違反を起こした。撮影の有無で再現を比較し、この共有ページを使う試験の WebKit 自動撮影だけを無効化。CSP ヘッダーや違反の判定は変更していない。
3. **権限・競合**。`packages/application/src/work/collaboration-use-cases.ts` でタスクの閲覧権限、書込権限、accessVersion と原文の版を確認。`packages/persistence/common/src/repositories/collaboration.ts` で workspace、task、認証済み本人をキーに照合し、競合時は版と操作 ID を検査する。削除と失権、他者・他タスク、旧応答の破棄、同じ PUT の再送を契約と E2E で突き合わせた。集計 SQL と履歴側で `note.*` を除外している。
4. **配信と切戻し**。従来は同 URL の別ページの応答が一部照合対象外で、切戻しスクリプトも旧版を v0.4 に限定していた。各ページの応答照合、RC 経路、旧版稼働時の DB 行検査を追加した。配布物とインストール済みファイルの差異や二重解決はない。

## 残る注意点と判定

**マージ可能**。今回の範囲に未解決の機能不具合や上流への修正依頼はない。再開に使える追加 JS 予算は残り199 B。今後も検索を通らない経路を個別に検査する。時間はこの環境での観測値で、本番のネットワークや端末での保証値ではない。

Firefox の SQLite 試験で、SSE のセッション再確認がテスト DB の終了と重なり、Better Auth が `driver has already been destroyed` を1回記録した。ブラウザの検査は成功し、同じ重点3件を3回繰り返しても再現しなかった。試験用サーバー終了時の観測として記録し、今回の更新では共通の終了処理を変更していない。

## 再現手順

Bash、Git、GitHub CLI、pnpm、Docker、Chrome、Playwright の各エンジンを使用する。依存キャッシュを用意し、本変更を含む Prood のクリーンな専用ディレクトリから実行する。認証済みの GitHub CLI で Release を取得できること。検証中は既存の DB 接続先を使わない。

```bash
set -euo pipefail
unset DATABASE_URL
export CURRENT="$PWD"
LAB="$(mktemp -d)"
RC="$LAB/rc"
PREV="$LAB/old"
ONLY="$LAB/only"
mkdir "$RC" "$PREV" "$ONLY" "$LAB/release"
base=af21f132dc97d723426c372c9c3bbb73209b66f3
old=e7718b74e372eee256c2c31838ee380d29a54390
git archive "$base" | tar -x -C "$RC"
git archive "$base" | tar -x -C "$ONLY"
git archive "$old" | tar -x -C "$PREV"
gh release download v0.5.0 -R TommyKammy/TimelineKit -D "$LAB/release" \
  -p SHA256SUMS -p timelinekit-core-0.5.0.tgz -p timelinekit-element-0.5.0.tgz
git clone --depth 1 -b v0.5.0 https://github.com/TommyKammy/TimelineKit.git "$LAB/upstream"
test "$(git -C "$LAB/upstream" rev-parse HEAD)" = 557e2acb9a21232f385d47cb679f8e3258607224
cmp "$LAB/release/SHA256SUMS" "$LAB/upstream/docs/measurements/v0.5.0.sha256"
(cd "$LAB/release" && grep -E 'timelinekit-(core|element)-' SHA256SUMS | shasum -a 256 -c -)
for name in core element; do
  file=timelinekit-$name-0.5.0.tgz
  cmp "$LAB/release/$file" "packages/vendor/$file"
  mkdir "$LAB/$name-rc" "$LAB/$name-ga"
  tar -xzf "$RC/packages/vendor/timelinekit-$name-0.5.0-rc.1.tgz" -C "$LAB/$name-rc"
  tar -xzf "$LAB/release/$file" -C "$LAB/$name-ga"
  cmp "$LAB/upstream/LICENSE" "$LAB/$name-ga/package/LICENSE"
  diff -ru -x package.json "$LAB/$name-rc" "$LAB/$name-ga"
  sed 's/0\.5\.0-rc\.1/0.5.0/g' "$LAB/$name-rc/package/package.json" |
    cmp - "$LAB/$name-ga/package/package.json"
done
for p in package.json packages/{application,contracts,features/task-timeline}/package.json \
  packages/vendor/timelinekit-UPSTREAM.json packages/vendor/timelinekit-*-0.5.0.tgz pnpm-lock.yaml; do
  cp "$p" "$ONLY/$p"
done
for dir in "$RC" "$ONLY"; do
  cp tests/e2e/tk-m4-comparison.spec.ts "$dir/tests/e2e/"
done
cp tests/e2e/timelinekit-navigation.spec.ts "$PREV/tests/e2e/"
for dir in "$CURRENT" "$PREV" "$RC" "$ONLY"; do
  (cd "$dir" && pnpm install --offline --frozen-lockfile && pnpm build)
done
pnpm clean
pnpm install --offline --frozen-lockfile
npm_config_offline=true pnpm build
pnpm typecheck
pnpm check:boundaries
pnpm test:unit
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
    pnpm exec vitest run --project db-contracts --maxWorkers=4
    PROOD_TIMELINE_M4_WEB="$PREV/apps/web/dist" chrome timelinekit-navigation phase8.spec \
      stage35-task-timeline stage5c-47-deferred-ui
    (cd "$PREV" && PROOD_TIMELINE_M4_WEB="$CURRENT/apps/web/dist" \
      chrome timelinekit-navigation -g 'mixed v0.4 and v0.5')
    for prior in "$PREV" "$RC"; do
      node scripts/verify-timelinekit-rollback.mjs "$prior" "$PROOD_TEST_DB"
    done
    for dir in "$RC" "$ONLY" "$CURRENT"; do benchmark "$dir" distribution; done
    for round in 1 2 3; do
      order=("$RC" "$CURRENT")
      if [ "$round" = 2 ]; then order=("$CURRENT" "$RC"); fi
      for dir in "${order[@]}"; do
        (cd "$dir" && pnpm exec vitest run --project db-sla)
        benchmark "$dir" indexed
      done
    done
    if [ "$db" != sqlite ]; then
      for dir in "$CURRENT" "$RC"; do
        (cd "$dir" && pnpm exec vitest run --project db-sla)
      done
    fi
    if [ "$db" = 18 ]; then
      for dir in "$CURRENT" "$RC"; do benchmark "$dir" indexed; done
    fi
  ) 2>&1 | tee "$LAB/$db.log"
done
```

`TKMEASURE` は各段階の `jsGzip + cssGzip`、`brotli`、`requests` と受信ハッシュを出力する。`M4BENCH.results` は表の移動・集計の列順。`TKBOOK.metrics` は最新・中央・最古の順で、各要素に保存、解除、読取、原文、DOM、描画の p95 がある。ログを保管後、今回専用の `$LAB` のみ削除する。
