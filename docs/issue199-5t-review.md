# #199 第5T段階 読取12操作の権限条件と監査台帳

[第5S段階](issue199-5s-review.md)で追加確認とした12操作を、[読取権限の試験台帳](../scripts/control-read-permissions.mjs)に登録した。[横断照合表](issue199-5t-operations.md)では元の5O〜5Sの分類を保ち、追加条件を5T列に示す。5Sの表は当時の記録として保持した。

## 許可と拒否・除外

[契約試験](../tests/contracts/stage5a-34-project-lifecycle.test.ts)の2ケースで、7つのHTTP読取と5つのMCPツールを検査する。

| 条件 | 操作 | 対象の見え方 |
|---|---|---|
| 組織加入前後 | HTTP・MCPのメンバー一覧、MCPの不在状況 | 所属外は403。加入後は200、MCPは既存メンバーのIDも確認 |
| 組織加入前後 | キャパシティ、カスタムフィールド | 所属外は404。加入後は200 |
| テンプレート一覧と版 | HTTP一覧、版、MCP一覧 | 所属外のHTTP一覧は403、版は404。加入後も一般メンバーには非公開の版を秘匿し、両一覧には共有テンプレートだけを返す |
| プロジェクト参加権限の撤回 | リアクション、AI受信箱、MCP添付 | 同一利用者・同一対象で200から404へ変化。添付は実際に登録したファイルIDの表示と撤回後の非開示を確認 |
| プロジェクト参加権限の撤回 | MCPゴミ箱 | 200のまま、撤回前に見えていた削除済みタスクを除外 |

非公開テンプレートは作成者兼管理者と一般メンバーを比較した。ゴミ箱は削除者の違いだけで非表示になる仕様とは仮定せず、削除済みタスクの所属プロジェクトを読めるかで判定した。権限撤回は試験用リポジトリで行い、メンバー削除APIの検査は含めない。

## 監査の一致

監査範囲取得の403で既存試験が確認する `audit.read.denied` を[操作台帳](../scripts/control-contracts.mjs)に追加した。これにより読取・購読の登録監査は29操作・30種。イベント自体の追加や本体の挙動変更はない。

- 通常の契約検査では、12操作に対応する追加試験の存在と成功を要求する。成功時に項目を除外する2操作は、試験本文で結果を検査する。
- [両DBの照合](../scripts/control-read-acceptance.mjs)では5Tのファイル・試験名・操作・応答を一致させる。どちらかのDBで共通比較が記録した拒否監査に操作台帳への未登録があれば失敗する。監査範囲取得では同じ試験の403に両DBで `audit.read.denied` が対応することも要求する。
- この照合が検出するのは共通比較が捉えたイベントの登録漏れ。個別のSQL検査や外部への配送を自動集計するものではない。監査の登録と拒否時の無変更の全条件を満たしたとは判定しない。

## 再現

第5Sと同じ48ファイルを、SQLiteとPostgreSQL 18で別々の空のトレースディレクトリを用意して実行する。第5Sの実行記録をそのまま流用すると、5Tの追加試験がないため照合に失敗する。

```bash
files=$(grep -hoE 'contracts/[a-zA-Z0-9.-]+.test.ts' docs/issue199-5[o-r]-operations.md | sort -u | sed 's@^@tests/@')
# DBごとに PROOD_TEST_DB と PROOD_TRACE_DIR を指定し、PostgreSQLには専用の DATABASE_URL を使う。
PROOD_TRACE_READS=1 pnpm exec vitest run --config scripts/mutation-trace.config.mjs \
  --reporter=default --reporter=json --outputFile.json="$PROOD_TRACE_DIR/$PROOD_TEST_DB.json" \
  --minWorkers=1 --maxWorkers=3 --testTimeout=45000 $files
# 両DBの成功レポートと対応トレースを同じ空ディレクトリにまとめる。
node scripts/control-read-acceptance.mjs "$TRACE_DIR" > /tmp/issue199-5t.md &&
  diff -u docs/issue199-5t-operations.md /tmp/issue199-5t.md
```

## 結果

SQLiteは456件成功・PostgreSQL固有5件スキップ、PostgreSQL 18は461件成功。単体試験1,621件、型検査、操作台帳の検査、横断照合表の再生成一致を確認した。158操作すべてで共通成功例があり、追加12操作の検査と監査範囲取得の403の照合も通過した。今回の実行はローカルの関連試験に限る。

**5Tの対象12操作は確認済み。#199の最終受入は保留。** 共通比較で拒否時の無変更を照合できるのは引き続き13操作。残り145操作には公開9操作や200での絞り込み、独自の検査が含まれる。次は操作ごとに拒否時の比較対象と許容する記録を分類し、登録監査29操作の検査内容と突き合わせる。
