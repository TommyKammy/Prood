# Issue 199 第5N-3段階　拒否時の状態比較と監査

[第5N-2の不足一覧](issue199-5n2-rejections.md)にある51操作・53条件を、18ファイルの既存契約試験で補強した。
127操作・75監査名の照合条件は変更していない。従来の97条件を維持し、比較未確認52件、監査未確認1件を両DBで確認した。

## 検証内容

- 要求直前と直後で、各試験で指定した業務テーブルに加え、[共通比較対象](../tests/contracts/rejected-write.ts)の通知・配送・活動・再送記録・成功監査とその関連データを行単位で比較した。
- 既存の拒否記録を保持したまま、対象要求の拒否が1件追加されることを検査した。ワークスペース、主体、対象、経路、監査名、成否、理由を照合し、匿名や対象非開示の場合は該当項目の null を確認した。
- 自動化ルール公開の422と409は別の要求として検査した。承認APIはセッション取得を比較区間の外に移した。
- MCPの2試験では初回接続の GET /mcp が比較区間に入る場合もある。指定ファイルの指定ツール1件と成功した POST /mcp の組に限り、先頭の成功した接続要求1件を許容した。複数の操作や失敗した通信を含む場合の誤認を単体試験で防いだ。

## ローカル再検証

| 試験 | 成功 | スキップ | 失敗 |
|---|---:|---:|---:|
| SQLite 契約試験 | 774 | 16 | 0 |
| PostgreSQL 18 契約試験 | 785 | 4 | 0 |
| 単体試験 | 1,592 | 0 | 0 |

型検査、制御台帳検査、直接更新検査も成功。下記の照合は両DBの成功試験のみを使い、150条件一致、未確認0件、終了値0。
これは登録済みの拒否条件と指定テーブルについての結果であり、全431操作の再送・停止条件や監査の全項目を含むIssue全体の受入判定は別途行う。

## 再現手順

ビルド済みの作業ツリーで、DATABASE_URL に隔離した PostgreSQL 18 のテストDBを指定する。実行ごとに空の記録先を作成する。

```sh
set -e
mkdir -p coverage
export PROOD_TRACE_DIR="$(mktemp -d "$PWD/coverage/199-5n3-XXXXXX")"
export PROOD_TRACE_READS=1
for db in sqlite postgres; do
  PROOD_TEST_DB="$db" pnpm exec vitest run --config scripts/mutation-trace.config.mjs \
    --maxWorkers=3 --minWorkers=1 --reporter=json --outputFile="$PROOD_TRACE_DIR/$db.json"
done
node scripts/check-rejection-evidence.mjs "$PROOD_TRACE_DIR" --json
```
