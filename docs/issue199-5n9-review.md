# Issue 199 第5N-9段階　未照合129操作の既存試験

対象コミットは `08cd80f0`。**14操作で403・404時の無変更比較を確認し、うち8操作では拒否監査の項目も確認した。** 既存試験を流用できる。残る115操作は比較未確認であり、115件の試験追加が必要と確定したわけではない。Issue全体の受入は保留する。

| 従来の分類 | 無変更＋監査 | 無変更 | 応答のみ | 要個別確認 | 合計 |
|---|---:|---:|---:|---:|---:|
| 共通比較登録外 | 5 | 2 | 56 | 23 | 86 |
| 認証拒否のみ | 3 | 4 | 1 | 35 | 43 |
| 合計 | 8 | 6 | 57 | 58 | 129 |

全129操作で両DBに同じ試験の2xxがある。「認証拒否のみ」の43操作すべてに401の無変更比較があり、うち7操作には403・404の比較もある。入力不備・競合など401・403・404以外の無変更比較は66操作、うち409は65操作。これらの集計は重複する。

## 読み方

[前段階の基準](issue199-5n7-acceptance.md)に合わせ、[適用表](issue199-5n6-operations.md)の「個別照合」108件と「認証のみ」44件から、第5N-6の優先再送23件（それぞれ22件と1件）を除いた。元記録の状態通知は[第5N-8](issue199-5n8-replay.md)の版照合と今回の対象範囲が重なる。別の操作として加算しない。

- [照合表](issue199-5n9-operations.md)は、成功した試験のうち操作、コード、ファイル、DB表記を除く試験名が両DBで一致する記録を使う。試験の準備中の呼出しを含むため、2xxの観測だけで許可条件が検査されたとは言えない。
- 403・404では共通比較と監査名が両DBで一致した例を優先し、次に共通比較のみ、応答のみの順で各操作を一度数える。共通比較は[guardRejectedWrite](../tests/contracts/rejected-write.ts)で対象表・通知・配送・成功監査等の不変を検査した範囲。個別のアサーションや外部ストレージは自動判定外。
- 「応答のみ」はこの照合方法で共通比較を確認できないことを示す。404には対象の不存在や競合もある。403にもスコープ不足や古い閲覧版を含むため、応答コードから権限拒否の理由を推定しない。
- 「要個別確認」は同じ試験で403・404が両DBに揃わない操作。認証失敗、入力不備、版競合等の比較は別列に記載した。本人専用の操作や資格発行のように、操作ごとに適切な拒否条件が異なる。

## 試験本文の確認

- [ポートフォリオ3操作](../tests/contracts/stage5b-39-portfolios-capacity.test.ts#L563)は閲覧者による編集、プロジェクト変更、削除を拒否。[カスタムフィールド5操作](../tests/contracts/stage5b-38-custom-fields.test.ts#L609)はメンバーによる追加、並べ替え、更新、削除、復元を拒否する。いずれも403と共通比較に加え、主体・対象・経路・理由・結果まで照合する。監査名は末尾に .denied が付かない。成功・拒否は outcome で区別されるため、イベント名だけで絞り込むと漏れる。
- [メンバー追加・役割変更・削除・招待](../tests/contracts/stage2-12b-admin-members.test.ts#L1115)は非管理者や降格後の主体で拒否と無変更を検査。[タイムラインのブックマーク](../tests/contracts/stage35-task-timeline.test.ts#L369)は古い閲覧版と閲覧者を分け、[MCPの完全削除](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts#L2455)は閲覧者を使って403を検査する。これらの比較には拒否監査の期待値が渡されていない。
- [メッセージ](../tests/contracts/phase30b-project-messages.test.ts#L316)では他人の投稿の編集・削除を403で拒否する。版不一致時の無変更比較をこの403の根拠には使えない。[AI担当者管理](../tests/contracts/stage5a-34-project-lifecycle.test.ts#L1458)も競合・版欠落の検査と役割の検査を分ける。
- [MCP読取専用スコープ](../tests/contracts/mcp-sdk-parity.test.ts#L570)は業務処理前の一括拒否。[HTTPセッションなし](../tests/contracts/control-http.test.ts#L8)は401と認証失敗の監査を検査する。いずれも認証済み利用者の対象別権限とは別に扱う。

## 次の作業

1. 上記8操作を拒否条件の照合に登録する。残る6操作は既存の無変更比較を維持して、必要な拒否監査の項目を照合する。
2. 応答のみ57操作（HTTP 56、MCP 1）は、権限に由来する拒否か確認し、既存の個別比較を確認してから不足する検査だけを追加する。
3. 要個別確認58操作（HTTP 36、MCP 22）は、本人限定・対象非公開・専用資格などの契約を先に分類する。MCPは書込可能なスコープでの対象別権限を確認する。403・404を一律に必須としない。

## ローカル検証と再現

通常の契約試験（SLA試験を除く）を両DBで記録した。SQLite 806件成功・16件スキップ、PostgreSQL 18は817件成功・4件スキップ。失敗0件。スキップは照合に使用していない。同じ記録で従来の拒否150条件、成功16操作、再送23操作も不足0件。今回の照合は試験の棚卸しで、製品の処理やCIの合否条件は変更していない。

ビルド後、空の共通ディレクトリを用意して以下を実行する。PostgreSQLはテスト用の DATABASE_URL を設定する。

```sh
mkdir -p coverage
dir=$(mktemp -d "$PWD/coverage/n9-XXXXXX")
for db in sqlite postgres; do
  PROOD_TEST_DB="$db" PROOD_TRACE_DIR="$dir" PROOD_TRACE_READS=1 \
    pnpm exec vitest run --config scripts/mutation-trace.config.mjs \
    --reporter=json --outputFile="$dir/$db.json" --minWorkers=1 --maxWorkers=3 --testTimeout=45000 || exit 1
done
node scripts/check-rejection-evidence.mjs "$dir" --success --replays
node scripts/control-write-evidence.mjs "$dir" > "$dir/operations.md"
node scripts/control-write-evidence.mjs "$dir" --json > "$dir/cases.json"
```

再生成した表をレビューし、判定が変わった場合は理由と集計を本書にも反映する。
