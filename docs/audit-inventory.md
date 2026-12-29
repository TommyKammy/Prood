# イベント種別と参照元

scripts/audit-inventory.mjs で生成。eventType を持つオブジェクトを広く収集し、転送処理やリアルタイム専用も含める。動的な種別は呼出引数と対応表から展開し、中継や定数参照は式として併記する。全種別に共通の保存規則を適用する。

| 種別または式 | 定義・参照 |
|---|---|
| `admin.accesskit_status.read.denied` | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `admin.bootstrap.completed` | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `admin.bootstrap.denied` | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `admin.bootstrap_token.denied` | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `admin.bootstrap_token.issued` | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `admin.created` | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `ai.execution.completed` | [ai-use-cases.ts](../packages/application/src/work/ai-use-cases.ts) |
| `ai.execution.denied` | [ai-use-cases.ts](../packages/application/src/work/ai-use-cases.ts) |
| `ai.execution.dispatch_authorized` | [ai-use-cases.ts](../packages/application/src/work/ai-use-cases.ts) |
| `ai.execution.failed` | [ai-use-cases.ts](../packages/application/src/work/ai-use-cases.ts) |
| `ai.settings.update.denied` | [ai-use-cases.ts](../packages/application/src/work/ai-use-cases.ts) |
| `ai.settings.updated` | [ai-use-cases.ts](../packages/application/src/work/ai-use-cases.ts) |
| `approval.answer.denied` | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `approval.cancel.denied` | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `approval.command.read.denied` | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `approval.decision.committed` | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `approval.delegate.denied` | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `approval.delegation.created` | [profile-use-cases.ts](../packages/application/src/work/profile-use-cases.ts) [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `approval.delegation.list.denied` | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `approval.delegation.revoked` | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) [profile-use-cases.ts](../packages/application/src/work/profile-use-cases.ts) [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `approval.list.denied` | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `approval.operation.execute.denied` | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `approval.read.denied` | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `approval.reassign.denied` | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `approval.reassigned` | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `approval.revoke.denied` | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `approval.snapshot.read.denied` | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `attachment.delete.denied` | [attachments.ts](../packages/application/src/attachments.ts) |
| `attachment.deleted` | [attachments.ts](../packages/application/src/attachments.ts) |
| `attachment.download.denied` | [attachments.ts](../packages/application/src/attachments.ts) |
| `attachment.downloaded` | [attachments.ts](../packages/application/src/attachments.ts) |
| `attachment.restore.denied` | [attachments.ts](../packages/application/src/attachments.ts) |
| `attachment.restored` | [attachments.ts](../packages/application/src/attachments.ts) |
| `attachment.upload.denied` | [attachments.ts](../packages/application/src/attachments.ts) |
| `attachment.uploaded` | [attachments.ts](../packages/application/src/attachments.ts) |
| `audit.exported` | [audit.ts](../packages/application/src/audit.ts) |
| `audit.read.denied` | [audit.ts](../packages/application/src/audit.ts) |
| `auth.break_glass.denied` | [projects-use-cases.ts](../packages/application/src/work/projects-use-cases.ts) |
| `auth.break_glass.succeeded` | [projects-use-cases.ts](../packages/application/src/work/projects-use-cases.ts) |
| `auth.failed` | [projects-use-cases.ts](../packages/application/src/work/projects-use-cases.ts) |
| `automation.applied` | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) |
| `automation.denied` | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) |
| `automation.http.failed` | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) |
| `automation.http.succeeded` | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) |
| `automation.keep` | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) |
| `automation.notification.sent` | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) |
| `automation.prepared` | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) |
| `automation.review` | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) |
| `automation.rule.check_grants` | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) |
| `automation.rule.cloned_paused` | [project-reuse-helpers.ts](../packages/application/src/work/project-reuse-helpers.ts) |
| `automation.rule.preview` | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) |
| `automation.rule.preview_resume` | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) |
| `automation.rule.publish` | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) |
| `automation.rule.publish.denied` | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) |
| `automation.rule.resume` | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) |
| `automation.rule.stop` | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) |
| `automation.skipped` | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) |
| `automation.undo` | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) |
| `business_app.access.allowed` | [business-app-auth.ts](../packages/application/src/business-app-auth.ts) |
| `business_app.access.denied` | [business-app-auth.ts](../packages/application/src/business-app-auth.ts) |
| `business_app.changed` | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `business_app.manage.denied` | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `business_app.operation.denied` | [business-app-operations.ts](../packages/application/src/business-app-operations.ts) |
| `business_app.operation.succeeded` | [business-app-operations.ts](../packages/application/src/business-app-operations.ts) |
| `business_app.token.denied` | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `business_app.token.issued` | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `changeSet.list.denied` | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `changeSet.read.denied` | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `changeSet.request.denied` | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `changeSet.requested` | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `comment.created` | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) |
| `csv_export.delivered` | [csv-use-cases.ts](../packages/application/src/work/csv-use-cases.ts) |
| `csv_export.denied` | [csv-use-cases.ts](../packages/application/src/work/csv-use-cases.ts) |
| `csv_export.generated` | [csv-use-cases.ts](../packages/application/src/work/csv-use-cases.ts) |
| `csv_export.started` | [csv-use-cases.ts](../packages/application/src/work/csv-use-cases.ts) |
| `dueChange.read.denied` | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `dueChange.request.denied` | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `dueChange.requested` | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `dueChange.withdraw.denied` | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `github.webhook.processed` | [realtime.ts](../packages/application/src/realtime.ts) [dev-flow-use-cases.ts](../packages/application/src/work/dev-flow-use-cases.ts) |
| `github.webhook.signature_invalid` | [dev-flow-use-cases.ts](../packages/application/src/work/dev-flow-use-cases.ts) |
| `inbox.created` | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) [project-messages-use-cases.ts](../packages/application/src/work/project-messages-use-cases.ts) [task-followers-use-cases.ts](../packages/application/src/work/task-followers-use-cases.ts) [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `inbox.updated` | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) |
| `instance.signup_policy.read.denied` | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `instance.signup_policy.update.denied` | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `instance.signup_policy.updated` | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `maintenance.completionBackfill.denied` | [completion-preflight.ts](../packages/persistence/common/src/completion-preflight.ts) |
| `maintenance.completionBackfill.succeeded` | [completion-preflight.ts](../packages/persistence/common/src/completion-preflight.ts) |
| `maintenance.statusFieldRole.denied` | [status-role.ts](../packages/persistence/common/src/status-role.ts) |
| `maintenance.statusFieldRole.succeeded` | [status-role.ts](../packages/persistence/common/src/status-role.ts) |
| `mcp.control.changed` | [index.ts](../apps/server/src/index.ts) |
| `mcp.disclosure.authorized` | [disclosure.ts](../packages/integrations/mcp-sdk/src/disclosure.ts) |
| `note.create.denied` | [use-cases.ts](../packages/features/knowledge/server/use-cases.ts) |
| `note.created` | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) [use-cases.ts](../packages/features/knowledge/server/use-cases.ts) |
| `note.delete.denied` | [use-cases.ts](../packages/features/knowledge/server/use-cases.ts) |
| `note.deleted` | [use-cases.ts](../packages/features/knowledge/server/use-cases.ts) |
| `note.purged` | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) |
| `note.restored` | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) [use-cases.ts](../packages/features/knowledge/server/use-cases.ts) |
| `note.update.denied` | [use-cases.ts](../packages/features/knowledge/server/use-cases.ts) |
| `note.updated` | [use-cases.ts](../packages/features/knowledge/server/use-cases.ts) |
| `notification.email.bounce.reset` | [notification-use-cases.ts](../packages/application/src/work/notification-use-cases.ts) |
| `notification.email.bounced` | [notification-use-cases.ts](../packages/application/src/work/notification-use-cases.ts) |
| `notification.email.failed` | [notification-use-cases.ts](../packages/application/src/work/notification-use-cases.ts) |
| `notification.email.sent` | [notification-use-cases.ts](../packages/application/src/work/notification-use-cases.ts) |
| `notification.email.suppressed` | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) [notification-use-cases.ts](../packages/application/src/work/notification-use-cases.ts) |
| `notification.preferences.updated` | [notification-use-cases.ts](../packages/application/src/work/notification-use-cases.ts) |
| `operation.cancel.denied` | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `operation.canceled` | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `operation.execute.denied` | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `operation.requested` | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `portfolio.create` | [portfolios-use-cases.ts](../packages/application/src/work/portfolios-use-cases.ts) |
| `portfolio.created` | [portfolios-use-cases.ts](../packages/application/src/work/portfolios-use-cases.ts) |
| `portfolio.delete` | [portfolios-use-cases.ts](../packages/application/src/work/portfolios-use-cases.ts) |
| `portfolio.deleted` | [portfolios-use-cases.ts](../packages/application/src/work/portfolios-use-cases.ts) |
| `portfolio.projects.update` | [portfolios-use-cases.ts](../packages/application/src/work/portfolios-use-cases.ts) |
| `portfolio.projects.updated` | [portfolios-use-cases.ts](../packages/application/src/work/portfolios-use-cases.ts) |
| `portfolio.update` | [portfolios-use-cases.ts](../packages/application/src/work/portfolios-use-cases.ts) |
| `portfolio.updated` | [portfolios-use-cases.ts](../packages/application/src/work/portfolios-use-cases.ts) |
| `project.archive.denied` | [projects-use-cases.ts](../packages/application/src/work/projects-use-cases.ts) |
| `project.archived` | [projects-use-cases.ts](../packages/application/src/work/projects-use-cases.ts) |
| `project.clone.denied` | [projects-use-cases.ts](../packages/application/src/work/projects-use-cases.ts) |
| `project.create.denied` | [projects-use-cases.ts](../packages/application/src/work/projects-use-cases.ts) [templates-use-cases.ts](../packages/application/src/work/templates-use-cases.ts) |
| `project.created` | [projects-use-cases.ts](../packages/application/src/work/projects-use-cases.ts) [templates-use-cases.ts](../packages/application/src/work/templates-use-cases.ts) |
| `project.custom_field.create` | [custom-fields-use-cases.ts](../packages/application/src/work/custom-fields-use-cases.ts) |
| `project.custom_field.created` | [custom-fields-use-cases.ts](../packages/application/src/work/custom-fields-use-cases.ts) |
| `project.custom_field.delete` | [custom-fields-use-cases.ts](../packages/application/src/work/custom-fields-use-cases.ts) |
| `project.custom_field.deleted` | [custom-fields-use-cases.ts](../packages/application/src/work/custom-fields-use-cases.ts) |
| `project.custom_field.reorder` | [custom-fields-use-cases.ts](../packages/application/src/work/custom-fields-use-cases.ts) |
| `project.custom_field.reordered` | [custom-fields-use-cases.ts](../packages/application/src/work/custom-fields-use-cases.ts) |
| `project.custom_field.restore` | [custom-fields-use-cases.ts](../packages/application/src/work/custom-fields-use-cases.ts) |
| `project.custom_field.restored` | [custom-fields-use-cases.ts](../packages/application/src/work/custom-fields-use-cases.ts) |
| `project.custom_field.update` | [custom-fields-use-cases.ts](../packages/application/src/work/custom-fields-use-cases.ts) |
| `project.custom_field.updated` | [custom-fields-use-cases.ts](../packages/application/src/work/custom-fields-use-cases.ts) |
| `project.cycle.complete.denied` | [dev-flow-use-cases.ts](../packages/application/src/work/dev-flow-use-cases.ts) |
| `project.cycle.completed` | [dev-flow-use-cases.ts](../packages/application/src/work/dev-flow-use-cases.ts) |
| `project.cycle.create.denied` | [dev-flow-use-cases.ts](../packages/application/src/work/dev-flow-use-cases.ts) |
| `project.cycle.created` | [dev-flow-use-cases.ts](../packages/application/src/work/dev-flow-use-cases.ts) |
| `project.cycle.delete.denied` | [dev-flow-use-cases.ts](../packages/application/src/work/dev-flow-use-cases.ts) |
| `project.cycle.deleted` | [dev-flow-use-cases.ts](../packages/application/src/work/dev-flow-use-cases.ts) |
| `project.cycle.update.denied` | [dev-flow-use-cases.ts](../packages/application/src/work/dev-flow-use-cases.ts) |
| `project.cycle.updated` | [dev-flow-use-cases.ts](../packages/application/src/work/dev-flow-use-cases.ts) |
| `project.delete.denied` | [projects-use-cases.ts](../packages/application/src/work/projects-use-cases.ts) |
| `project.deleted` | [projects-use-cases.ts](../packages/application/src/work/projects-use-cases.ts) |
| `project.dev_enable.denied` | [issue-keys-use-cases.ts](../packages/application/src/work/issue-keys-use-cases.ts) |
| `project.dev_enabled` | [issue-keys-use-cases.ts](../packages/application/src/work/issue-keys-use-cases.ts) |
| `project.dev_settings.read.denied` | [issue-keys-use-cases.ts](../packages/application/src/work/issue-keys-use-cases.ts) |
| `project.dev_settings.update.denied` | [issue-keys-use-cases.ts](../packages/application/src/work/issue-keys-use-cases.ts) |
| `project.dev_settings.updated` | [issue-keys-use-cases.ts](../packages/application/src/work/issue-keys-use-cases.ts) |
| `project.github_webhook.delete.denied` | [dev-flow-use-cases.ts](../packages/application/src/work/dev-flow-use-cases.ts) |
| `project.github_webhook.deleted` | [dev-flow-use-cases.ts](../packages/application/src/work/dev-flow-use-cases.ts) |
| `project.github_webhook.update.denied` | [dev-flow-use-cases.ts](../packages/application/src/work/dev-flow-use-cases.ts) |
| `project.github_webhook.updated` | [dev-flow-use-cases.ts](../packages/application/src/work/dev-flow-use-cases.ts) |
| `project.list.denied` | [projects-use-cases.ts](../packages/application/src/work/projects-use-cases.ts) |
| `project.member.updated` | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `project.message.created` | [project-messages-use-cases.ts](../packages/application/src/work/project-messages-use-cases.ts) |
| `project.message.deleted` | [project-messages-use-cases.ts](../packages/application/src/work/project-messages-use-cases.ts) |
| `project.message.reaction.added` | [project-messages-use-cases.ts](../packages/application/src/work/project-messages-use-cases.ts) |
| `project.message.reaction.removed` | [project-messages-use-cases.ts](../packages/application/src/work/project-messages-use-cases.ts) |
| `project.message.reply.created` | [project-messages-use-cases.ts](../packages/application/src/work/project-messages-use-cases.ts) |
| `project.message.reply.deleted` | [project-messages-use-cases.ts](../packages/application/src/work/project-messages-use-cases.ts) |
| `project.message.reply.updated` | [project-messages-use-cases.ts](../packages/application/src/work/project-messages-use-cases.ts) |
| `project.message.updated` | [project-messages-use-cases.ts](../packages/application/src/work/project-messages-use-cases.ts) |
| `project.placements.changed` | [task-placements.ts](../packages/application/src/work/task-placements.ts) |
| `project.read.denied` | [projects-use-cases.ts](../packages/application/src/work/projects-use-cases.ts) |
| `project.restore.denied` | [projects-use-cases.ts](../packages/application/src/work/projects-use-cases.ts) |
| `project.restored` | [projects-use-cases.ts](../packages/application/src/work/projects-use-cases.ts) |
| `project.section.create.denied` | [sections-use-cases.ts](../packages/application/src/work/sections-use-cases.ts) |
| `project.section.created` | [sections-use-cases.ts](../packages/application/src/work/sections-use-cases.ts) |
| `project.section.delete.denied` | [sections-use-cases.ts](../packages/application/src/work/sections-use-cases.ts) |
| `project.section.deleted` | [sections-use-cases.ts](../packages/application/src/work/sections-use-cases.ts) |
| `project.section.read.denied` | [sections-use-cases.ts](../packages/application/src/work/sections-use-cases.ts) |
| `project.section.reorder.denied` | [sections-use-cases.ts](../packages/application/src/work/sections-use-cases.ts) |
| `project.section.reordered` | [sections-use-cases.ts](../packages/application/src/work/sections-use-cases.ts) |
| `project.section.update.denied` | [sections-use-cases.ts](../packages/application/src/work/sections-use-cases.ts) |
| `project.section.updated` | [sections-use-cases.ts](../packages/application/src/work/sections-use-cases.ts) |
| `project.status.created` | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `project.status.delete.denied` | [issue-keys-use-cases.ts](../packages/application/src/work/issue-keys-use-cases.ts) |
| `project.status.deleted` | [issue-keys-use-cases.ts](../packages/application/src/work/issue-keys-use-cases.ts) |
| `project.status.update.denied` | [issue-keys-use-cases.ts](../packages/application/src/work/issue-keys-use-cases.ts) |
| `project.status.updated` | [issue-keys-use-cases.ts](../packages/application/src/work/issue-keys-use-cases.ts) |
| `project.tasks.read.denied` | [dev-flow-use-cases.ts](../packages/application/src/work/dev-flow-use-cases.ts) [tasks-use-cases.ts](../packages/application/src/work/tasks-use-cases.ts) |
| `project.update.denied` | [projects-use-cases.ts](../packages/application/src/work/projects-use-cases.ts) |
| `project.updated` | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) [overview-use-cases.ts](../packages/application/src/work/overview-use-cases.ts) [planning.ts](../packages/application/src/work/planning.ts) [projects-use-cases.ts](../packages/application/src/work/projects-use-cases.ts) |
| `project.view_tab.created` | [ui-preferences-use-cases.ts](../packages/application/src/work/ui-preferences-use-cases.ts) |
| `project.view_tab.delete.denied` | [ui-preferences-use-cases.ts](../packages/application/src/work/ui-preferences-use-cases.ts) |
| `project.view_tab.deleted` | [ui-preferences-use-cases.ts](../packages/application/src/work/ui-preferences-use-cases.ts) |
| `project.view_tab.reordered` | [ui-preferences-use-cases.ts](../packages/application/src/work/ui-preferences-use-cases.ts) |
| `project.view_tab.updated` | [custom-fields-use-cases.ts](../packages/application/src/work/custom-fields-use-cases.ts) [ui-preferences-use-cases.ts](../packages/application/src/work/ui-preferences-use-cases.ts) |
| `project.view_tab.write.denied` | [ui-preferences-use-cases.ts](../packages/application/src/work/ui-preferences-use-cases.ts) |
| `project.write.denied` | [dev-flow-use-cases.ts](../packages/application/src/work/dev-flow-use-cases.ts) |
| `project_template.applied` | [templates-use-cases.ts](../packages/application/src/work/templates-use-cases.ts) |
| `project_template.created` | [templates-use-cases.ts](../packages/application/src/work/templates-use-cases.ts) |
| `project_template.deleted` | [templates-use-cases.ts](../packages/application/src/work/templates-use-cases.ts) |
| `project_template.updated` | [templates-use-cases.ts](../packages/application/src/work/templates-use-cases.ts) |
| `realtime.subscribe.denied` | [realtime.ts](../packages/application/src/realtime.ts) |
| `rule.definition.published` | [rule-publication-use-cases.ts](../packages/application/src/work/rule-publication-use-cases.ts) |
| `schedule.cron.triggered` | [schedule-use-cases.ts](../packages/application/src/work/schedule-use-cases.ts) |
| `schedule.job.created` | [schedule-use-cases.ts](../packages/application/src/work/schedule-use-cases.ts) |
| `schedule.job.deleted` | [schedule-use-cases.ts](../packages/application/src/work/schedule-use-cases.ts) |
| `schedule.job.denied` | [schedule-use-cases.ts](../packages/application/src/work/schedule-use-cases.ts) |
| `schedule.job.skipped` | [schedule-use-cases.ts](../packages/application/src/work/schedule-use-cases.ts) |
| `schedule.job.updated` | [schedule-use-cases.ts](../packages/application/src/work/schedule-use-cases.ts) |
| `task.activity` | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) |
| `task.activity.read.denied` | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) |
| `task.approval.cancel.denied` | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) |
| `task.approval.cancelled` | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `task.approval.decide.denied` | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) |
| `task.approval.decided` | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `task.approval.read.denied` | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) |
| `task.approval.request.denied` | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) |
| `task.approval.requested` | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `task.bulk_deleted` | [bulk-tasks-use-cases.ts](../packages/application/src/work/bulk-tasks-use-cases.ts) |
| `task.bulk_edit.denied` | [bulk-tasks-use-cases.ts](../packages/application/src/work/bulk-tasks-use-cases.ts) |
| `task.bulk_updated` | [bulk-tasks-use-cases.ts](../packages/application/src/work/bulk-tasks-use-cases.ts) [dev-flow-use-cases.ts](../packages/application/src/work/dev-flow-use-cases.ts) |
| `task.changeSetApplied` | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `task.comment.create.denied` | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) |
| `task.comment.created` | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) |
| `task.comment.delete.denied` | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) |
| `task.comment.deleted` | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) |
| `task.comment.reaction.updated` | [task-reactions-use-cases.ts](../packages/application/src/work/task-reactions-use-cases.ts) |
| `task.comment.read.denied` | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) |
| `task.comment.update.denied` | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) |
| `task.comment.updated` | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) |
| `task.copy.denied` | [tasks-use-cases.ts](../packages/application/src/work/tasks-use-cases.ts) |
| `task.create.denied` | [tasks-use-cases.ts](../packages/application/src/work/tasks-use-cases.ts) [templates-use-cases.ts](../packages/application/src/work/templates-use-cases.ts) |
| `task.created` | [issue-keys-use-cases.ts](../packages/application/src/work/issue-keys-use-cases.ts) |
| `task.csv_import.denied` | [csv-use-cases.ts](../packages/application/src/work/csv-use-cases.ts) |
| `task.csv_imported` | [realtime.ts](../packages/application/src/realtime.ts) [csv-use-cases.ts](../packages/application/src/work/csv-use-cases.ts) |
| `task.custom_fields.update` | [custom-fields-use-cases.ts](../packages/application/src/work/custom-fields-use-cases.ts) |
| `task.custom_fields.updated` | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) [custom-fields-use-cases.ts](../packages/application/src/work/custom-fields-use-cases.ts) |
| `task.delete.denied` | [tasks-use-cases.ts](../packages/application/src/work/tasks-use-cases.ts) |
| `task.deleted` | [realtime.ts](../packages/application/src/realtime.ts) [tasks-use-cases.ts](../packages/application/src/work/tasks-use-cases.ts) |
| `task.dependency.create.denied` | [dependencies-use-cases.ts](../packages/application/src/work/dependencies-use-cases.ts) |
| `task.dependency.created` | [dependencies-use-cases.ts](../packages/application/src/work/dependencies-use-cases.ts) |
| `task.dependency.delete.denied` | [dependencies-use-cases.ts](../packages/application/src/work/dependencies-use-cases.ts) |
| `task.dependency.deleted` | [dependencies-use-cases.ts](../packages/application/src/work/dependencies-use-cases.ts) |
| `task.due.before_1h` | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) [schedule-use-cases.ts](../packages/application/src/work/schedule-use-cases.ts) |
| `task.due.overdue` | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) [schedule-use-cases.ts](../packages/application/src/work/schedule-use-cases.ts) |
| `task.due.today` | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) [schedule-use-cases.ts](../packages/application/src/work/schedule-use-cases.ts) |
| `task.dueDateChanged` | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `task.followers.updated` | [task-followers-use-cases.ts](../packages/application/src/work/task-followers-use-cases.ts) |
| `task.manual` | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) [schedule-use-cases.ts](../packages/application/src/work/schedule-use-cases.ts) |
| `task.move.denied` | [tasks-use-cases.ts](../packages/application/src/work/tasks-use-cases.ts) |
| `task.moved` | [tasks-use-cases.ts](../packages/application/src/work/tasks-use-cases.ts) |
| `task.priority.denied` | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) |
| `task.purged` | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) |
| `task.reaction.updated` | [task-reactions-use-cases.ts](../packages/application/src/work/task-reactions-use-cases.ts) |
| `task.read.denied` | [project-messages-use-cases.ts](../packages/application/src/work/project-messages-use-cases.ts) [shared.ts](../packages/application/src/work/shared.ts) [tasks-use-cases.ts](../packages/application/src/work/tasks-use-cases.ts) [templates-use-cases.ts](../packages/application/src/work/templates-use-cases.ts) |
| `task.removed` | [realtime.ts](../packages/application/src/realtime.ts) |
| `task.restored` | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) |
| `task.search.denied` | [tasks-use-cases.ts](../packages/application/src/work/tasks-use-cases.ts) |
| `task.source.deleted` | [integration-tasks.ts](../packages/application/src/work/integration-tasks.ts) |
| `task.source.resolved` | [integration-tasks.ts](../packages/application/src/work/integration-tasks.ts) |
| `task.stalled.detected` | [schedule-use-cases.ts](../packages/application/src/work/schedule-use-cases.ts) |
| `task.start.denied` | [task-start-use-case.ts](../packages/application/src/work/task-start-use-case.ts) |
| `task.started` | [task-start-use-case.ts](../packages/application/src/work/task-start-use-case.ts) |
| `task.timeline.read.denied` | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) |
| `task.timeline.submission.read.denied` | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) |
| `task.triage.decide.denied` | [dev-flow-use-cases.ts](../packages/application/src/work/dev-flow-use-cases.ts) |
| `task.triage.decided` | [realtime.ts](../packages/application/src/realtime.ts) [dev-flow-use-cases.ts](../packages/application/src/work/dev-flow-use-cases.ts) |
| `task.update.denied` | [tasks-use-cases.ts](../packages/application/src/work/tasks-use-cases.ts) |
| `task.updated` | [realtime.ts](../packages/application/src/realtime.ts) [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) [bulk-tasks-use-cases.ts](../packages/application/src/work/bulk-tasks-use-cases.ts) [dev-flow-use-cases.ts](../packages/application/src/work/dev-flow-use-cases.ts) [tasks-use-cases.ts](../packages/application/src/work/tasks-use-cases.ts) [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `task_recurrence.deleted` | [recurrence-use-cases.ts](../packages/application/src/work/recurrence-use-cases.ts) |
| `task_recurrence.denied` | [recurrence-use-cases.ts](../packages/application/src/work/recurrence-use-cases.ts) |
| `task_recurrence.triggered` | [recurrence-use-cases.ts](../packages/application/src/work/recurrence-use-cases.ts) |
| `task_recurrence.upserted` | [recurrence-use-cases.ts](../packages/application/src/work/recurrence-use-cases.ts) |
| `task_template.applied` | [templates-use-cases.ts](../packages/application/src/work/templates-use-cases.ts) |
| `task_template.created` | [templates-use-cases.ts](../packages/application/src/work/templates-use-cases.ts) |
| `task_template.deleted` | [templates-use-cases.ts](../packages/application/src/work/templates-use-cases.ts) |
| `task_template.updated` | [templates-use-cases.ts](../packages/application/src/work/templates-use-cases.ts) |
| `user.disabled` | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `user.enabled` | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `user.out_of_office.updated` | [profile-use-cases.ts](../packages/application/src/work/profile-use-cases.ts) |
| `user.password_reset.completed` | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `user.password_reset.denied` | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `user.password_reset_token.denied` | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `user.password_reset_token.issued` | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `user.preferences.updated` | [ui-preferences-use-cases.ts](../packages/application/src/work/ui-preferences-use-cases.ts) |
| `user.profile.updated` | [profile-use-cases.ts](../packages/application/src/work/profile-use-cases.ts) |
| `user_capacity.update` | [portfolios-use-cases.ts](../packages/application/src/work/portfolios-use-cases.ts) |
| `user_capacity.updated` | [portfolios-use-cases.ts](../packages/application/src/work/portfolios-use-cases.ts) |
| `workspace.create.denied` | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `workspace.created` | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `workspace.custom_field.created` | [custom-fields-use-cases.ts](../packages/application/src/work/custom-fields-use-cases.ts) |
| `workspace.custom_field.deleted` | [custom-fields-use-cases.ts](../packages/application/src/work/custom-fields-use-cases.ts) |
| `workspace.custom_field.updated` | [custom-fields-use-cases.ts](../packages/application/src/work/custom-fields-use-cases.ts) |
| `workspace.invitation.accepted` | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `workspace.invitation.created` | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `workspace.invitation.denied` | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `workspace.invitation.revoked` | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `workspace.member.added` | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `workspace.member.removed` | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `workspace.member.role_updated` | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) |
| `workspace.member.updated` | [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) [profile-use-cases.ts](../packages/application/src/work/profile-use-cases.ts) |
| `workspace.search.denied` | [search-use-cases.ts](../packages/application/src/work/search-use-cases.ts) |
| `workspace.settings.read.denied` | [issue-keys-use-cases.ts](../packages/application/src/work/issue-keys-use-cases.ts) |
| `workspace.settings.update.denied` | [issue-keys-use-cases.ts](../packages/application/src/work/issue-keys-use-cases.ts) |
| `workspace.settings.updated` | [issue-keys-use-cases.ts](../packages/application/src/work/issue-keys-use-cases.ts) |
| `式 APPROVAL_DECISION_EVENT_TYPE` | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `式 APPROVAL_DELEGATION_CREATED_EVENT_TYPE` | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `式 APPROVAL_DELEGATION_REVOKED_EVENT_TYPE` | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `式 APPROVAL_REASSIGNED_EVENT_TYPE` | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `式 AUDIT_EXPORTED_EVENT_TYPE` | [audit.ts](../packages/application/src/audit.ts) |
| `式 AUDIT_READ_DENIED_EVENT_TYPE` | [audit.ts](../packages/application/src/audit.ts) |
| `式 AUTOMATION_RESULT_EVENT_MAP[decision]` | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) |
| `式 AUTOMATION_RESULT_EVENT_MAP[outcome]` | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) |
| `式 AUTOMATION_RESULT_EVENT_MAP[status]` | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) |
| `式 CHANGE_SET_APPLIED_EVENT_TYPE` | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `式 CHANGE_SET_REQUESTED_EVENT_TYPE` | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `式 DUE_CHANGE_REQUESTED_EVENT_TYPE` | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `式 DUE_DATE_CHANGED_EVENT_TYPE` | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `式 DUE_TRIGGER_EVENT_MAP[triggerKind]` | [schedule-use-cases.ts](../packages/application/src/work/schedule-use-cases.ts) |
| `式 OPERATION_CANCELED_EVENT_TYPE` | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `式 OPERATION_REQUESTED_DELIVERY_EVENT_TYPE` | [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `式 RULE_OPERATION_EVENT_MAP[op]` | [automation-use-cases.ts](../packages/application/src/work/automation-use-cases.ts) |
| `式 ev.eventType as RealtimeChangeKind` | [realtime.ts](../packages/application/src/realtime.ts) |
| `式 event.eventType` | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) |
| `式 eventType` | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) |
| `式 input.eventType` | [attachments.ts](../packages/application/src/attachments.ts) [admin-use-cases.ts](../packages/application/src/work/admin-use-cases.ts) [ai-use-cases.ts](../packages/application/src/work/ai-use-cases.ts) [workflow-approval-use-cases.ts](../packages/application/src/work/workflow-approval-use-cases.ts) [use-cases.ts](../packages/features/knowledge/server/use-cases.ts) |
| `式 key.slice("eventType.".length)` | [index.ts](../packages/features/task-timeline/browser/index.ts) |
| `式 params.eventType` | [collaboration-use-cases.ts](../packages/application/src/work/collaboration-use-cases.ts) [shared.ts](../packages/application/src/work/shared.ts) |
| `式 record.eventType` | [shared.ts](../packages/application/src/work/shared.ts) |
| `式 row.event_type` | [automation.ts](../packages/persistence/common/src/repositories/automation.ts) [outbox-and-realtime.ts](../packages/persistence/common/src/repositories/outbox-and-realtime.ts) [shared.ts](../packages/persistence/common/src/repositories/shared.ts) [task-activity.ts](../packages/persistence/common/src/task-activity.ts) |
