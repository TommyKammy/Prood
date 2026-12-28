# 承認・申請・適用の拒否監査（C-06c）

2026-12-28。[#142](https://github.com/TommyKammy/Prood/issues/142) の判定対象は [PR #240 マージ後の main](https://github.com/TommyKammy/Prood/commit/c7b7520f1f65a359bbcb6cbde97ac61cab573d08) と本変更。[main の CI](https://github.com/TommyKammy/Prood/actions/runs/52222848995) は変更前の25件が成功した。

## 追加確認

[H4](phase33-h4-acceptance.md) で残った代理回答・再割当に加え、一覧へのアクセス自体を拒否した場合と、変更セットの詳細を閲覧できない場合に監査が残るようにした。読み取り専用の処理を終えてから書き込み用のトランザクションで記録する。監査イベントの一覧は[監査台帳](audit-inventory.md)に収録した。

| 確認対象 | 判定の根拠 |
| --- | --- |
| [代理回答・再割当](../tests/contracts/h2-p1-approval-api.test.ts) | 代理回答6通り、再割当4通りの拒否で、操作者と申請ID、代理対象または変更前後の担当者、操作、理由を照合。役割判定で先に拒否する場合も対象IDを保持。400・403の応答本文と拒否1件ごとの監査1件を確認。 |
| [委任・閲覧](../tests/contracts/h2-p1-approval-api.test.ts) | 委任作成と取消の対象を確認。承認・委任・変更セットの一覧への拒否はワークスペースを対象とする。詳細は要求された有効なIDを記録し、不正形式のIDや再送キーの文字列は残さない。拒否前後の承認、担当、回答、委任、再割当、操作、配送を比較。 |
| [変更セット・スナップショット](../tests/contracts/i1b-change-set-u02.test.ts) | 非公開化の前後で同じ利用者の詳細取得が200から404に変わることを確認。非公開化後、一覧では行を除いて200を返し監査を増やさない。詳細は404の本文を維持し、操作IDを記録。スナップショットの閲覧拒否も対象を照合。 |
| [通常承認](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts)・[期限変更](../tests/contracts/i1a-u01-due-change-http.test.ts) | 申請・決定・取消、閲覧・申請・取下げ・回答の既存試験を再実行。対象が実在しない場合と権限を理由に404を返す場合を区別。任意文字列のコマンドキーは対象IDに使わない。 |
| [承認後の適用](../tests/contracts/stage5b-37-accesskit.test.ts) | 直接適用とホスト経由の適用で、拒否理由・対象と業務データの不変性を確認。 |

## 検証結果

**本変更を含むローカル検証で #142 の受入基準を満たした。** main への反映と反映後の CI 確認は別途行う。ほかの Issue や標準全体の適合判定は含まない。

[H4と同じ12ファイル](phase33-h4-acceptance.md)を実行し、SQLite は110件成功・PostgreSQL専用2件スキップ、PostgreSQL 18 は112件成功。単体試験1,008件、ビルド、型検査、依存境界、直接書き込み検査、監査台帳の整合性検査も成功した。
