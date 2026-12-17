# TimelineKit v0.5 M4 の先行導入

2026年12月17日。対象はタスク詳細のコメント。比較基準は Prood `e7718b7`（TimelineKit v0.4.0、DB v58）。[TimelineKit bd8c095](https://github.com/TommyKammy/TimelineKit/commit/bd8c09555d5cb26eb94a4e6b11e96ad3da2fd2d2) の core と element を `0.5.0-m4.bd8c095` として固定した。正式リリース前の試験用ビルド。SHA-256 とバイト数は [固定情報](../packages/vendor/timelinekit-UPSTREAM.json) を参照。旧版の tgz も残している。

## 導入と停止

1. 既存の設定を保持し、新機能をオフにした状態で API と Web を更新する。サーバー起動時に追加テーブルの v59 が適用される。運用 DB では事前にバックアップを取得する。
2. 試験環境で `PROOD_TIMELINE_NAVIGATION=1` を指定してサーバーを再起動し、タスクを開き直す。検索、集計、しおりで移動と復帰の起点を共有する。辞書変更で行が置き換わる場合のフォーカス処理は SDK に任せる。
3. `PROOD_TIMELINE_BOOKMARK=1` を追加する。対象はこのサーバーの利用者全員。閲覧者は自分の保存先への再開のみ。メンバーと管理者は他人が書いたコメントにも自分用のしおりを置ける。コメントの編集権限は変わらない。
4. 新しい2つの変数は独立して停止できる。停止する変数を外し、サーバーを再起動して Web を再読込する。保存済みの行は削除されない。旧来の後続取得は `PROOD_TIMELINE_NEWER=1`、期間集計はさらに `PROOD_TIMELINE_SUMMARY=1` が必要。4つとも既定はオフ。

認可済みの履歴応答だけで `X-Prood-Timeline` に対応機能を列挙する。旧 API に新しい機能名がなければ新しい専用 JS と API を要求しない。しおりは「ここにしおり」「しおりから再開」の初回実行時に読み込む。操作後に「しおりを外す」が利用可能になる。中途で API が停止して 501 が返る場合は、入力中の本文を保持してしおりの操作を非表示にする。

## 保存と認可

- `GET /api/v1/tasks/:taskRef/timeline/bookmark?workspaceId=…` は SDK の `BookmarkSnapshot` を返す。本人、ワークスペース、タスクの組ごとに最大1か所。表示可能なコメントであることを再確認し、削除・対象外なら `target` を null にする。元の版を返すため、再開時に編集を検知できる。再開では表示中でも原文を再取得する。
- 同じ URL への PUT は `accessVersion`、`expectedRevision`、`operationId`、`target` の4項目を受ける。対象は `entryId` と `projectionVersion` の組、解除は null。本人はセッションから決定する。権限変更や対象違いを検査し、競合時は HTTP 409 で現状を再確認する。応答を失ったら同一要求で確認できる。古い保存操作を新しい版で自動再送しない。
- `task_timeline_bookmarks` は本文・抜粋・検索語を保存しない。解除後も版を進めた行を保持し、古い要求による復活を防ぐ。個人設定の一括取得、活動・集計、共有ピンには加えない。しおりの一覧や権限外のコメント ID を他の利用者に配信しない。

## 試験の再実行

Node.js 26.13.0、pnpm 10.34.9、Chrome 159.0.8154.59 を使用。以下は Prood ルートで実行する。PostgreSQL は専用 DB の `DATABASE_URL` を設定し `PROOD_TEST_DB=postgres` に切り替えて16と18で繰り返す。

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm typecheck
pnpm check:boundaries
pnpm test:unit
export PROOD_TEST_DB=sqlite
pnpm exec vitest run --project db-contracts --maxWorkers=4
pnpm exec vitest run --project db-sla
PROOD_TIMELINE_CHROME=1 pnpm exec playwright test timelinekit-navigation phase8.spec stage35-task-timeline stage5c-47-deferred-ui
PROOD_TIMELINE_BENCH=1 PROOD_TIMELINE_HISTORY=1 PROOD_TIMELINE_NAVIGATION=1 PROOD_TIMELINE_BOOKMARK=1 \
  pnpm exec playwright test tk-m4-comparison --timeout 360000 --reporter=list
```

計測専用試験は通常の CI から除外している。実配信確認では `distribution` が4回の新規ブラウザコンテキスト、`indexed` が1巡分（5回予熱＋30回）を測る。集計は3巡の p95 の中央値。比較元の既存テストと同じ条件に揃えるため Chrome での検索からタスク詳細への移動を含む。計測専用の各ログは `TKMEASURE`、`M4BENCH`、`TKBOOK` で抽出できる。

## 旧版との組合せと切戻し

比較用に `e7718b7` を別ディレクトリに用意し、同じ手順で旧版をビルドする。`PREVIOUS` はその絶対パスとする。新 API＋旧 Web、旧 API＋新 Web の順に、両方のサーバーで同じ混在試験を実行する。旧版側ではこのブランチの `timelinekit-navigation.spec.ts` を試験用コピーに置き、`PROOD_TIMELINE_M4_WEB` に新版の Web ビルドを指定する。

```sh
PROOD_TIMELINE_M4_WEB="$PREVIOUS/apps/web/dist" PROOD_TIMELINE_CHROME=1 \
  pnpm exec playwright test timelinekit-navigation -g 'mixed v0.4 and v0.5'
node scripts/verify-timelinekit-rollback.mjs "$PREVIOUS" "$PROOD_TEST_DB"
```

切戻しスクリプトは専用の空の SQLite または PostgreSQL スキーマを作成し、同一 DB・同一タスクで旧版→先行版→旧版→先行版を検証する。実際の運用で切り戻す場合も Web と API を一緒に `e7718b7` に戻し、**追加済みの v59 テーブルは維持する**。旧版では保存と再開が一時的に使えなくなる。再適用でしおりとその間のコメントを再確認する。DB を v58 に戻す手順は対象外。

## 検証結果

- 新旧 Web と API の相互運用を各 DB で両方向確認。通常の閲覧、投稿、集計と復帰が成功し、新機能の先読みは0件。
- 切戻しの全12段階でコメント数は 1→2→3→4、DB は v58→59→59→59。閲覧者の投稿拒否、配信 JS、再適用後のしおり再開を確認した。
- Chrome の JS＋CSS 合計（gzip）はコメント表示で旧版 275,427 B、遅延読込前 278,905 B、最適化後 277,749 B。集計後 280,447 B、しおり操作後 283,025 B。しおり初回の追加は 2,578 B、移動支援も初回なら合計 3,818 B。全機能使用時には一括読込より 1,422 B 増える。
- 10万件の履歴で、しおり再開は保存先の読取1回と原文確認1回。最大の p95 は保存 6.20 ms、解除 16.99 ms、再開 54.10 ms。集計条件・負荷の影響と詳細値は TimelineKit の `docs/measurements/v0.5-m4.md` を参照。
