import type { ProjectDto, WorkspaceSearchEntityType } from "@prood/contracts";
import type { ProjectId } from "@prood/domain";

export type SuggestedSearchFilterChip =
  | { id: string; kind: "completion"; value: "completed" | "incomplete" }
  | { id: string; kind: "due"; value: "overdue" | "today" | "this_week" | "no_due" }
  | { id: string; kind: "entityType"; value: WorkspaceSearchEntityType }
  | { id: string; kind: "projectId"; value: ProjectId; label: string }
  | { id: string; kind: "keyword"; value: string };

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never;

interface PatternRule {
  pattern: RegExp;
  apply: () => DistributiveOmit<SuggestedSearchFilterChip, "id">;
}

const SENTINEL = "\u0000";

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildProjectNamePattern(name: string): RegExp {
  const escaped = escapeRegExp(name);
  const startBoundary = /^[A-Za-z0-9]/.test(name) ? "(?<![A-Za-z0-9])" : "";
  const endBoundary = /[A-Za-z0-9]$/.test(name) ? "(?![A-Za-z0-9])" : "";
  return new RegExp(`${startBoundary}${escaped}${endBoundary}`, "i");
}

function stripMatchedPhrase(text: string, pattern: RegExp): string {
  return text.replace(pattern, SENTINEL);
}

/**
 * Deterministically extracts editable structured search filter chips from a
 * natural-language JA/EN query so users can review/edit conditions before
 * applying them to the search palette.
 */
export function extractSuggestedSearchFilters(
  query: string,
  projects: readonly ProjectDto[],
): SuggestedSearchFilterChip[] {
  const raw = query.trim();
  if (!raw) return [];

  const chips: SuggestedSearchFilterChip[] = [];
  let residual = raw;
  const seenKinds = new Set<string>();

  const pushChip = (chip: DistributiveOmit<SuggestedSearchFilterChip, "id">) => {
    if (seenKinds.has(chip.kind)) return;
    seenKinds.add(chip.kind);
    chips.push({ ...chip, id: `${chip.kind}:${chip.value}` } as SuggestedSearchFilterChip);
  };

  // Match longest accessible project name first so prefixes don't shadow full names.
  const sortedProjects = [...projects]
    .filter((p) => p.name.trim().length >= 2)
    .sort((a, b) => b.name.trim().length - a.name.trim().length);
  for (const project of sortedProjects) {
    const name = project.name.trim();
    const pattern = buildProjectNamePattern(name);
    if (pattern.test(residual)) {
      pushChip({ kind: "projectId", value: project.id, label: name });
      residual = stripMatchedPhrase(residual, pattern);
      break;
    }
  }

  const rules: PatternRule[] = [
    // Incomplete (including negated English forms) before completed so it isn't shadowed.
    {
      pattern: /(?:未完了|未着手|オープン|\bnot\s+completed\b|\bnot\s+done\b|\buncompleted\b|\bunfinished\b|\bincomplete\b|\bopen\b)/gi,
      apply: () => ({ kind: "completion", value: "incomplete" }),
    },
    {
      pattern: /(?:完了済み|完了|\bcompleted\b|\bdone\b)/gi,
      apply: () => ({ kind: "completion", value: "completed" }),
    },
    {
      pattern: /(?:期限切れ|期限超過|\boverdue\b)/gi,
      apply: () => ({ kind: "due", value: "overdue" }),
    },
    {
      pattern: /(?:期限なし|期限未設定|\bno\s+due(?:\s+date)?\b)/gi,
      apply: () => ({ kind: "due", value: "no_due" }),
    },
    {
      pattern: /(?:今週|\bthis\s+week\b)/gi,
      apply: () => ({ kind: "due", value: "this_week" }),
    },
    {
      pattern: /(?:今日|本日|\btoday\b)/gi,
      apply: () => ({ kind: "due", value: "today" }),
    },
    {
      pattern: /(?:タスク|\btasks?\b)/gi,
      apply: () => ({ kind: "entityType", value: "task" }),
    },
    {
      pattern: /(?:ノート|\bnotes?\b)/gi,
      apply: () => ({ kind: "entityType", value: "note" }),
    },
    {
      pattern: /(?:プロジェクト|\bprojects?\b)/gi,
      apply: () => ({ kind: "entityType", value: "project" }),
    },
  ];

  for (const rule of rules) {
    if (rule.pattern.test(residual)) {
      rule.pattern.lastIndex = 0;
      const chip = rule.apply();
      if (!seenKinds.has(chip.kind)) {
        pushChip(chip);
        residual = stripMatchedPhrase(residual, rule.pattern);
      }
    }
  }

  // Strip Japanese particles ONLY where adjacent to removed filter sentinels or standalone,
  // never trimming hiragana characters off real keywords like "はがき" or "にんじん".
  let cleaned = residual.replace(
    /(?:\u0000|\s|^)(?:のにある|にある|のある)(?=\u0000|\s|$)/g,
    SENTINEL,
  );
  let prev = "";
  while (cleaned !== prev) {
    prev = cleaned;
    cleaned = cleaned
      .replace(/\u0000[のでをはがにへとも]+(?=\u0000|\s|$)/g, SENTINEL)
      .replace(/(?:^|\s)[のでをはがにへとも]+(?=\u0000)/g, " ");
  }
  // Strip glued "の" right after a stripped phrase when followed by a non-hiragana word start (e.g. "Atlasの認証").
  cleaned = cleaned.replace(/\u0000の(?=[^\u3040-\u309F\s\u0000])/g, " ");

  const cleanedKeyword = cleaned
    .replaceAll(SENTINEL, " ")
    .replace(/\b(?:in|of|for|with|from|the|a|an|all|show|find|list|me)\b/gi, " ")
    .split(/[\s、。・,:;]+/)
    .filter((tok) => tok.length > 0 && !/^(?:の|を|は|が|で|と|も|に|へ)$/.test(tok))
    .join(" ")
    .trim();

  if (cleanedKeyword && cleanedKeyword !== raw && chips.length > 0) {
    pushChip({ kind: "keyword", value: cleanedKeyword });
  }

  return chips;
}
