# Issue 199 第5N-4段階　最終受入基準との再照合

[Issue #199](https://github.com/TommyKammy/Prood/issues/199) の改訂後の7項目をローカルの `8c9ee5a7` と照合した。**最終受入は保留**。[第5N-3](issue199-5n3-rejections.md)の不足53条件は解消済み。登録外の適用条件を含めた分母の確認が残る。

| 基準 | 判定 | 根拠と残課題 |
|---|---|---|
| 1 操作の分類 | 充足 | 自動収集431操作、未分類0。下表の388操作に加え、画面14、通信3、定時処理8、CLI 18。除外なし。 |
| 2 許可・拒否・再送 | 保留 | 期限変更依頼の再判定は[契約試験](../tests/contracts/i1a-u01-due-change-http.test.ts)あり。操作ごとに必要な権限差、再送の適用有無と再判定の証跡を確定する。下記17操作は成功側の登録先を確認。 |
| 3 必須監査 | 部分充足 | 290種のうち274種を操作に、16種を内部監査に分類。拒否照合75種の対象条件では主体・対象・成否・理由を確認した。残る215種は個別検査の有無と必須項目を照合する。215種すべてが試験不足という意味ではない。 |
| 4 拒否時の無変更 | 登録範囲で充足 | 両DBで150/150条件（127操作）一致。HTTP・MCP更新229操作中121操作に共通比較あり。残る108操作は既存の個別比較と適用理由を確認。認証失敗だけの44操作は業務権限の拒否を別途確認する。 |
| 5 必須停止 | 保留 | 定時処理8・CLI 18の代表試験は登録済み。静的候補245箇所は分母に使わず、各処理の必須停止理由、正常実行、停止時の未実行範囲を試験に対応付ける。 |
| 6 CIと分岐 | 部分充足 | [CI](../.github/workflows/ci.yml)は台帳差分、登録試験の成功、同一コミットの両DB結果、分岐を検査。[拒否照合](../scripts/check-rejection-evidence.mjs)は独立実行。比較や監査の検査自体が削られても登録名のみでは判別できない。CIに同等の照合を追加し、実行記録の欠落時も失敗させる。 |
| 7 両DB | 登録範囲で充足 | 下記のローカル実行結果。スキップを合格に算入しない。追加契約が確定した時点で再実行する。 |

## 操作単位の照合

第5N-3の読取を含む成功記録を[操作台帳](../scripts/control-contracts.mjs)全体について [linkedCalls](../scripts/control-review-queue.mjs) で再集計した。2xxは各DBで登録先のいずれかに成功応答が存在する操作数。応答の観測だけでは許可の検証と認定しない。共通比較の列は [拒否条件](../scripts/rejection-contracts.mjs) を満たす操作の重複を除いた数。

| 操作 | 総数 | 登録先で両DBに2xx | 拒否の共通比較あり | うち auth.failed 以外も確認 |
|---|---:|---:|---:|---:|
| HTTP更新 | 187 | 184 | 113 | 69 |
| MCP更新 | 42 | 42 | 8 | 8 |
| HTTP参照 | 123 | 110 | 5 | 5 |
| MCP参照 | 34 | 33 | 0 | 0 |
| トークン | 1 | 1 | 1 | 1 |
| 購読 | 1 | 1 | 0 | 0 |

参照や公開経路を一律に更新時の比較対象とはしない。残る更新108操作はHTTP 74・MCP 34。既存の個別検査を優先して再利用する。

### 登録先で成功応答が見つからなかった17操作

両DBでファイル、DB名を正規化した完全な試験名、2xxコードが同じ候補を各1件掲載した。セットアップ呼出しを含み得るため、結果の明示的な検査を確認してから登録する。ヘルスチェックはDB非依存の単体試験で明示的に200を検査している。

| 操作 | 成功側の候補 | 応答 |
|---|---|---:|
| `GET /api/v1/health` | [server-app.test.ts](../tests/unit/server-app.test.ts) handles /healthz and /api/v1/health | 200 |
| `POST /api/v1/workspaces/:workspaceId/business-apps` | [stage5a-34-project-lifecycle.test.ts](../tests/contracts/stage5a-34-project-lifecycle.test.ts) delivers business app secrets once and audits an | 201 |
| `GET /api/v1/approval-delegations` | [h2-p1-approval-api.test.ts](../tests/contracts/h2-p1-approval-api.test.ts) supports approval delegation CRUD, delegated pen | 200 |
| `GET /api/v1/approval-requests/:requestId` | [h2-p1-approval-api.test.ts](../tests/contracts/h2-p1-approval-api.test.ts) handles send-back answer over HTTP, surfaces dec | 200 |
| `GET /api/v1/change-set-requests` | [i1b-change-set-u02.test.ts](../tests/contracts/i1b-change-set-u02.test.ts) requests a multi-field change set via MCP, freez | 200 |
| `GET /api/v1/change-set-requests/:operationId` | [i1b-change-set-u02.test.ts](../tests/contracts/i1b-change-set-u02.test.ts) requests a multi-field change set via MCP, freez | 200 |
| `GET /api/v1/tasks/:taskRef/activity` | [stage3-20-collaboration-workbench-mcp.test.ts](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) enforces normal-task approval lifecycle and exac | 200 |
| `GET /api/v1/tasks/:taskRef/due-change-requests` | [i1a-u01-due-change-http.test.ts](../tests/contracts/i1a-u01-due-change-http.test.ts) serializes duplicate due requests (keyed=true) | 200 |
| `GET /api/v1/tasks/:taskRef/timeline` | [stage3-20-collaboration-workbench-mcp.test.ts](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) retains task activity after audit expiration and | 200 |
| `GET /api/v1/tasks/:taskRef/timeline/submissions/:submissionId` | [stage35-task-timeline.test.ts](../tests/contracts/stage35-task-timeline.test.ts) upgrades cleanly from v22 to v23 and supports op | 200 |
| `PUT /api/v1/workspaces/:workspaceId/my-tasks/:taskId/priority` | [stage3-20-collaboration-workbench-mcp.test.ts](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) compares personal priority atomically and reject | 200 |
| `GET /api/v1/projects/:projectId/dev-settings` | [sse-web-realtime.test.ts](../tests/contracts/sse-web-realtime.test.ts) streams MCP start_task updates in real time onto | 200 |
| `GET /api/v1/workspaces/:workspaceId/projects/:projectRef` | [issue-resolve-search.test.ts](../tests/contracts/issue-resolve-search.test.ts) resolves tasks & projects identically by ID, cur | 200 |
| `GET /api/v1/workspaces/:workspaceId/search` | [stage5b-39-portfolios-capacity.test.ts](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) keeps placements separate from primary tasks and | 200 |
| `GET /api/v1/workspaces/:workspaceId/tasks/search` | [stage5b-39-portfolios-capacity.test.ts](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) keeps placements separate from primary tasks and | 200 |
| `POST /api/v1/tasks/:taskRef/copy` | [dev-settings-issue-keys.test.ts](../tests/contracts/dev-settings-issue-keys.test.ts) upgrades v5 to v6 preserving existing projects/t | 201 |
| `MCP whoami` | [stage5c-43-enterprise-oidc.test.ts](../tests/contracts/stage5c-43-enterprise-oidc.test.ts) preserves Standalone Better Auth + DCR + MCP OAu | 200 |

## コミット後の制御試験

隔離したPostgreSQL 18とSQLiteでそれぞれ `pnpm test:controls` を実行し、`node scripts/control-assessment.mjs --paired` で同一リビジョンを照合した。内部監査16/16、未対応の監査名0、総合判定は `needs-review`。第5N-3の全契約試験とは選択範囲が異なるため合算しない。

| DB | 契約成功 | 共通単体成功 | スキップ | 分岐 |
|---|---:|---:|---:|---:|
| SQLite | 609 | 415 | 6 | 73.59% |
| PostgreSQL 18 | 615 | 415 | 0 | 73.97% |

単体415件は一度だけ数える。SQLiteのスキップ6件は同じファイル・DB表記を揃えた試験名でPostgreSQLの成功を確認した。

## 推奨順

1. 第5N-5で既存150条件の照合をCIに組み込む。読取を含む記録を取得し、試験未実行・記録不足・不一致がある場合は失敗させる。登録先の異なる16候補は結果の検査を確認して対応付ける。
2. 許可・拒否・権限変更後の再送の適用条件を操作別に固定し、無変更検査と監査必須項目を同じ表で照合する。適用外は理由を残す。比較未対応108操作と認証失敗のみ44操作を優先する。
3. 定時処理とCLIの26操作で停止理由ごとに正常・停止の対を確認する。不足分だけ補強し、両DB再実行後に7基準を再判定する。
