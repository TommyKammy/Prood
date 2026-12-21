export interface ParsedStatusUpdateDraft {
  progress: string;
  concerns: string;
  next: string;
}

type DraftSectionKey = keyof ParsedStatusUpdateDraft;

const HEADING_LABELS: Array<{ key: DraftSectionKey; label: RegExp }> = [
  {
    key: "progress",
    label: /^(?:進捗|概要|要約|Progress|Summary|Highlights?)$/i,
  },
  {
    key: "concerns",
    label: /^(?:懸念|リスク|課題|ブロッカー|Concerns?|Risks?|Blockers?|Issues?)$/i,
  },
  {
    key: "next",
    label: /^(?:次の一手|次のアクション|今後|今後の予定|Next(?:\s+Steps?|\s+Actions?)?)$/i,
  },
];

function matchSectionHeading(
  line: string,
): { key: DraftSectionKey; inlineRest: string } | null {
  let working = line.trim();
  if (!working) return null;

  let hasMarkdownHeading = false;
  const hashMatch = /^#{1,6}\s+(.+)$/.exec(working);
  if (hashMatch) {
    hasMarkdownHeading = true;
    working = hashMatch[1]!.trim();
  }

  // Strip optional numbered prefix (e.g. "1. Progress:").
  const numMatch = /^\d+[.)]\s+(.+)$/.exec(working);
  if (numMatch) {
    working = numMatch[1]!.trim();
  }

  // Handle bold wrappers such as "**Progress:**", "**Progress**:", or "### **Progress**".
  let hasBoldWrapper = false;
  const boldWrapMatch = /^\*\*([^*]+?)\*\*(.*)$/.exec(working);
  let candidateLabel = "";
  let trailing = "";
  let hasColon = false;

  if (boldWrapMatch) {
    hasBoldWrapper = true;
    const inner = boldWrapMatch[1]!.trim();
    const afterBold = boldWrapMatch[2]!.trim();
    const innerColon = /^([^:：]+?)\s*[:：]\s*(.*)$/.exec(inner);
    if (innerColon) {
      hasColon = true;
      candidateLabel = innerColon[1]!.trim();
      trailing = [innerColon[2]!.trim(), afterBold].filter(Boolean).join(" ").trim();
    } else {
      candidateLabel = inner;
      const afterColon = /^[:：]\s*(.*)$/.exec(afterBold);
      if (afterColon) {
        hasColon = true;
        trailing = afterColon[1]!.trim();
      } else {
        trailing = afterBold;
      }
    }
  } else {
    const colonMatch = /^([^:：]+?)\s*[:：]\s*(.*)$/.exec(working);
    if (colonMatch) {
      hasColon = true;
      candidateLabel = colonMatch[1]!.trim();
      trailing = colonMatch[2]!.trim();
    } else {
      candidateLabel = working;
      trailing = "";
    }
  }

  // Require explicit structural cue (Markdown #, bold wrapper, colon, or standalone heading line).
  const isStandalone = trailing.length === 0;
  if (!hasMarkdownHeading && !hasBoldWrapper && !hasColon && !isStandalone) {
    return null;
  }
  // Even with Markdown bold wrapper, do not match ordinary prose like "**Issues** with cookies".
  if (hasBoldWrapper && !hasMarkdownHeading && !hasColon && !isStandalone) {
    return null;
  }

  for (const heading of HEADING_LABELS) {
    if (heading.label.test(candidateLabel)) {
      const cleanedRest = trailing.replace(/^\*\*+\s*/, "").trim();
      return { key: heading.key, inlineRest: cleanedRest };
    }
  }
  return null;
}

/**
 * Splits an AI-generated status update / weekly report draft into the three
 * Project Overview status update fields. Falls back safely to putting the full
 * trimmed text in `progress` when no recognized headings are present.
 */
export function parseStatusUpdateDraftSections(body: string): ParsedStatusUpdateDraft {
  const trimmed = body.replace(/\r\n?/g, "\n").trim();
  if (!trimmed) {
    return { progress: "", concerns: "", next: "" };
  }

  const buckets: Record<DraftSectionKey, string[]> = {
    progress: [],
    concerns: [],
    next: [],
  };
  const preamble: string[] = [];
  let activeKey: DraftSectionKey | null = null;
  let matchedHeading = false;

  for (const rawLine of trimmed.split("\n")) {
    const line = rawLine.trim();
    const heading = matchSectionHeading(line);
    if (heading) {
      activeKey = heading.key;
      matchedHeading = true;
      if (heading.inlineRest) {
        buckets[activeKey].push(heading.inlineRest);
      }
      continue;
    }
    if (activeKey) {
      buckets[activeKey].push(rawLine);
    } else {
      preamble.push(rawLine);
    }
  }

  if (!matchedHeading) {
    return { progress: trimmed, concerns: "", next: "" };
  }

  const progressLines =
    preamble.some((l) => l.trim().length > 0)
      ? [...preamble, ...buckets.progress]
      : buckets.progress;
  const result = {
    progress: progressLines.join("\n").trim(),
    concerns: buckets.concerns.join("\n").trim(),
    next: buckets.next.join("\n").trim(),
  };

  if (!result.progress && !result.concerns && !result.next) {
    return { progress: trimmed, concerns: "", next: "" };
  }
  return result;
}
