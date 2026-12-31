# 保持期間と削除方法の棚卸し（33-F2-1）

対象は Prood main `116bfc33`、スキーマ v71。[Issue #205](https://github.com/TommyKammy/Prood/issues/205) の決定と、実装で確認できた条件を分けた。POは下記A〜Dを採用。新規の自動消去はF3の横断検証後に有効化する。法令・社内規程が優先。実環境の保存期間と削除実績は未確認。

## 決定済みの方針

- プロジェクトの業務データ・添付は現行のアーカイブ日時から5年。進行中は完了済みでも経年削除しない。解除時は起算を取り消し、再アーカイブから数え直す。利用者による削除はごみ箱の規則を優先。
- 監査は5年。原本を消す前に保存先への到達を確認する。動作ログとバックアップは30日。バックアップは世代失効でよい。
- 期限後は定期処理でDB・ファイル・派生データを消去し、処理停止を運用担当者が検知できること。

## DB全表の対応

[Profile](project-profile.md) の共通117表（v72とv73で各2表、v74で1表追加）とSQLite専用10表。現行の「なし」は共通の定期処理で期間による削除を確認できなかったという意味。手動削除・親削除への連動・認証上の失効とは区別する。右列は決定済み方針を適用する場合も含む設計案。

| 対象表 | 現行の期限・回収 | 推奨する起算・消去 |
| --- | --- | --- |
| `users`、`auth_identities` | なし | 無効化時の扱いは下記。参照中の識別子は匿名化して分離 |
| `auth_user`、`auth_account`、`oauthClient`、`oauthClientResource`、`oauthConsent`、`oauthResource` | 認証基盤が管理 | 利用停止時に同意・連携を解除。共有クライアントは廃止時に除去 |
| `instance_settings`、`workspaces`、`workspace_settings`、`workspace_memberships`、`workspace_invitations` | なし | 組織終了時に設定廃止。所属取消は即時反映、招待は失効後30日 |
| `personal_lists`、`user_favorites`、`user_notification_preferences`、`user_sidebar_project_order`、`user_task_priorities`、`user_ui_preferences`、`user_workspace_ooo_delegations` | なし | 本人の利用終了後30日で消去、代理権は即時停止 |
| `projects`、`project_memberships`、`project_overviews`、`project_planning`、`project_cycles` | アーカイブ日時あり、5年回収なし | プロジェクト起算。権限の失効は保持と独立 |
| `project_view_tabs`、`project_tab_settings`、`dashboard_layouts`、`project_sections`、`project_statuses` | なし | 親プロジェクト起算、個人レイアウトは本人に従う |
| `project_templates`、`project_template_versions`、`task_templates` | なし | 共有版は明示廃止から5年、適用済みの別データはその親に従う |
| `project_messages`、`project_message_replies`、`project_message_reactions`、`project_message_reply_reactions` | なし | 親プロジェクト起算。返信と反応も同時消去 |
| `custom_field_definitions`、`workspace_custom_fields`、`task_custom_field_values` | なし | 値はタスクと同時。共有定義は廃止後、参照解消時に除去 |
| `tasks`、`task_project_placements`、`task_dependencies`、`task_followers`、`task_recurrences` | ごみ箱から個別に完全削除可 | 全所属の期限を判定。配置と実体を別に扱う |
| `task_issue_keys`、`issue_key_counters`、`issue_key_namespaces`、`issue_key_prefixes` | なし | 対応はタスクと同時。再利用防止の採番状態は名前空間廃止まで |
| `task_comments`、`task_comment_reactions`、`task_reactions`、`task_timeline_bookmarks` | なし | 親タスクと同時。個人ブックマークは本人終了と早い方 |
| `notes`、`note_revisions`、`attachments` | ノートは個別に完全削除可。添付は下記GC | 履歴も親起算。実体は最後の参照を確認して消去 |
| `portfolios`、`portfolio_projects`、`portfolio_briefings` | なし | ポートフォリオ自身の終了から5年。参加関係は切り離す |
| `investment_comparisons`、`investment_workflows`、`user_capacities` | なし | 比較・審査は親起算。稼働枠は対象期間終了から5年 |
| `task_approvals`、`task_approval_answers`、`task_approval_assignees`、`task_approval_reassignments`、`task_approval_receipts` | なし | 親タスク起算。承認証跡は本文と分けて監査へ |
| `approval_policies`、`approval_delegations`、`approval_operations`、`approval_operation_changes`、`approval_operation_reflections`、`approval_snapshots` | なし | 親業務に従う。共有規則は廃止から5年、代理権は期限で停止 |
| `automation_rules`、`published_rule_revisions`、`scheduled_jobs` | なし | 所有範囲に従い終了時に停止、参照中の版は実行記録と照合 |
| `project_github_webhooks`、`task_github_links` | なし | 設定解除時に秘密を除去。関連はタスクと同時 |
| `workspace_ai_settings`、`ai_proposals` | 設定なし、提案は更新から30日 | 設定廃止で秘密を除去。提案は現行値を上限とする |
| `inbox_items` | なし | 既読後30日、未読も作成後90日。元データ完全削除を優先 |
| `task_custom_field_multi_options` | 独立期限なし | 値と同時に消去、再構築後も照合 |
| `tasks_fts`、`tasks_fts_config`、`tasks_fts_data`、`tasks_fts_docsize`、`tasks_fts_idx` | SQLite専用、独立期限なし | タスクと同時に検索対象から除外。内部表の直接削除はしない |
| `notes_fts`、`notes_fts_config`、`notes_fts_data`、`notes_fts_docsize`、`notes_fts_idx` | SQLite専用、独立期限なし | ノートと同時に検索対象から除外。再索引で確認 |
| `auth_session`、`auth_verification`、`jwks`、`oauthAccessToken`、`oauthRefreshToken`、`oauthClientAssertion`、`bootstrap_tokens`、`password_reset_tokens` | 認証ごとに失効条件あり | 資格は失効後30日以内に回収、鍵は検証対象の失効・ローテーション完了後 |
| `prood_schema_migrations` | なし | DB廃止まで。業務本文を格納しない |
| `business_event_data` | 配送済み監査と連動、対象限定の完全削除あり | 本文は監査と別管理。利用終了後30日以内、完全削除を優先 |
| `legacy_replay_guards` | v89。専用APIの旧形式の再実行を防ぐ主体・操作・ダイジェスト | 個別の初回受付終了時に失効し定期回収。復元時に消去 |
| `replay_policy` | v87で再送世代、切替時刻、回収済み時刻を追加。v88で[旧形式の受付制御](issue196-replay-contract.md#旧形式の受付終了手順)を追加。v89で業務アプリとAI担当者の切替日時を個別に保存 | DB廃止まで1行。復元確定時に世代を更新 |
| `recovery_origin`、`recovery_permit` | v73追加。復元元・世代と起動許可 | DB廃止まで。外部記録は直近2世代 |
| `retention_audit_archive`、`retention_progress` | v72追加。監査投影と最終成功・集計 | 発生から5年、進捗は単一行を更新 |
| `outbox_events`、`realtime_events`、`realtime_retention_state` | 配送済み30日、即時履歴7日 | 監査の保存確認を必須化。配信位置はDB廃止まで維持 |
| `business_app_credentials` | v76。現行と直前の照合値のみ。直前は交換後24時間で無効 | 次の交換またはアプリ削除で消去 |
| `ai_workers`、`worker_duties`、`worker_grants` | v82。AI担当者の登録・職務・許可 | ワークスペース削除に連動。復元後は登録停止・許可と許可オリジンを消去 |
| `worker_assignments` | v82。依頼状態と引き受け番号 | 課題の完全削除に連動。復元時は確認待ちを含む未終了分を人に戻し、番号を無効化 |
| `worker_credentials`、`worker_tokens`、`worker_limits` | v82。資格・トークン照合値と期間別利用数 | 復元時に全消去。資格の削除はトークンにも連動 |
| `worker_results` | v84。提出結果、成果物参照・版、実行側の受入申告、差し戻し理由 | 課題の完全削除時に依頼と連動して消去。別プロジェクトに移動後は旧結果を非表示 |
| `worker_operations` | 再送判定用の指紋と操作結果 | 既定30日、復元時と課題完全削除時にも消去 |
| `worker_audit` | v82。配送滞留時も記録する独立したローカル監査。v86で記録時の組織IDと保存期限用の索引を追加 | [管理者の照会と保存](adr-0018-ai-assignee.md)。専用表で最終発生から5年保存。既存の回収条件に従い1回最大500件。復元確定で明示消去しない |
| `task_deliveries` | v81。状態通知ID・版・配送状況 | タスク・アプリの完全削除で連動削除。復元後はアプリの版と許可を照合し旧通知を送らない |
| `task_source_aliases` | v80。アプリ別の旧IDと現在の統合先 | 旧タスク・統合先・アプリの完全削除で連動削除 |
| `task_source_links` | v78。元記録の識別子・用途・任意ラベル・URL・状態、v79から通知版 | タスクの完全削除で連動削除。ごみ箱では保持 |
| `business_app_requests` | v77。再送照合用ハッシュ、申告者の照合値、タスクIDと操作結果 | 30日で失効し、定期回収・同じキーの期限外照合またはアプリ削除時に消去。タスク完全削除時はIDをNULLにする |
| `business_app_token_limits` | v76。アプリ単位と不明クライアント共通の分間集計 | 次の時間枠で上書き、復元時に消去 |
| `business_app_tokens` | v76。発行後最長5分で無効 | 同じ資格情報の次回発行時に期限切れを消去。停止・削除と資格情報削除でも消去 |
| `business_apps` | v75で追加。論理削除で許可と対象プロジェクトを消去。履歴の識別用にID・表示名・登録情報を保持 | ワークスペース削除時に消去 |
| `task_activity_events` | v74で追加。監査の配送日から独立して保持し、完全削除時に消去 | タスクの保持期間に従う。経年消去の有効化は #205 で管理 |
| `timeline_task_events`、`timeline_cursors`、`timeline_comment_submissions`、`user_recent_items` | カーソル30分、次の発行時に回収。最近の項目は件数制御 | 活動は親起算。閲覧履歴30日、投稿再送は下記。失効カーソルは日次回収 |
| `idempotency_records`、`approval_command_results`、`workflow_command_results` | v87で idempotency_records に応答期限と識別子保持期限を追加。明示した確定行だけを回収し、期限未設定行は従来どおり。ほかの2表は全体期限なし | 再送の本文と識別子を分離。下記の再実行防止条件を適用 |
| `automation_checks`、`automation_deliveries`、`automation_receipts`、`workflow_deliveries`、`scheduled_job_runs`、`task_recurrence_runs` | 自動化・定期実行に一部30日、詳細は下記 | 解決済みは再送可能期間を確認。未解決は期限で消さない |
| `github_webhook_deliveries`、`email_notifications`、`csv_export_jobs`、`ai_execution_logs` | GitHubは一律期限なし、メール30日、CSV 5分、AI 45日 | GitHubは再送条件に従う。他は現行値と親の完全削除の早い方 |

## 実装上の境界

[Worker](../apps/worker/src/worker.ts) は既定で60秒ごとに[保持処理](../packages/application/src/retention.ts)を起動する。各処理は独立した取引で、件数制限や停止による遅延がある。期限は削除完了時刻の保証ではない。

| 記録 | 現行条件と残る課題 |
| --- | --- |
| [監査・即時反映](../packages/persistence/common/src/repositories/outbox-and-realtime.ts) | 監査は delivered_at から30日超、即時履歴は created_at から7日超。送信先未設定では取得しないため未配送のまま。[業務スナップショット](audit-separation.md)も連動削除に依存。単一主対象の先行消去だけでは複数対象や過去分を保証できない。 |
| [自動化](../packages/persistence/common/src/repositories/automation.ts) | 作成から30日超の未確定配送は、run・受領記録なし、結果不明でなくリース条件を満たすものに限定。受領記録は作成から30日超で関連確認・配送と回収。定期実行は開始から30日超、継続中の期限超過通知の重複防止記録は除外。 |
| [メール・AI](../packages/persistence/common/src/repositories/notifications-and-ai.ts) | メールは sent / suppressed / failed / bounced の更新から30日超。AI実行は処理中を除き作成から45日超、提案は状態を問わず更新から30日超。処理中のまま残る案件を検知する必要あり。 |
| [CSV](../packages/application/src/work/csv-use-cases.ts)・[閲覧位置](../packages/application/src/work/collaboration-use-cases.ts) | CSVは5分で失効し、期限到達後に定期回収。閲覧位置は30分で失効するが、次の発行がなければ行が残り得る。ごみ箱の個別消去と統一的な自動回収は別。 |
| [添付](../packages/application/src/attachments.ts) | GC有効時の既定は論理削除済み30日、未完了アップロード・孤立ファイルの猶予1時間。ストレージ削除とDB回収を照合する。親がごみ箱から復元可能な間に添付だけ失わないよう期限を合わせる。 |
| [プロジェクト](../packages/application/src/work/projects-use-cases.ts) | アーカイブ日時と解除時のリセットあり。タスクの完了日を一括消去の起算に使わない。 |

## PO決定（A〜D）

- A 業務は下記1〜3。投資計画・審査はポートフォリオと同じ。共有テンプレートは廃止から5年。
- B 通知は既読後30日または作成後90日の早い方、最近の項目と計測は30日。活動は親と同じ。即時履歴7日、AI実行45日、提案・メール終了30日を維持。
- C 監査・配送は下記4〜5。GitHubも再送保証期間を適用。
- D 無効化は下記6。

1. **複数所属**。主所属・追加配置を合算し、所属先が一つでも進行中なら実体を残す。全所属の最も遅いアーカイブから5暦年。例として2027年と2029年に終了なら2034年が最短。先に期限が来た配置は外し、残る所属先へ権限を広げない。最後の配置解除だけで自動消去しない。親子・共有添付も参照を再確認する。
2. **所属なし**。個人タスク・ノートは明示的な保管終了から5年。終了操作がない間は利用中とし、一律に最終更新で消さない。年次に見直し、利用終了時は移管か本人専用データの保管終了を記録。ポートフォリオは自身のアーカイブから5年、再開でリセット。構成案件の削除は連鎖させない。
3. **ごみ箱**。削除後30日で完全削除、明示的な完全削除は即時に開始。復元時は予約を解除。既存の古い行は件数と影響を事前提示し、導入通知から最低30日の復元猶予を設ける。既に完全削除された本文には猶予を設けない。
4. **監査**。[保守・MCPを含む監査](audit-inventory.md)は発生から5年。外部の受領IDと保存期限の根拠を照合し、未設定時は本文を含まない専用のローカル監査保管先へ移す。どちらも確認できなければ原本削除を止めて通知。業務スナップショットの参照終了を別に管理し、監査待ちで本文が残り続ける経路を解消する。配送成功だけで5年保存を証明できない。
5. **再送・配送**。応答本文は原則30日以内、完全削除時は即時に伏せる。再送保証期間内は最小限の処理済み識別子を保持し、期限外の再送を新規実行しない契約を先に定める。保証期間不明の経路は一律削除しない。Draflow結果不明は24時間で通知、7日で担当者が受領台帳を照合し、解決後30日で回収。本文消去を妨げないよう照合用IDだけ分離する。
6. **利用者**。一時無効化は即時にアクセス停止、30日後に管理者が再確認。恒久停止を確定してから30日以内に個人設定・不要な識別情報を消去。共有業務を移管し、最小限の監査用IDを保持。本人の再登録で旧権限を復活させない。

## DB外の保存先と検証範囲

- 動作ログは30日、個人単位の計測・トレースも30日を提案。プロセス出力、収集先、エラー通知先を確認する。[復旧手順](deployment-and-recovery.md)のDB・添付バックアップは作成から30日で全世代・複製を失効。監査の5年保存は独立させる。復元時は利用再開前に削除と権限取消を再適用する（#195）。
- 実ファイルの旧版、Retraced、Draflow、SMTP、AI事業者、IdPの保存設定はProodのDB試験では保証されない。運用担当が配備ごとに設定と削除結果を確認する。端末側の[コメント下書き](../apps/web/src/workspace/comment-drafts.ts)はセッション保存。ログアウト・所属解除時の消去を別途確認。ダウンロード済みCSVや配信済みメールはサーバーの削除対象外。
- F2-2では判定時刻を固定し、UTCの5暦年（2月29日は非閏年の2月末を提案）、期限直前・一致・直後、解除と再設定、配置変更を試験。F2-3では削除前に対象件数のみを試算し、実行直前の再判定、再試行、永続的な最終成功時刻と未処理最古時刻を実装。外部から停止を検知し、既定間隔で15分成功なし、または期限超過24時間で通知する案。
- F2-4では両DBと添付で保持対象が残ることも試験。本文の横断消去は #196 と共通の処理にし、完全削除の照合が通るまで新しい自動消去の本番有効化を保留する。実行試験の範囲は以下に記す。

## v72 運用手順（F2-4）

1. DB・添付を退避し、旧Workerを停止してから移行する。旧版の削除経路と並行稼働させない。監査の既存の空白期間は復元されない。配備前の履歴は保存先で別途照合する。
2. 保持処理は既存の期限処理を続ける。配送済み監査の削除と同じ取引でローカル専用表に監査投影を保存・照合する。外部保管の有無にかかわらずローカルにも残す。未配送分も1回500件ずつ複写し、配送済み扱いにはしない。保管先は同じDBなので別媒体への退避とアクセス制限も必要。Retraced側の保持設定は自動確認しない。
3. 別プロセスのWorkerはループバックの `/metrics` で `retention.progress` を確認する。組込時はDBの `SELECT last_success,last_preview,counts_json FROM retention_progress WHERE singleton=1` を監視する。初回成功までは行なし。stalled は成功記録なし・15分経過・未来の成功時刻を示す。overdueTransient は通知・最近の項目・閲覧位置が期限を24時間超過した件数。試験で回収を有効にした場合、導入31日後から残件を cleanupOverdue で表示する。外部監視で応答なし・15分以上成功なし・時刻逆転を通知し、停止時はWorkerの稼働設定、DB容量、添付GC、監査コピーの不一致を確認する。不一致は保管先と原本を照合し、原因解消まで手動削除しない。
4. 試算は初回と以後1時間ごと。対象は全組織合算で各分類の件数のみ。プロジェクト・タスク・ノート・ポートフォリオは親単位の候補数で、共有参照や子孫を含む最終消去数ではない。個人データは明示終了が登録されていないため対象外。無効利用者と再送記録は確認対象。unknownDay / unknownWeek は配送作成からの経過で、安全側に早めの確認を促す。残件が増える場合は受領先の台帳で照合する。
5. 新規消去の本番設定は設けない。隔離試験でのみWorkerに導入日を渡し、30日経過後の通知・最近の項目・カーソル・監査保管の回収を検証できる。F3で業務本体、添付、関連記録の消去と権限の再確認を結合し、処理遅延の通報、通知後の猶予、利用終了登録、保証期間の合意を検証してから有効化する。無効化だけで本人情報を消さない。旧版に戻す場合は先に保持処理を停止し、v72の監査保管分を保全する。

試験は `tests/unit/retention-policy.test.ts` と `tests/contracts/stage2-13a-worker-retention-sse.test.ts`。後者は両DBで複数配置、閏日、再開、試算、通知の実削除、監査の不一致による停止、再起動後の進捗、保管期限を確認する。外部通知先への到達と実環境での削除は含まない。
