import type { CustomFieldDefinitionDto, ProjectMemberDto } from "@prood/contracts";
import type { I18nInstance } from "./i18n/messages.js";

export function customFieldLabel(
  def: CustomFieldDefinitionDto,
  val: unknown,
  t: I18nInstance["t"],
  members?: readonly ProjectMemberDto[],
): string {
  if (val == null) return t("taskPane.customFields.unset");
  if (def.fieldType === "boolean") {
    return val ? t("taskPane.customFields.boolTrue") : t("taskPane.customFields.boolFalse");
  }
  if (def.fieldType === "single_select") {
    return def.options.find((o) => o.id === val)?.label ?? String(val);
  }
  if (def.fieldType === "multi_select" && Array.isArray(val)) {
    return val
      .map((optId) => def.options.find((o) => o.id === optId)?.label ?? String(optId))
      .join(", ");
  }
  if (def.fieldType === "user" && typeof val === "string") {
    const member = members?.find((m) => m.userId === val);
    return member?.displayName ?? val;
  }
  return String(val);
}
