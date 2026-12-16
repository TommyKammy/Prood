# TimelineKit 0.3.0-rc.1 の導入と切戻し

2026年12月16日。Prood `e13bab41f5efe6be26cd6784b69514293e11d30f`（TimelineKit `0.3.0-m4.2`）から core と element を更新した。固定したソース、配布物のサイズと SHA-256 は [UPSTREAM](../packages/vendor/timelinekit-UPSTREAM.json) に記録した。TimelineKit `5a525a7` の両パッケージにRCのバージョンを設定して再現した。ProodのDB定義とAPIに変更はない。

## 切替の原則

1. 旧版のサーバーと静的ファイル一式、対応する設定、DBバックアップを確保する。ユーザーの未送信の下書きがある場合は切替前に保存する。
2. 旧版とRCを別ディレクトリに構築する。更新時も切戻し時も、サーバーと対応するWeb配布物をセットで切り替える。ビルド済みのJSには依存が含まれるため、tarball だけを交換しても切り替わらない。
3. 切替後はページを開き直し、タスク詳細の既存投稿と新規投稿を確認する。不具合があれば旧版一式へ戻し、RCで保存したコメントの閲覧と投稿を再確認する。この2版の間ではDBを巻き戻さない。
4. データの不整合を検出した場合は書き込みを止め、DBを保全して原因を確認する。アプリの切戻しとDBバックアップからの復旧は別の作業として扱う。

## ローカルでの再現

Proodのルートで行う。Node.js 26.13.0、pnpm 10.34.9、ローカルのGoogle Chromeを使用した。依存がキャッシュ済みなら install に `--offline` を追加できる。PostgreSQLにはスキーマの作成と削除が可能な使い捨ての試験DBを用意し、その接続先を `DATABASE_URL` に設定する。

```sh
set -eu
previous=$(mktemp -d)
git archive e13bab41f5efe6be26cd6784b69514293e11d30f | tar -x -C "$previous"
(cd "$previous" && pnpm install --frozen-lockfile --ignore-scripts && pnpm build)
pnpm install --frozen-lockfile --ignore-scripts
pnpm build
pnpm check:boundaries
node scripts/verify-timelinekit-rollback.mjs "$previous" sqlite
node scripts/verify-timelinekit-rollback.mjs "$previous" postgres
```

[試験スクリプト](../scripts/verify-timelinekit-rollback.mjs)は各版の tarball、lockfile の integrity、インストール済みの版、Webビルドの入力を確認する。起動するのはループバック限定のサーバー。SQLiteでは一時ファイル、PostgreSQLではランダム名の専用スキーマを使い、試験の最後に破棄する。展開した旧版のディレクトリ `$previous` は再試験用に残る。

| 段階 | 配布版 | 起動時の既存投稿 | 操作 |
|---|---|---:|---|
| 1 | m4.2 | 0 | 管理者、タスクを作成して投稿 |
| 2 | rc.1 | 1 | 旧投稿の確認後に投稿 |
| 3 | m4.2 | 2 | RCでの投稿の確認後に投稿 |
| 4 | rc.1 | 3 | 全文の一致と重複なしを確認 |

各段階でサーバーを再起動し、新しいChromeのページでサインインする。タスク詳細で受信したJSのSHA-256を該当ビルドと照合する。開いたままの旧タブや異なる版の同時稼働はこの手順の対象外。

## RCの回帰確認

```sh
pnpm typecheck
pnpm test:unit
for db in sqlite postgres; do
  export PROOD_TEST_DB="$db"
  pnpm exec vitest run --project db-contracts --maxWorkers=4 --minWorkers=1
  pnpm exec vitest run --project db-sla
  pnpm exec playwright test phase8.spec stage35-task-timeline stage5c-47-deferred-ui --workers=1
  PROOD_TIMELINE_BENCH=1 pnpm exec playwright test tk-m4-comparison --grep 'indexed timeline' --workers=1
done
```

単体661件成功。SQLiteの契約455件成功・4件スキップ、PostgreSQL 17.12の契約458件成功。両DBでそれぞれ性能基準1件、ブラウザ11件、1,000件・10万件での直接移動に成功した。Chrome 159.0.8154.59 で切戻しと再適用を確認した。

切戻し試験は Node.js 22.23.5 でも両DBで成功した。macOS arm64 の 22.13.0 では旧版サーバーの起動時に SIGSEGV が発生し、同じ旧版の `better-sqlite3@13.2.0` だけでメモリDBを開いても再現した。この環境でのSQLite運用には検証済みのNode.jsを使用する。
