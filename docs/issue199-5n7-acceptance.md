# Issue 199 第5N-7段階　受入基準の再照合

[Issue #199](https://github.com/TommyKammy/Prood/issues/199) の7項目を開発ブランチの `3d0a85c5` と照合した。**最終受入は保留**。第5N-6b・6cで優先23操作の再送を確認した。残る試験の有無は操作単位で確認する。台帳の未照合数を、追加する試験の件数として扱わない。

| 基準 | 判定と根拠 |
|---|---|
| 1 操作の分類 | 充足。431操作、登録漏れ0。更新229、HTTP読取123、MCP読取34、購読1、トークン1、画面14、通信3、定時処理8、CLI 18。 |
| 2 許可・拒否・再送 | 保留。成功側16操作と[優先23操作](issue199-5n6c-audit.md)の照合を追加済み。下記24操作の個別契約を含め、全対象の許可・拒否が対になっているか確認が必要。 |
| 3 必須監査 | 部分充足。監査291種のうち操作に275種、内部監査に16種を対応付けた。通常拒否75種と再送で追加の3種を照合。残り213種はこの集計の外で、個別試験の主体・対象・成否・必要な理由を確認する。AI専用監査は別検査。 |
| 4 拒否時の無変更 | 部分充足。拒否150条件は127操作。更新229操作に絞ると通常拒否121操作と再送23操作の和集合は143操作。うち43操作は認証拒否のみ。外部送信や専用データは個別の検査範囲を確認する。 |
| 5 必須停止 | 保留。定時処理8・CLI 18の代表試験は登録済み。各処理の必須停止理由ごとに、正常実行・停止・停止時に起きてはならない副作用を既存試験と照合する。静的な候補245箇所は必須条件数に使わない。 |
| 6 CIと分岐 | 部分充足。[CI](../.github/workflows/ci.yml)に同一コミットの両DB照合と拒否・成功・再送照合がある。静的候補は認可1,085、監査501、停止245。各必須条件の対応付けとリモートCIの確認が残る。 |
| 7 両DB | 下記の登録範囲で判定。未登録の必須条件を含む全対象の合格は基準2〜5の確定後に再判定する。 |

## 更新操作の重複を除いた内訳

[適用表](issue199-5n6-operations.md)の各行で、[再送照合](../scripts/control-replay-checks.mjs)の対象を先に分けた。通常拒否と再送の重複は認証のみの1操作。403・404の観測は、業務権限の検証に必要な前提まで満たすことを保証しない。

| 経路 | 優先再送 | その他の403・404 | 他の拒否 | 認証のみ | 共通比較の登録外 | 計 |
|---|---:|---:|---:|---:|---:|---:|
| HTTP | 13 | 66 | 3 | 43 | 62 | 187 |
| MCP | 10 | 8 | 0 | 0 | 24 | 42 |
| 計 | 23 | 74 | 3 | 43 | 86 | 229 |

監査の追加3種は note.read.denied、project.read.denied、github.webhook.signature_invalid。台帳の未対応表示48行は内部監査16、宣言3、表示2、配送1、リアルタイム1、式25に分類される。必須監査の未登録48種を意味しない。

## 次の照合対象

再送識別あり46操作のうち残る23操作と、元記録版の1操作を以下に示す。試験の重複追加を避けるため、まず[期限変更依頼](../tests/contracts/i1a-u01-due-change-http.test.ts#L243)の閲覧者への変更後の拒否・無変更・監査、[タスク作成](../tests/contracts/stage5b-37-accesskit.test.ts#L2026)と[一括更新](../tests/contracts/stage45-hardening-a.test.ts#L379)の移動後の拒否、[MCP作成](../tests/contracts/mcp-read-idempotent-create.test.ts#L1386)の所属解除後の試験を再利用できるか確認する。元記録版は同版と旧版を分ける。

| 操作 | 識別方法 | 登録済みの主試験 |
|---|---|---|
| `DELETE /api/v1/attachments/:attachmentId` | HTTPキー | [stage3-17-attachments](../tests/contracts/stage3-17-attachments.test.ts) |
| `POST /api/v1/attachments` | HTTPキー | [stage3-17-attachments](../tests/contracts/stage3-17-attachments.test.ts) |
| `POST /api/v1/attachments/:attachmentId/restore` | HTTPキー | [stage3-17-attachments](../tests/contracts/stage3-17-attachments.test.ts) |
| `POST /api/v1/approval-delegations` | HTTPキー | [h2-p1-approval-api](../tests/contracts/h2-p1-approval-api.test.ts) |
| `POST /api/v1/approval-requests/:requestId/answer` | HTTPキー | [i1a-u01-due-change-http](../tests/contracts/i1a-u01-due-change-http.test.ts) |
| `POST /api/v1/approval-requests/:requestId/reassign` | HTTPキー | [h2-p1-approval-api](../tests/contracts/h2-p1-approval-api.test.ts) |
| `POST /api/v1/due-change-requests/:operationId/withdraw` | HTTPキー | [i1a-u01-due-change-http](../tests/contracts/i1a-u01-due-change-http.test.ts) |
| `POST /api/v1/tasks/:taskRef/approvals` | HTTPキー | [stage3-20-collaboration-workbench-mcp](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) |
| `POST /api/v1/tasks/:taskRef/comments` | HTTPキー | [stage3-20-collaboration-workbench-mcp](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) |
| `POST /api/v1/tasks/:taskRef/due-change-requests` | HTTPキー | [i1a-u01-due-change-http](../tests/contracts/i1a-u01-due-change-http.test.ts) |
| `POST /api/integrations/v1/tasks` | 業務アプリキー | [stage5a-34-project-lifecycle](../tests/contracts/stage5a-34-project-lifecycle.test.ts) |
| `POST /api/integrations/v1/tasks/:id/source-state` | 元記録版 | [stage5a-34-project-lifecycle](../tests/contracts/stage5a-34-project-lifecycle.test.ts) |
| `DELETE /api/v1/notes/:noteId` | HTTPキー | [stage3-18-knowledge](../tests/contracts/stage3-18-knowledge.test.ts) |
| `PATCH /api/v1/notes/:noteId` | HTTPキー | [stage3-18-knowledge](../tests/contracts/stage3-18-knowledge.test.ts) |
| `POST /api/v1/workspaces/:workspaceId/notes` | HTTPキー | [stage3-18-knowledge](../tests/contracts/stage3-18-knowledge.test.ts) |
| `POST /api/v1/projects/:projectId/views` | HTTPキー | [stage3-21-preferences-view-tabs](../tests/contracts/stage3-21-preferences-view-tabs.test.ts) |
| `DELETE /api/v1/tasks/:taskRef/dependencies/:dependencyId` | HTTPキー | [stage3-19-timeline-dependencies](../tests/contracts/stage3-19-timeline-dependencies.test.ts) |
| `POST /api/v1/projects/:projectId/sections` | HTTPキー | [stage45-28-project-sections](../tests/contracts/stage45-28-project-sections.test.ts) |
| `POST /api/v1/projects/:projectId/tasks` | HTTPキー | [work-items-outbox](../tests/contracts/work-items-outbox.test.ts) |
| `POST /api/v1/projects/:projectId/tasks/bulk` | HTTPキー | [stage45-29b-bulk-tasks](../tests/contracts/stage45-29b-bulk-tasks.test.ts) |
| `POST /api/v1/tasks/:taskRef/dependencies` | HTTPキー | [stage3-19-timeline-dependencies](../tests/contracts/stage3-19-timeline-dependencies.test.ts) |
| `MCP create_project_view` | MCPキー | [stage3-21-preferences-view-tabs](../tests/contracts/stage3-21-preferences-view-tabs.test.ts) |
| `MCP create_task` | MCPキー | [mcp-sdk-parity](../tests/contracts/mcp-sdk-parity.test.ts) |
| `MCP request_task_change_set` | MCPキー | [i1b-change-set-u02](../tests/contracts/i1b-change-set-u02.test.ts) |

## 同一コミットでのローカル再実行

`pnpm test:controls` を両DBで実行し、`node scripts/control-assessment.mjs --paired` は431操作と内部監査16種の照合を通過した。判定値は `needs-review`。基準7は登録範囲で充足した。

| DB | 契約試験成功 | DB非依存の単体試験成功 | スキップ | 分岐 |
|---|---:|---:|---:|---:|
| SQLite | 626 | 415 | 6 | 24,165 / 32,822（73.62%） |
| PostgreSQL 18 | 632 | 415 | 0 | 24,503 / 33,109（74.00%） |

単体試験415件は同一のため一度だけ数える。SQLiteのスキップ6件は同じファイルとDB表記を揃えた試験名でPostgreSQLの成功を確認した。分岐率は実行範囲の参考値であり、受入率には換算しない。

`node scripts/run-rejection-evidence.mjs` も両DBで新規実行し、拒否150条件、成功16操作、再送23操作の不足はすべて0件。GitHub Actionsの結果は含めていない。
