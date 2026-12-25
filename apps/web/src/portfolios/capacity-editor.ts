import type { MemberWorkloadDto } from "@prood/contracts";
import {
  MAX_CAPACITY_HOURS,
  MAX_CAPACITY_TASKS,
  MAX_DEFAULT_TASK_HOURS,
  MIN_CAPACITY_HOURS,
  MIN_CAPACITY_TASKS,
  MIN_DEFAULT_TASK_HOURS,
  type UserId,
  type WorkspaceRole,
} from "@prood/domain";
import { el } from "../dom.js";
import type { MessageKey } from "../i18n/messages.js";
import { type PortfolioHost, resolveApiMessage } from "./context.js";
import type { PortfolioQueries } from "./queries.js";

function canEditMemberCapacity(
  workspaceRole: WorkspaceRole | null,
  actorUserId: UserId,
  targetUserId: UserId,
): boolean {
  if (workspaceRole === "admin") {
    return true;
  }
  if (workspaceRole === "member") {
    return actorUserId === targetUserId;
  }
  return false;
}

export class CapacityEditor {
  constructor(private readonly host: PortfolioHost, private readonly data: PortfolioQueries) {}

  private capacityDrafts = new Map<
    UserId,
    {
      tasks: string;
      hours: string;
      defaultHours: string;
      baseVersion: number;
    }
  >();
  private savingCapacityUserId: UserId | null = null;
  private capacitySeq = 0;

  reset() {
    this.capacitySeq++;
    this.savingCapacityUserId = null;
    this.capacityDrafts.clear();
  }

  private async handleSaveCapacity(
    member: MemberWorkloadDto,
    tasksInput: HTMLInputElement,
    hoursInput: HTMLInputElement,
    defaultHoursInput: HTMLInputElement,
  ): Promise<void> {
    if (
      this.savingCapacityUserId !== null ||
      !canEditMemberCapacity(this.host.context.workspaceRole, this.host.context.userId, member.userId)
    ) {
      return;
    }

    const draft = this.capacityDrafts.get(member.userId);
    const weeklyCapacityTasks = Number(tasksInput.value);
    const weeklyCapacityHours = Number(hoursInput.value);
    const defaultTaskHours = Number(defaultHoursInput.value);

    const seq = ++this.capacitySeq;
    const workspaceId = this.host.context.workspaceId;
    this.savingCapacityUserId = member.userId;
    this.host.errorMessage = "";
    this.host.noticeMessage = "";
    this.host.render();

    const res = await this.host.api.upsertUserCapacity(workspaceId, member.userId, {
      expectedVersion: draft?.baseVersion ?? member.capacityVersion,
      weeklyCapacityTasks,
      weeklyCapacityHours,
      defaultTaskHours,
    });

    if (
      !this.host.canRender() ||
      seq !== this.capacitySeq ||
      workspaceId !== this.host.context.workspaceId
    ) {
      return;
    }

    this.savingCapacityUserId = null;
    if (!res.ok) {
      this.host.errorMessage = resolveApiMessage(this.host.i18n, res.messageKey);
      this.host.render();
      return;
    }

    this.capacityDrafts.delete(member.userId);
    this.host.noticeMessage = this.host.i18n.t("workload.capacitySaved");
    await this.data.loadWorkload();
  }

  capacityControl(member: MemberWorkloadDto) {
    const control = this.renderCapacityCell(member);
    if (!canEditMemberCapacity(this.host.context.workspaceRole, this.host.context.userId, member.userId)) return control;
    const details = el("details", { cls: "prood-capacity-options" },
      el("summary", { text: this.host.i18n.t("workload.capacityToggle") }), control);
    details.open = !!this.capacityDrafts.get(member.userId) ||
      (typeof window !== "undefined" && !window.matchMedia?.("(max-width: 760px)")?.matches);
    return details;
  }

  private renderCapacityCell(member: MemberWorkloadDto): HTMLElement {
    const t = (key: MessageKey) => this.host.i18n.t(key);
    const editable = canEditMemberCapacity(
      this.host.context.workspaceRole,
      this.host.context.userId,
      member.userId,
    );
    if (!editable) {
      return el("span", {
        cls: "prood-muted",
        text: `${member.weeklyCapacityTasks} ${t("workload.tasksUnit")} · ${member.weeklyCapacityHours}${t("workload.hoursUnit")} (${member.defaultTaskHours}${t("workload.perTaskUnit")})`,
      });
    }

    const busy = this.savingCapacityUserId === member.userId;
    const draft = this.capacityDrafts.get(member.userId);
    const savedTasks = String(member.weeklyCapacityTasks);
    const savedHours = String(member.weeklyCapacityHours);
    const savedDefaultHours = String(member.defaultTaskHours);
    const syncDraft = () => {
      const nextTasks = tasksInput.value;
      const nextHours = hoursInput.value;
      const nextDefaultHours = defaultHoursInput.value;
      if (
        nextTasks === savedTasks &&
        nextHours === savedHours &&
        nextDefaultHours === savedDefaultHours
      ) {
        this.capacityDrafts.delete(member.userId);
      } else {
        const existingDraft = this.capacityDrafts.get(member.userId);
        this.capacityDrafts.set(member.userId, {
          tasks: nextTasks,
          hours: nextHours,
          defaultHours: nextDefaultHours,
          baseVersion: existingDraft?.baseVersion ?? member.capacityVersion,
        });
      }
    };
    const tasksInput = el("input", {
      cls: "prood-input prood-capacity-input",
      type: "number",
      val: draft?.tasks ?? savedTasks,
      disabled: busy,
      attrs: {
        min: String(MIN_CAPACITY_TASKS),
        max: String(MAX_CAPACITY_TASKS),
        step: "1",
        "aria-label": `${member.displayName} ${t("workload.tasksUnit")}`,
      },
      on: { input: syncDraft },
    });
    const hoursInput = el("input", {
      cls: "prood-input prood-capacity-input",
      type: "number",
      val: draft?.hours ?? savedHours,
      disabled: busy,
      attrs: {
        min: String(MIN_CAPACITY_HOURS),
        max: String(MAX_CAPACITY_HOURS),
        step: "0.5",
        "aria-label": `${member.displayName} ${t("workload.hoursUnit")}`,
      },
      on: { input: syncDraft },
    });
    const defaultHoursInput = el("input", {
      cls: "prood-input prood-capacity-input",
      type: "number",
      val: draft?.defaultHours ?? savedDefaultHours,
      disabled: busy,
      attrs: {
        min: String(MIN_DEFAULT_TASK_HOURS),
        max: String(MAX_DEFAULT_TASK_HOURS),
        step: "0.25",
        "aria-label": `${member.displayName} ${t("workload.perTaskUnit")}`,
      },
      on: { input: syncDraft },
    });

    return el(
      "div",
      {
        cls: "prood-capacity-editor",
        attrs: { "data-capacity-user": member.userId },
      },
      el(
        "label",
        { cls: "prood-capacity-field" },
        tasksInput,
        el("span", { cls: "prood-muted", text: t("workload.tasksUnit") }),
      ),
      el(
        "label",
        { cls: "prood-capacity-field" },
        hoursInput,
        el("span", { cls: "prood-muted", text: t("workload.hoursUnit") }),
      ),
      el(
        "label",
        { cls: "prood-capacity-field" },
        defaultHoursInput,
        el("span", { cls: "prood-muted", text: t("workload.perTaskUnit") }),
      ),
      el("button", {
        cls: "prood-btn-secondary prood-btn-compact",
        disabled: busy,
        text: busy ? t("portfolios.saving") : t("workload.saveCapacity"),
        on: {
          click: () =>
            void this.handleSaveCapacity(
              member,
              tasksInput,
              hoursInput,
              defaultHoursInput,
            ),
        },
      }),
      draft
        ? el("button", {
            cls: "prood-btn-secondary prood-btn-compact",
            disabled: busy,
            attrs: { "data-capacity-cancel": member.userId },
            text: t("portfolios.cancel"),
            on: {
              click: () => {
                this.capacityDrafts.delete(member.userId);
                this.host.errorMessage = "";
                this.host.render();
                void this.data.loadWorkload();
              },
            },
          })
        : null,
    );
  }

}
