# イベント種別と参照元

scripts/audit-inventory.mjs で生成。eventType を持つオブジェクトを広く収集し、転送処理やリアルタイム専用も含める。動的な種別は呼出引数と対応表から展開し、中継や定数参照は式として併記する。全種別に共通の保存規則を適用する。自動化結果とルール操作は記録処理に到達する候補に絞る。監査はOutboxへの記録経路を優先した分類であり、全操作の試験合格を意味しない。

| 種別または式 | 用途 | 定義・参照 |
|---|---|---|
| `admin.accesskit_status.read.denied` | 監査 | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `admin.bootstrap.completed` | 監査 | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `admin.bootstrap.denied` | 監査 | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `admin.bootstrap_token.denied` | 監査 | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `admin.bootstrap_token.issued` | 監査 | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `admin.created` | 監査 | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `ai.automation_rule.draft.denied` | 監査 | [ai-use-cases.ts](../packages/application/src/work/ai-use-cases.ts) |
| `ai.connection.test.denied` | 監査 | [ai-use-cases.ts](../packages/application/src/work/ai-use-cases.ts) |
| `ai.execution.completed` | 監査 | [ai-use-cases.ts](../packages/application/src/work/ai-use-cases.ts) |
| `ai.execution.denied` | 監査 | [ai-use-cases.ts](../packages/application/src/work/ai-use-cases.ts) |
| `ai.execution.dispatch_authorized` | 監査 | [ai-use-cases.ts](../packages/application/src/work/ai-use-cases.ts) |
| `ai.execution.failed` | 監査 | [ai-use-cases.ts](../packages/application/src/work/ai-use-cases.ts) |
| `ai.note.draft.denied` | 監査 | [ai-use-cases.ts](../packages/application/src/work/ai-use-cases.ts) |
| `ai.search_assist.denied` | 監査 | [ai-use-cases.ts](../packages/application/src/work/ai-use-cases.ts) |
| `ai.settings.update.denied` | 監査 | [ai-use-cases.ts](../packages/application/src/work/ai-use-cases.ts) |
| `ai.settings.updated` | 監査 | [ai-use-cases.ts](../packages/application/src/work/ai-use-cases.ts) |
| `ai.task_summary.save.denied` | 監査 | [ai-use-cases.ts](../packages/application/src/work/ai-use-cases.ts) |
| `approval.answer.denied` | 監査 | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `approval.cancel.denied` | 監査 | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `approval.command.read.denied` | 監査 | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `approval.decision.committed` | 監査 | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `approval.delegate.denied` | 監査 | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `approval.delegation.created` | 監査 | [profile-use-cases.ts](../packages/application/src/work/profile-use-cases.ts) [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `approval.delegation.list.denied` | 監査 | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `approval.delegation.revoked` | 監査 | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) [profile-use-cases.ts](../packages/application/src/work/profile-use-cases.ts) [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `approval.list.denied` | 監査 | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `approval.operation.execute.denied` | 監査 | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `approval.read.denied` | 監査 | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `approval.reassign.denied` | 監査 | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `approval.reassigned` | 監査 | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `approval.revoke.denied` | 監査 | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `approval.snapshot.read.denied` | 監査 | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `attachment.delete.denied` | 監査 | [attachments.ts](../packages/application/src/attachments.ts) |
| `attachment.deleted` | 監査 | [attachments.ts](../packages/application/src/attachments.ts) |
| `attachment.download.denied` | 監査 | [attachments.ts](../packages/application/src/attachments.ts) |
| `attachment.downloaded` | 監査 | [attachments.ts](../packages/application/src/attachments.ts) |
| `attachment.restore.denied` | 監査 | [attachments.ts](../packages/application/src/attachments.ts) |
| `attachment.restored` | 監査 | [attachments.ts](../packages/application/src/attachments.ts) |
| `attachment.upload.denied` | 監査 | [attachments.ts](../packages/application/src/attachments.ts) |
| `attachment.uploaded` | 監査 | [attachments.ts](../packages/application/src/attachments.ts) |
| `audit.exported` | 監査 | [audit.ts](../packages/application/src/audit.ts) |
| `audit.read.denied` | 監査 | [audit.ts](../packages/application/src/audit.ts) |
| `auth.break_glass.denied` | 監査 | [projects-use-cases.ts](../packages/application/src/work/projects-use-cases.ts) |
| `auth.break_glass.succeeded` | 監査 | [projects-use-cases.ts](../packages/application/src/work/projects-use-cases.ts) |
| `auth.failed` | 監査 | [projects-use-cases.ts](../packages/application/src/work/projects-use-cases.ts) |
| `automation.applied` | 監査 | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) |
| `automation.decide.denied` | 監査 | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) |
| `automation.denied` | 監査 | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) |
| `automation.http.failed` | 監査 | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) |
| `automation.http.succeeded` | 監査 | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) |
| `automation.keep` | 監査 | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) |
| `automation.notification.sent` | 監査 | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) |
| `automation.prepared` | 監査 | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) |
| `automation.review` | 監査 | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) |
| `automation.rule.check_grants` | 定義のみ | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) |
| `automation.rule.cloned_paused` | 監査 | [project-reuse-helpers.ts](../packages/application/src/work/project-reuse-helpers.ts) |
| `automation.rule.preview` | 定義のみ | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) |
| `automation.rule.preview_resume` | 定義のみ | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) |
| `automation.rule.publish` | 監査 | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) |
| `automation.rule.publish.denied` | 監査 | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) |
| `automation.rule.resume` | 監査 | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) |
| `automation.rule.stop` | 監査 | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) |
| `automation.skipped` | 監査 | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) |
| `automation.undo` | 監査 | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) |
| `business_app.access.allowed` | 監査 | [business-app-auth.ts](../packages/application/src/business-app-auth.ts) |
| `business_app.access.denied` | 監査 | [business-app-auth.ts](../packages/application/src/business-app-auth.ts) |
| `business_app.changed` | 監査 | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `business_app.manage.denied` | 監査 | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `business_app.operation.denied` | 監査 | [business-app-operations.ts](../packages/application/src/business-app-operations.ts) |
| `business_app.operation.succeeded` | 監査 | [business-app-operations.ts](../packages/application/src/business-app-operations.ts) |
| `business_app.token.denied` | 監査 | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `business_app.token.issued` | 監査 | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `changeSet.list.denied` | 監査 | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `changeSet.read.denied` | 監査 | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `changeSet.request.denied` | 監査 | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `changeSet.requested` | 監査 | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `comment.created` | 表示 | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) |
| `csv_export.delivered` | 監査 | [csv-use-cases.ts](../packages/application/src/work/csv-use-cases.ts) |
| `csv_export.denied` | 監査 | [csv-use-cases.ts](../packages/application/src/work/csv-use-cases.ts) |
| `csv_export.generated` | 監査 | [csv-use-cases.ts](../packages/application/src/work/csv-use-cases.ts) |
| `csv_export.started` | 監査 | [csv-use-cases.ts](../packages/application/src/work/csv-use-cases.ts) |
| `dueChange.read.denied` | 監査 | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `dueChange.request.denied` | 監査 | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `dueChange.requested` | 監査 | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `dueChange.withdraw.denied` | 監査 | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `github.webhook.processed` | 監査 | [realtime.ts](../packages/application/src/realtime.ts) [dev-flow-use-cases.ts](../packages/application/src/work/dev-flow-use-cases.ts) |
| `github.webhook.signature_invalid` | 監査 | [dev-flow-use-cases.ts](../packages/application/src/work/dev-flow-use-cases.ts) |
| `inbox.created` | 監査 | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) [project-messages-use-cases.ts](../packages/application/src/work/project-messages-use-cases.ts) [task-followers-use-cases.ts](../packages/application/src/work/task-followers-use-cases.ts) [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `inbox.updated` | 監査 | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) |
| `instance.signup_policy.read.denied` | 監査 | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `instance.signup_policy.update.denied` | 監査 | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `instance.signup_policy.updated` | 監査 | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `investment.recovery.denied` | 監査 | [investment-workflow.ts](../packages/application/src/work/investment-workflow.ts) |
| `investment.save.denied` | 監査 | [portfolios-use-cases.ts](../packages/application/src/work/portfolios-use-cases.ts) |
| `investment.workflow.decide.denied` | 監査 | [investment-workflow.ts](../packages/application/src/work/investment-workflow.ts) |
| `maintenance.completionBackfill.denied` | 監査 | [completion-preflight.ts](../packages/persistence/common/src/completion-preflight.ts) |
| `maintenance.completionBackfill.succeeded` | 監査 | [completion-preflight.ts](../packages/persistence/common/src/completion-preflight.ts) |
| `maintenance.statusFieldRole.denied` | 監査 | [status-role.ts](../packages/persistence/common/src/status-role.ts) |
| `maintenance.statusFieldRole.succeeded` | 監査 | [status-role.ts](../packages/persistence/common/src/status-role.ts) |
| `mcp.control.changed` | 監査 | [index.ts](../apps/server/src/index.ts) |
| `mcp.disclosure.authorized` | 監査 | [disclosure.ts](../packages/integrations/mcp-sdk/src/disclosure.ts) |
| `note.create.denied` | 監査 | [use-cases.ts](../packages/features/knowledge/server/use-cases.ts) |
| `note.created` | 監査 | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) [use-cases.ts](../packages/features/knowledge/server/use-cases.ts) |
| `note.delete.denied` | 監査 | [use-cases.ts](../packages/features/knowledge/server/use-cases.ts) |
| `note.deleted` | 監査 | [use-cases.ts](../packages/features/knowledge/server/use-cases.ts) |
| `note.purged` | 監査 | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) |
| `note.read.denied` | 監査 | [use-cases.ts](../packages/features/knowledge/server/use-cases.ts) |
| `note.restored` | 監査 | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) [use-cases.ts](../packages/features/knowledge/server/use-cases.ts) |
| `note.update.denied` | 監査 | [use-cases.ts](../packages/features/knowledge/server/use-cases.ts) |
| `note.updated` | 監査 | [use-cases.ts](../packages/features/knowledge/server/use-cases.ts) |
| `notification.bounce.record.denied` | 監査 | [notification-use-cases.ts](../packages/application/src/work/notification-use-cases.ts) |
| `notification.email.bounce.reset` | 監査 | [notification-use-cases.ts](../packages/application/src/work/notification-use-cases.ts) |
| `notification.email.bounced` | 監査 | [notification-use-cases.ts](../packages/application/src/work/notification-use-cases.ts) |
| `notification.email.failed` | 監査 | [notification-use-cases.ts](../packages/application/src/work/notification-use-cases.ts) |
| `notification.email.sent` | 監査 | [notification-use-cases.ts](../packages/application/src/work/notification-use-cases.ts) |
| `notification.email.suppressed` | 監査 | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) [notification-use-cases.ts](../packages/application/src/work/notification-use-cases.ts) |
| `notification.preferences.updated` | 監査 | [notification-use-cases.ts](../packages/application/src/work/notification-use-cases.ts) |
| `operation.cancel.denied` | 監査 | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `operation.canceled` | 監査 | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `operation.execute.denied` | 監査 | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `operation.requested` | 配送 | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `personal_list.save.denied` | 監査 | [personal-lists.ts](../packages/application/src/work/personal-lists.ts) |
| `portfolio.briefing.publish.denied` | 監査 | [portfolio-insights.ts](../packages/application/src/work/portfolio-insights.ts) |
| `portfolio.create` | 監査 | [portfolios-use-cases.ts](../packages/application/src/work/portfolios-use-cases.ts) |
| `portfolio.created` | 監査 | [portfolios-use-cases.ts](../packages/application/src/work/portfolios-use-cases.ts) |
| `portfolio.delete` | 監査 | [portfolios-use-cases.ts](../packages/application/src/work/portfolios-use-cases.ts) |
| `portfolio.deleted` | 監査 | [portfolios-use-cases.ts](../packages/application/src/work/portfolios-use-cases.ts) |
| `portfolio.projects.update` | 監査 | [portfolios-use-cases.ts](../packages/application/src/work/portfolios-use-cases.ts) |
| `portfolio.projects.updated` | 監査 | [portfolios-use-cases.ts](../packages/application/src/work/portfolios-use-cases.ts) |
| `portfolio.update` | 監査 | [portfolios-use-cases.ts](../packages/application/src/work/portfolios-use-cases.ts) |
| `portfolio.updated` | 監査 | [portfolios-use-cases.ts](../packages/application/src/work/portfolios-use-cases.ts) |
| `project.archive.denied` | 監査 | [projects-use-cases.ts](../packages/application/src/work/projects-use-cases.ts) |
| `project.archived` | 監査 | [projects-use-cases.ts](../packages/application/src/work/projects-use-cases.ts) |
| `project.clone.denied` | 監査 | [projects-use-cases.ts](../packages/application/src/work/projects-use-cases.ts) |
| `project.create.denied` | 監査 | [projects-use-cases.ts](../packages/application/src/work/projects-use-cases.ts) [templates-use-cases.ts](../packages/application/src/work/templates-use-cases.ts) |
| `project.created` | 監査 | [projects-use-cases.ts](../packages/application/src/work/projects-use-cases.ts) [templates-use-cases.ts](../packages/application/src/work/templates-use-cases.ts) |
| `project.custom_field.create` | 監査 | [custom-fields-use-cases.ts](../packages/application/src/work/custom-fields-use-cases.ts) |
| `project.custom_field.created` | 監査 | [custom-fields-use-cases.ts](../packages/application/src/work/custom-fields-use-cases.ts) |
| `project.custom_field.delete` | 監査 | [custom-fields-use-cases.ts](../packages/application/src/work/custom-fields-use-cases.ts) |
| `project.custom_field.deleted` | 監査 | [custom-fields-use-cases.ts](../packages/application/src/work/custom-fields-use-cases.ts) |
| `project.custom_field.reorder` | 監査 | [custom-fields-use-cases.ts](../packages/application/src/work/custom-fields-use-cases.ts) |
| `project.custom_field.reordered` | 監査 | [custom-fields-use-cases.ts](../packages/application/src/work/custom-fields-use-cases.ts) |
| `project.custom_field.restore` | 監査 | [custom-fields-use-cases.ts](../packages/application/src/work/custom-fields-use-cases.ts) |
| `project.custom_field.restored` | 監査 | [custom-fields-use-cases.ts](../packages/application/src/work/custom-fields-use-cases.ts) |
| `project.custom_field.update` | 監査 | [custom-fields-use-cases.ts](../packages/application/src/work/custom-fields-use-cases.ts) |
| `project.custom_field.updated` | 監査 | [custom-fields-use-cases.ts](../packages/application/src/work/custom-fields-use-cases.ts) |
| `project.cycle.complete.denied` | 監査 | [dev-flow-use-cases.ts](../packages/application/src/work/dev-flow-use-cases.ts) |
| `project.cycle.completed` | 監査 | [dev-flow-use-cases.ts](../packages/application/src/work/dev-flow-use-cases.ts) |
| `project.cycle.create.denied` | 監査 | [dev-flow-use-cases.ts](../packages/application/src/work/dev-flow-use-cases.ts) |
| `project.cycle.created` | 監査 | [dev-flow-use-cases.ts](../packages/application/src/work/dev-flow-use-cases.ts) |
| `project.cycle.delete.denied` | 監査 | [dev-flow-use-cases.ts](../packages/application/src/work/dev-flow-use-cases.ts) |
| `project.cycle.deleted` | 監査 | [dev-flow-use-cases.ts](../packages/application/src/work/dev-flow-use-cases.ts) |
| `project.cycle.update.denied` | 監査 | [dev-flow-use-cases.ts](../packages/application/src/work/dev-flow-use-cases.ts) |
| `project.cycle.updated` | 監査 | [dev-flow-use-cases.ts](../packages/application/src/work/dev-flow-use-cases.ts) |
| `project.delete.denied` | 監査 | [projects-use-cases.ts](../packages/application/src/work/projects-use-cases.ts) |
| `project.deleted` | 監査 | [projects-use-cases.ts](../packages/application/src/work/projects-use-cases.ts) |
| `project.dev_enable.denied` | 監査 | [issue-keys-use-cases.ts](../packages/application/src/work/issue-keys-use-cases.ts) |
| `project.dev_enabled` | 監査 | [issue-keys-use-cases.ts](../packages/application/src/work/issue-keys-use-cases.ts) |
| `project.dev_settings.read.denied` | 監査 | [issue-keys-use-cases.ts](../packages/application/src/work/issue-keys-use-cases.ts) |
| `project.dev_settings.update.denied` | 監査 | [issue-keys-use-cases.ts](../packages/application/src/work/issue-keys-use-cases.ts) |
| `project.dev_settings.updated` | 監査 | [issue-keys-use-cases.ts](../packages/application/src/work/issue-keys-use-cases.ts) |
| `project.github_webhook.delete.denied` | 監査 | [dev-flow-use-cases.ts](../packages/application/src/work/dev-flow-use-cases.ts) |
| `project.github_webhook.deleted` | 監査 | [dev-flow-use-cases.ts](../packages/application/src/work/dev-flow-use-cases.ts) |
| `project.github_webhook.update.denied` | 監査 | [dev-flow-use-cases.ts](../packages/application/src/work/dev-flow-use-cases.ts) |
| `project.github_webhook.updated` | 監査 | [dev-flow-use-cases.ts](../packages/application/src/work/dev-flow-use-cases.ts) |
| `project.list.denied` | 監査 | [projects-use-cases.ts](../packages/application/src/work/projects-use-cases.ts) |
| `project.member.updated` | 監査 | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `project.message.created` | 監査 | [project-messages-use-cases.ts](../packages/application/src/work/project-messages-use-cases.ts) |
| `project.message.deleted` | 監査 | [project-messages-use-cases.ts](../packages/application/src/work/project-messages-use-cases.ts) |
| `project.message.reaction.added` | 監査 | [project-messages-use-cases.ts](../packages/application/src/work/project-messages-use-cases.ts) |
| `project.message.reaction.removed` | 監査 | [project-messages-use-cases.ts](../packages/application/src/work/project-messages-use-cases.ts) |
| `project.message.reply.created` | 監査 | [project-messages-use-cases.ts](../packages/application/src/work/project-messages-use-cases.ts) |
| `project.message.reply.deleted` | 監査 | [project-messages-use-cases.ts](../packages/application/src/work/project-messages-use-cases.ts) |
| `project.message.reply.updated` | 監査 | [project-messages-use-cases.ts](../packages/application/src/work/project-messages-use-cases.ts) |
| `project.message.updated` | 監査 | [project-messages-use-cases.ts](../packages/application/src/work/project-messages-use-cases.ts) |
| `project.message.write.denied` | 監査 | [project-messages-use-cases.ts](../packages/application/src/work/project-messages-use-cases.ts) |
| `project.overview.update.denied` | 監査 | [overview-use-cases.ts](../packages/application/src/work/overview-use-cases.ts) |
| `project.placements.changed` | 監査 | [task-placements.ts](../packages/application/src/work/task-placements.ts) |
| `project.read.denied` | 監査 | [projects-use-cases.ts](../packages/application/src/work/projects-use-cases.ts) [templates-use-cases.ts](../packages/application/src/work/templates-use-cases.ts) [ui-preferences-use-cases.ts](../packages/application/src/work/ui-preferences-use-cases.ts) |
| `project.restore.denied` | 監査 | [projects-use-cases.ts](../packages/application/src/work/projects-use-cases.ts) |
| `project.restored` | 監査 | [projects-use-cases.ts](../packages/application/src/work/projects-use-cases.ts) |
| `project.section.create.denied` | 監査 | [sections-use-cases.ts](../packages/application/src/work/sections-use-cases.ts) |
| `project.section.created` | 監査 | [sections-use-cases.ts](../packages/application/src/work/sections-use-cases.ts) |
| `project.section.delete.denied` | 監査 | [sections-use-cases.ts](../packages/application/src/work/sections-use-cases.ts) |
| `project.section.deleted` | 監査 | [sections-use-cases.ts](../packages/application/src/work/sections-use-cases.ts) |
| `project.section.read.denied` | 監査 | [sections-use-cases.ts](../packages/application/src/work/sections-use-cases.ts) |
| `project.section.reorder.denied` | 監査 | [sections-use-cases.ts](../packages/application/src/work/sections-use-cases.ts) |
| `project.section.reordered` | 監査 | [sections-use-cases.ts](../packages/application/src/work/sections-use-cases.ts) |
| `project.section.update.denied` | 監査 | [sections-use-cases.ts](../packages/application/src/work/sections-use-cases.ts) |
| `project.section.updated` | 監査 | [sections-use-cases.ts](../packages/application/src/work/sections-use-cases.ts) |
| `project.status.created` | 監査 | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `project.status.delete.denied` | 監査 | [issue-keys-use-cases.ts](../packages/application/src/work/issue-keys-use-cases.ts) |
| `project.status.deleted` | 監査 | [issue-keys-use-cases.ts](../packages/application/src/work/issue-keys-use-cases.ts) |
| `project.status.update.denied` | 監査 | [issue-keys-use-cases.ts](../packages/application/src/work/issue-keys-use-cases.ts) |
| `project.status.updated` | 監査 | [issue-keys-use-cases.ts](../packages/application/src/work/issue-keys-use-cases.ts) |
| `project.tasks.read.denied` | 監査 | [dev-flow-use-cases.ts](../packages/application/src/work/dev-flow-use-cases.ts) [tasks-use-cases.ts](../packages/application/src/work/tasks-use-cases.ts) |
| `project.update.denied` | 監査 | [projects-use-cases.ts](../packages/application/src/work/projects-use-cases.ts) |
| `project.updated` | 監査 | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) [overview-use-cases.ts](../packages/application/src/work/overview-use-cases.ts) [planning.ts](../packages/application/src/work/planning.ts) [projects-use-cases.ts](../packages/application/src/work/projects-use-cases.ts) |
| `project.view_tab.created` | 監査 | [ui-preferences-use-cases.ts](../packages/application/src/work/ui-preferences-use-cases.ts) |
| `project.view_tab.delete.denied` | 監査 | [ui-preferences-use-cases.ts](../packages/application/src/work/ui-preferences-use-cases.ts) |
| `project.view_tab.deleted` | 監査 | [ui-preferences-use-cases.ts](../packages/application/src/work/ui-preferences-use-cases.ts) |
| `project.view_tab.reordered` | 監査 | [ui-preferences-use-cases.ts](../packages/application/src/work/ui-preferences-use-cases.ts) |
| `project.view_tab.updated` | 監査 | [custom-fields-use-cases.ts](../packages/application/src/work/custom-fields-use-cases.ts) [ui-preferences-use-cases.ts](../packages/application/src/work/ui-preferences-use-cases.ts) |
| `project.view_tab.write.denied` | 監査 | [ui-preferences-use-cases.ts](../packages/application/src/work/ui-preferences-use-cases.ts) |
| `project_template.applied` | 監査 | [templates-use-cases.ts](../packages/application/src/work/templates-use-cases.ts) |
| `project_template.create.denied` | 監査 | [templates-use-cases.ts](../packages/application/src/work/templates-use-cases.ts) |
| `project_template.created` | 監査 | [templates-use-cases.ts](../packages/application/src/work/templates-use-cases.ts) |
| `project_template.delete.denied` | 監査 | [templates-use-cases.ts](../packages/application/src/work/templates-use-cases.ts) |
| `project_template.deleted` | 監査 | [templates-use-cases.ts](../packages/application/src/work/templates-use-cases.ts) |
| `project_template.update.denied` | 監査 | [templates-use-cases.ts](../packages/application/src/work/templates-use-cases.ts) |
| `project_template.updated` | 監査 | [templates-use-cases.ts](../packages/application/src/work/templates-use-cases.ts) |
| `realtime.subscribe.denied` | 監査 | [realtime.ts](../packages/application/src/realtime.ts) |
| `rule.definition.published` | 監査 | [rule-publication-use-cases.ts](../packages/application/src/work/rule-publication-use-cases.ts) |
| `rule.publish.denied` | 監査 | [rule-publication-use-cases.ts](../packages/application/src/work/rule-publication-use-cases.ts) |
| `schedule.cron.triggered` | 監査 | [schedule-use-cases.ts](../packages/application/src/work/schedule-use-cases.ts) |
| `schedule.job.created` | 監査 | [schedule-use-cases.ts](../packages/application/src/work/schedule-use-cases.ts) |
| `schedule.job.deleted` | 監査 | [schedule-use-cases.ts](../packages/application/src/work/schedule-use-cases.ts) |
| `schedule.job.denied` | 監査 | [schedule-use-cases.ts](../packages/application/src/work/schedule-use-cases.ts) |
| `schedule.job.skipped` | 監査 | [schedule-use-cases.ts](../packages/application/src/work/schedule-use-cases.ts) |
| `schedule.job.updated` | 監査 | [schedule-use-cases.ts](../packages/application/src/work/schedule-use-cases.ts) |
| `task.activity` | 表示 | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) |
| `task.activity.read.denied` | 監査 | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) |
| `task.approval.cancel.denied` | 監査 | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) |
| `task.approval.cancelled` | 監査 | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `task.approval.decide.denied` | 監査 | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) |
| `task.approval.decided` | 監査 | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `task.approval.read.denied` | 監査 | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) |
| `task.approval.request.denied` | 監査 | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) |
| `task.approval.requested` | 監査 | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `task.bulk_deleted` | 監査 | [bulk-tasks-use-cases.ts](../packages/application/src/work/bulk-tasks-use-cases.ts) |
| `task.bulk_edit.denied` | 監査 | [bulk-tasks-use-cases.ts](../packages/application/src/work/bulk-tasks-use-cases.ts) |
| `task.bulk_updated` | 監査 | [bulk-tasks-use-cases.ts](../packages/application/src/work/bulk-tasks-use-cases.ts) [dev-flow-use-cases.ts](../packages/application/src/work/dev-flow-use-cases.ts) |
| `task.changeSetApplied` | 監査 | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `task.comment.create.denied` | 監査 | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) |
| `task.comment.created` | 監査 | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) |
| `task.comment.delete.denied` | 監査 | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) |
| `task.comment.deleted` | 監査 | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) |
| `task.comment.reaction.add.denied` | 監査 | [task-reactions-use-cases.ts](../packages/application/src/work/task-reactions-use-cases.ts) |
| `task.comment.reaction.remove.denied` | 監査 | [task-reactions-use-cases.ts](../packages/application/src/work/task-reactions-use-cases.ts) |
| `task.comment.reaction.updated` | 監査 | [task-reactions-use-cases.ts](../packages/application/src/work/task-reactions-use-cases.ts) |
| `task.comment.read.denied` | 監査 | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) |
| `task.comment.update.denied` | 監査 | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) |
| `task.comment.updated` | 監査 | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) |
| `task.copy.denied` | 監査 | [tasks-use-cases.ts](../packages/application/src/work/tasks-use-cases.ts) |
| `task.create.denied` | 監査 | [tasks-use-cases.ts](../packages/application/src/work/tasks-use-cases.ts) [templates-use-cases.ts](../packages/application/src/work/templates-use-cases.ts) |
| `task.created` | 監査 | [issue-keys-use-cases.ts](../packages/application/src/work/issue-keys-use-cases.ts) |
| `task.csv_import.denied` | 監査 | [csv-use-cases.ts](../packages/application/src/work/csv-use-cases.ts) |
| `task.csv_imported` | 監査 | [realtime.ts](../packages/application/src/realtime.ts) [csv-use-cases.ts](../packages/application/src/work/csv-use-cases.ts) |
| `task.custom_fields.update` | 監査 | [custom-fields-use-cases.ts](../packages/application/src/work/custom-fields-use-cases.ts) |
| `task.custom_fields.updated` | 監査 | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) [custom-fields-use-cases.ts](../packages/application/src/work/custom-fields-use-cases.ts) |
| `task.delete.denied` | 監査 | [tasks-use-cases.ts](../packages/application/src/work/tasks-use-cases.ts) |
| `task.deleted` | 監査 | [realtime.ts](../packages/application/src/realtime.ts) [tasks-use-cases.ts](../packages/application/src/work/tasks-use-cases.ts) |
| `task.dependency.create.denied` | 監査 | [dependencies-use-cases.ts](../packages/application/src/work/dependencies-use-cases.ts) |
| `task.dependency.created` | 監査 | [dependencies-use-cases.ts](../packages/application/src/work/dependencies-use-cases.ts) |
| `task.dependency.delete.denied` | 監査 | [dependencies-use-cases.ts](../packages/application/src/work/dependencies-use-cases.ts) |
| `task.dependency.deleted` | 監査 | [dependencies-use-cases.ts](../packages/application/src/work/dependencies-use-cases.ts) |
| `task.due.before_1h` | 監査 | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) [schedule-use-cases.ts](../packages/application/src/work/schedule-use-cases.ts) |
| `task.due.overdue` | 監査 | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) [schedule-use-cases.ts](../packages/application/src/work/schedule-use-cases.ts) |
| `task.due.today` | 監査 | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) [schedule-use-cases.ts](../packages/application/src/work/schedule-use-cases.ts) |
| `task.dueDateChanged` | 監査 | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `task.follower.add.denied` | 監査 | [task-followers-use-cases.ts](../packages/application/src/work/task-followers-use-cases.ts) |
| `task.follower.remove.denied` | 監査 | [task-followers-use-cases.ts](../packages/application/src/work/task-followers-use-cases.ts) |
| `task.followers.updated` | 監査 | [task-followers-use-cases.ts](../packages/application/src/work/task-followers-use-cases.ts) |
| `task.manual` | 監査 | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) [schedule-use-cases.ts](../packages/application/src/work/schedule-use-cases.ts) |
| `task.move.denied` | 監査 | [tasks-use-cases.ts](../packages/application/src/work/tasks-use-cases.ts) |
| `task.moved` | 監査 | [tasks-use-cases.ts](../packages/application/src/work/tasks-use-cases.ts) |
| `task.priority.denied` | 監査 | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) |
| `task.purge.denied` | 監査 | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) |
| `task.purged` | 監査 | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) |
| `task.reaction.remove.denied` | 監査 | [task-reactions-use-cases.ts](../packages/application/src/work/task-reactions-use-cases.ts) |
| `task.reaction.updated` | 監査 | [task-reactions-use-cases.ts](../packages/application/src/work/task-reactions-use-cases.ts) |
| `task.read.denied` | 監査 | [dependencies-use-cases.ts](../packages/application/src/work/dependencies-use-cases.ts) [project-messages-use-cases.ts](../packages/application/src/work/project-messages-use-cases.ts) [shared.ts](../packages/application/src/work/shared.ts) [tasks-use-cases.ts](../packages/application/src/work/tasks-use-cases.ts) [templates-use-cases.ts](../packages/application/src/work/templates-use-cases.ts) |
| `task.removed` | リアルタイム | [realtime.ts](../packages/application/src/realtime.ts) |
| `task.restore.denied` | 監査 | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) |
| `task.restored` | 監査 | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) |
| `task.search.denied` | 監査 | [tasks-use-cases.ts](../packages/application/src/work/tasks-use-cases.ts) |
| `task.source.deleted` | 監査 | [integration-tasks.ts](../packages/application/src/work/integration-tasks.ts) |
| `task.source.resolved` | 監査 | [integration-tasks.ts](../packages/application/src/work/integration-tasks.ts) |
| `task.stalled.detected` | 監査 | [schedule-use-cases.ts](../packages/application/src/work/schedule-use-cases.ts) |
| `task.start.denied` | 監査 | [task-start-use-case.ts](../packages/application/src/work/task-start-use-case.ts) |
| `task.started` | 監査 | [task-start-use-case.ts](../packages/application/src/work/task-start-use-case.ts) |
| `task.timeline.bookmark.update.denied` | 監査 | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) |
| `task.timeline.read.denied` | 監査 | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) |
| `task.timeline.submission.read.denied` | 監査 | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) |
| `task.triage.decide.denied` | 監査 | [dev-flow-use-cases.ts](../packages/application/src/work/dev-flow-use-cases.ts) |
| `task.triage.decided` | 監査 | [realtime.ts](../packages/application/src/realtime.ts) [dev-flow-use-cases.ts](../packages/application/src/work/dev-flow-use-cases.ts) |
| `task.update.denied` | 監査 | [tasks-use-cases.ts](../packages/application/src/work/tasks-use-cases.ts) |
| `task.updated` | 監査 | [realtime.ts](../packages/application/src/realtime.ts) [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) [bulk-tasks-use-cases.ts](../packages/application/src/work/bulk-tasks-use-cases.ts) [dev-flow-use-cases.ts](../packages/application/src/work/dev-flow-use-cases.ts) [tasks-use-cases.ts](../packages/application/src/work/tasks-use-cases.ts) [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `task_recurrence.deleted` | 監査 | [recurrence-use-cases.ts](../packages/application/src/work/recurrence-use-cases.ts) |
| `task_recurrence.denied` | 監査 | [recurrence-use-cases.ts](../packages/application/src/work/recurrence-use-cases.ts) |
| `task_recurrence.triggered` | 監査 | [recurrence-use-cases.ts](../packages/application/src/work/recurrence-use-cases.ts) |
| `task_recurrence.upserted` | 監査 | [recurrence-use-cases.ts](../packages/application/src/work/recurrence-use-cases.ts) |
| `task_template.applied` | 監査 | [templates-use-cases.ts](../packages/application/src/work/templates-use-cases.ts) |
| `task_template.create.denied` | 監査 | [templates-use-cases.ts](../packages/application/src/work/templates-use-cases.ts) |
| `task_template.created` | 監査 | [templates-use-cases.ts](../packages/application/src/work/templates-use-cases.ts) |
| `task_template.delete.denied` | 監査 | [templates-use-cases.ts](../packages/application/src/work/templates-use-cases.ts) |
| `task_template.deleted` | 監査 | [templates-use-cases.ts](../packages/application/src/work/templates-use-cases.ts) |
| `task_template.updated` | 監査 | [templates-use-cases.ts](../packages/application/src/work/templates-use-cases.ts) |
| `user.disable.denied` | 監査 | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `user.disabled` | 監査 | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `user.enable.denied` | 監査 | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `user.enabled` | 監査 | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `user.out_of_office.updated` | 監査 | [profile-use-cases.ts](../packages/application/src/work/profile-use-cases.ts) |
| `user.password_reset.completed` | 監査 | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `user.password_reset.denied` | 監査 | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `user.password_reset_token.denied` | 監査 | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `user.password_reset_token.issued` | 監査 | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `user.preferences.updated` | 監査 | [ui-preferences-use-cases.ts](../packages/application/src/work/ui-preferences-use-cases.ts) |
| `user.profile.updated` | 監査 | [profile-use-cases.ts](../packages/application/src/work/profile-use-cases.ts) |
| `user_capacity.update` | 監査 | [portfolios-use-cases.ts](../packages/application/src/work/portfolios-use-cases.ts) |
| `user_capacity.updated` | 監査 | [portfolios-use-cases.ts](../packages/application/src/work/portfolios-use-cases.ts) |
| `workspace.create.denied` | 監査 | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `workspace.created` | 監査 | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `workspace.custom_field.create.denied` | 監査 | [custom-fields-use-cases.ts](../packages/application/src/work/custom-fields-use-cases.ts) |
| `workspace.custom_field.created` | 監査 | [custom-fields-use-cases.ts](../packages/application/src/work/custom-fields-use-cases.ts) |
| `workspace.custom_field.delete.denied` | 監査 | [custom-fields-use-cases.ts](../packages/application/src/work/custom-fields-use-cases.ts) |
| `workspace.custom_field.deleted` | 監査 | [custom-fields-use-cases.ts](../packages/application/src/work/custom-fields-use-cases.ts) |
| `workspace.custom_field.update.denied` | 監査 | [custom-fields-use-cases.ts](../packages/application/src/work/custom-fields-use-cases.ts) |
| `workspace.custom_field.updated` | 監査 | [custom-fields-use-cases.ts](../packages/application/src/work/custom-fields-use-cases.ts) |
| `workspace.invitation.accepted` | 監査 | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `workspace.invitation.create.denied` | 監査 | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `workspace.invitation.created` | 監査 | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `workspace.invitation.denied` | 監査 | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `workspace.invitation.revoke.denied` | 監査 | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `workspace.invitation.revoked` | 監査 | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `workspace.member.add.denied` | 監査 | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `workspace.member.added` | 監査 | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `workspace.member.remove.denied` | 監査 | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `workspace.member.removed` | 監査 | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `workspace.member.role_update.denied` | 監査 | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `workspace.member.role_updated` | 監査 | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `workspace.member.updated` | 監査 | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) [profile-use-cases.ts](../packages/application/src/work/profile-use-cases.ts) |
| `workspace.search.denied` | 監査 | [search-use-cases.ts](../packages/application/src/work/search-use-cases.ts) |
| `workspace.settings.read.denied` | 監査 | [issue-keys-use-cases.ts](../packages/application/src/work/issue-keys-use-cases.ts) |
| `workspace.settings.update.denied` | 監査 | [issue-keys-use-cases.ts](../packages/application/src/work/issue-keys-use-cases.ts) |
| `workspace.settings.updated` | 監査 | [issue-keys-use-cases.ts](../packages/application/src/work/issue-keys-use-cases.ts) |
| `式 APPROVAL_DECISION_EVENT_TYPE` | 式 | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts)（定数 → approval.decision.committed） |
| `式 APPROVAL_DELEGATION_CREATED_EVENT_TYPE` | 式 | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts)（定数 → approval.delegation.created） |
| `式 APPROVAL_DELEGATION_REVOKED_EVENT_TYPE` | 式 | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts)（定数 → approval.delegation.revoked） |
| `式 APPROVAL_REASSIGNED_EVENT_TYPE` | 式 | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts)（定数 → approval.reassigned） |
| `式 AUDIT_EXPORTED_EVENT_TYPE` | 式 | [audit.ts](../packages/application/src/audit.ts)（定数 → audit.exported） |
| `式 AUDIT_READ_DENIED_EVENT_TYPE` | 式 | [audit.ts](../packages/application/src/audit.ts)（定数 → audit.read.denied） |
| `式 AUTOMATION_RESULT_EVENT_MAP[decision]` | 式 | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts)（対応表候補 keep → automation.keep、undo → automation.undo） |
| `式 AUTOMATION_RESULT_EVENT_MAP[outcome]` | 式 | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts)（対応表候補 applied → automation.applied、denied → automation.denied、skipped → automation.skipped） |
| `式 AUTOMATION_RESULT_EVENT_MAP[status]` | 式 | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts)（対応表候補 denied → automation.denied、prepared → automation.prepared、skipped → automation.skipped） |
| `式 CHANGE_SET_APPLIED_EVENT_TYPE` | 式 | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts)（定数 → task.changeSetApplied） |
| `式 CHANGE_SET_REQUESTED_EVENT_TYPE` | 式 | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts)（定数 → changeSet.requested） |
| `式 DUE_CHANGE_REQUESTED_EVENT_TYPE` | 式 | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts)（定数 → dueChange.requested） |
| `式 DUE_DATE_CHANGED_EVENT_TYPE` | 式 | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts)（定数 → task.dueDateChanged） |
| `式 DUE_TRIGGER_EVENT_MAP[triggerKind]` | 式 | [schedule-use-cases.ts](../packages/application/src/work/schedule-use-cases.ts)（対応表候補 due_before_1h → task.due.before_1h、due_overdue → task.due.overdue、due_today → task.due.today） |
| `式 OPERATION_CANCELED_EVENT_TYPE` | 式 | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts)（定数 → operation.canceled） |
| `式 OPERATION_REQUESTED_DELIVERY_EVENT_TYPE` | 式 | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts)（定数 → operation.requested） |
| `式 RULE_OPERATION_EVENT_MAP[op]` | 式 | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts)（対応表候補 publish → automation.rule.publish、resume → automation.rule.resume、stop → automation.rule.stop） |
| `式 ev.eventType as RealtimeChangeKind` | 式 | [realtime.ts](../packages/application/src/realtime.ts)（値の受け渡し） |
| `式 event.eventType` | 式 | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts)（値の受け渡し） [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts)（値の受け渡し） |
| `式 eventType` | 式 | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts)（値の受け渡し） |
| `式 input.eventType` | 式 | [attachments.ts](../packages/application/src/attachments.ts)（値の受け渡し） [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts)（値の受け渡し） [ai-use-cases.ts](../packages/application/src/work/ai-use-cases.ts)（値の受け渡し） [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts)（値の受け渡し） [use-cases.ts](../packages/features/knowledge/server/use-cases.ts)（値の受け渡し） |
| `式 key.slice("eventType.".length)` | 式 | [index.ts](../packages/features/task-timeline/browser/index.ts)（表示辞書のキー） |
| `式 params.eventType` | 式 | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts)（値の受け渡し） [shared.ts](../packages/application/src/work/shared.ts)（値の受け渡し） |
| `式 record.eventType` | 式 | [shared.ts](../packages/application/src/work/shared.ts)（値の受け渡し） |
| `式 row.event_type` | 式 | [automation.ts](../packages/persistence/common/src/repositories/automation.ts)（値の受け渡し） [outbox-and-realtime.ts](../packages/persistence/common/src/repositories/outbox-and-realtime.ts)（値の受け渡し） [shared.ts](../packages/persistence/common/src/repositories/shared.ts)（値の受け渡し） [task-activity.ts](../packages/persistence/common/src/task-activity.ts)（値の受け渡し） |
