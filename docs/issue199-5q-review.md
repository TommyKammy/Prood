# #199 第5Q段階 本人限定・対象秘匿

[第5O段階](issue199-5o-review.md)で未照合だった本人限定14操作と対象秘匿17操作について、[31操作・33条件](issue199-5q-operations.md)を照合した。MCPの本人プロフィールとダッシュボードのレイアウトは許可と拒否を別の試験に対応付けた。

## 補強した条件

- HTTPの本人情報とMCP whoamiで、管理者と一般利用者のIDをそれぞれ照合した。MCP受信箱は同一人物の加入前後、本人プロフィールは所属外の指定を検査した。
- 同じ非公開プロジェクト、タスク、AI担当者の結果取得経路、ノート、版、MCPノートと繰り返し設定を管理者とプロジェクトに参加していない組織メンバーで比較した。AIの提出済み結果や設定済みの繰り返しを用意した試験ではなく、読取経路の権限判定を確認した。
- メッセージ詳細は同じIDで閲覧者の成功と所属外の404を比較した。タイムラインの投稿控えは、投稿者に保存済みの控えが返り、別の閲覧者には同じ番号で unknown が返ることを確認した。
- 一般メンバーの閲覧履歴が管理者の履歴に混入しないことを確認した。

## 検証と再現

SQLite 165件成功、PostgreSQL 18 166件成功。SQLiteではPostgreSQL専用のRLS試験1件が対象外。最終実行のDB別JSONと対応するトレースを使用した。両DBで同じファイル・正規化した試験名・操作・応答コードを要求し、主体や本文はリンク先の試験で検査する。200応答だけから本人限定や秘匿を推定しない。

```bash
# DBごとに PROOD_TEST_DB と空の PROOD_TRACE_DIR を設定し、PostgreSQL は専用の DATABASE_URL を使う。
PROOD_TRACE_READS=1 pnpm exec vitest run --config scripts/mutation-trace.config.mjs \
  --reporter=default --reporter=json --outputFile.json="$PROOD_TRACE_DIR/$PROOD_TEST_DB.json" \
  --minWorkers=1 --maxWorkers=3 --testTimeout=45000 \
  tests/contracts/{stage5a-34-project-lifecycle,phase30b-project-messages,auth-identity,stage5b-37-accesskit,h2-p1-approval-api,i1b-change-set-u02,stage3-20-collaboration-workbench-mcp,stage35-task-timeline,stage2-15-dashboard,stage4-25-email-notifications,stage5b-41-profile-ooo-otel,stage3-21-preferences-view-tabs,stage5b-39-portfolios-capacity,stage5a-36-recurrence-csv}.test.ts
# 両DBの成功レポートとトレースを同じディレクトリにまとめて照合する。
node scripts/control-read-personal.mjs "$TRACE_DIR" > /tmp/issue199-5q.md &&
  diff -u docs/issue199-5q-operations.md /tmp/issue199-5q.md
```

[第5P段階](issue199-5p-review.md)の残り117操作から31操作を照合し、未照合は一覧・集計77操作と公開9操作になった。各操作の全条件の網羅やIssueの最終受入を意味しない。
