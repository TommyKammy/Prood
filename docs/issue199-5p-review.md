# #199 第5P段階 権限条件の照合

[第5O段階](issue199-5o-review.md)の役割・設定21操作と連携・AI 5操作について、[26操作・31条件](issue199-5p-operations.md)を既存試験と追加試験に対応付けた。業務連携2操作は登録元と許可撤回を別々に、AI操作結果は取り上げ・許可撤回・停止・失効を別々に数えた。

## 補強した11操作

- 招待、AI担当者、その監査履歴は管理者と所属外に加え、所属追加後も一般メンバーは拒否されることを検査した。AI実行履歴と通知配送は所属追加後に読める。GitHub Webhook設定と配送履歴は管理者と所属外を比較した。
- スケジュールと実行履歴は同じプロジェクト・ジョブを閲覧者が読め、所属外には秘匿される。
- 業務連携の一覧は許可撤回前の対象IDと撤回後の空配列・次ページなしを比較した。
- AI担当者のタスク一覧は専用認証で成功し、Webセッション・業務アプリ・MCPの各認証では401となる。認証段階の拒否は操作別トレースに出ないため、同じ試験内の明示的な検査で確認した。

## 再検証

SQLite 118件成功、PostgreSQL 18 119件成功。SQLiteではPostgreSQL専用のRLS試験1件が対象外。両DBで以下の10ファイルを再実行した。

```sh
# DBごとに PROOD_TEST_DB と PROOD_TRACE_DIR を設定し、PostgreSQL は専用の DATABASE_URL を使用する。
PROOD_TRACE_READS=1 pnpm exec vitest run --config scripts/mutation-trace.config.mjs \
  --reporter=default --reporter=json --outputFile.json="$PROOD_TRACE_DIR/$PROOD_TEST_DB.json" \
  --minWorkers=1 --maxWorkers=3 --testTimeout=45000 \
  tests/contracts/{stage5a-34-project-lifecycle,stage4-24-schedules,phase37-b-ai-workers,phase37-h-worker-replay,stage5b-37-accesskit,stage5c-45-audit-backpressure,stage2-hardening,stage4-26-ai-gateway,r2-p2-rule-publication-api,dev-settings-issue-keys}.test.ts
# 両DBの成功レポートとトレースを同じディレクトリにまとめて照合する。
node scripts/control-read-roles.mjs "$TRACE_DIR" > /tmp/issue199-5p.md &&
  diff -u docs/issue199-5p-operations.md /tmp/issue199-5p.md
```

照合は同じ操作・ファイル・正規化した試験名で両DB共通の応答を要求する。失効時は今回の観測値401を記載した。試験契約上は403も許容する。主体・応答内容は試験本文で確認し、ステータスだけから推定しない。空一覧や権限変更後の検査は各行の範囲に限る。

第5Oの個別未照合143操作のうち26操作を確認した。残り117操作は本人限定14、対象秘匿17、一覧・集計77、公開9。全権限の組み合わせや全返却項目の確認は含まない。#199の最終受入は保留する。
