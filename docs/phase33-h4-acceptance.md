# Phase 33-H4　更新・承認・入力検証の受入判定

2026-12-28。基準は [main af2b5fc6](https://github.com/TommyKammy/Prood/commit/af2b5fc62af46bed9dcd7db97bc93567245a86b9) と本変更。[main CI](https://github.com/TommyKammy/Prood/actions/runs/52217104012) は変更前の25件が成功した。[H3](phase33-h3-l0.md)の操作別確認を、各Issueの現行の受入基準に照らして判定した。

**H4時点では4件とも部分受入。** #142の追加確認は[拒否監査の受入記録](issue142-acceptance.md)を参照。 [更新入口一覧](mutation-inventory.md)のHTTP 168件（POST 88、PATCH 27、PUT 21、DELETE 32）とMCP 42件には分類がある。生成・照会や出力も含むため、210件すべてに同じ版指定や再送キーを課すことはできない。静的な登録照合だけでは各操作の実行結果は分からない。

| Issue | 今回受け入れた範囲 | クローズ前の確認 |
| --- | --- | --- |
| [#142](https://github.com/TommyKammy/Prood/issues/142) C-06c | 通常承認の申請・決定・取消、期限変更の閲覧・申請・取下げ・回答、直接適用とホストコマンドの拒否 | 代理回答・再割当で本人、代理先、対象の組合せと拒否理由を両DBで照合。応答だけを検査するケースと監査内容まで確認するケースを区別する |
| [#143](https://github.com/TommyKammy/Prood/issues/143) C-06d | 通常承認の版不足・不一致・同時決定、変更セットの承認後に対象の担当者や期限が変わった場合の全件不適用 | [タスク削除](../apps/server/src/routes/work.ts)の版省略を許す旧契約、取消の状態前提、並べ替え・一括更新の前提を個別確認。入口別に版不足・競合・正常時の結果を台帳に対応付ける |
| [#145](https://github.com/TommyKammy/Prood/issues/145) C-05d | タスク更新・期限変更・承認回答・通常承認決定の本文と検索条件、動的キー、工数訂正の混在入力 | [項目一覧検査](../tests/unit/mutation-fields.test.ts)を通った各入口に対して入れ子を含む拒否と不変性を確認。画面とCLIの呼出互換性も検証する |
| [#197](https://github.com/TommyKammy/Prood/issues/197) C-07b | 期限変更依頼の同時送信、再送、キー競合、取下げ後の再申請。送信中の再送抑止、応答不明時のキー維持、確定後の新規キー発行 | [再送契約](mutation-contracts.md)の任意キーを許す他の操作で、旧クライアントの移行と応答消失時の再送を照合。期限変更のキーなし照合は同一内容の保留中に限る |

## 修正と試験の根拠

- [通常承認](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts)ではタスクの読取可否を判定する段階も含め、形式確認済みの承認IDまたは指定承認者IDを監査に残す。指定先の権限不足と別タスクの承認を区別し、閲覧可能なタスクで承認が存在しない場合には拒否記録を増やさない。別タスクの承認を指定した場合と、存在しない場合の404応答本文も照合した。監査の項目を完全一致で検査し、拒否前後のタスク・承認版・成功イベントを比較した。
- [工数](../tests/contracts/stage5b-39-portfolios-capacity.test.ts)では他人の訂正とタイトル変更の混在時にも権限拒否を記録する。単独操作の制約により応答は400を維持。存在しない工数と同じ応答を返し、タイトル・工数・版を変えない。
- [期限変更](../tests/contracts/i1a-u01-due-change-http.test.ts)では別区画の利用者に同じ404を返す閲覧と申請の監査を区別した。同時送信の両応答が同じ操作IDを指し、成功イベントに対応する配送行が1件であることを確認した。[画面部品](../tests/unit/stage45-refactor3-task-pane.test.ts)はhappy-domと模擬通信を使用。実ブラウザの操作や外部メールの到着は今回の試験に含めていない。
- [変更セット](../tests/contracts/i1b-change-set-u02.test.ts)、[AccessKit](../tests/contracts/stage5b-37-accesskit.test.ts)、[監査投影](../tests/contracts/work-items-outbox.test.ts)も再実行した。試験の検出力を評価する #199 は別作業。

## 試験結果と再実行

修正後のユニット試験は1,008件成功。契約試験はSQLite 109件成功・PostgreSQL専用2件スキップ、PostgreSQL 18は111件成功。CIのmain実行と区別し、いずれもローカルでの結果を記載した。

PostgreSQLには隔離した試験用の DATABASE_URL を設定する。各DBの集計は以下の12ファイルに限定する。

```bash
pnpm typecheck && pnpm build && pnpm check:boundaries && node scripts/check-direct-writes.mjs && pnpm test:unit
for db in sqlite postgres; do
  PROOD_TEST_DB="$db" pnpm exec vitest run --project db-contracts \
    i1a-u01 i1b-change-set stage5b-37 stage5b-38 stage5b-39 stage45-29b stage5a-34 \
    mcp-read-idempotent-create work-items-outbox c1-p1b h2-p1-approval stage3-20-collaboration \
    --maxWorkers=2 --minWorkers=1 || exit 1
done
```
