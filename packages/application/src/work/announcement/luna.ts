import { sanitizeAiText } from "@prood/domain";
import { checkContent, selectInput, selectFacts, system } from "./prompt.mjs";
import {
  participantPrompt,
  requireFacts,
  requireGrounding,
  requireParticipantCopy,
  withdrawnSentence,
} from "./cloud-draft.mjs";

interface AnnouncementSource {
  title: string;
  description: string | null;
  dueOn: string | null;
  revisionReason: string | null;
}

function clean(value: unknown) {
  if (value === null) return null;
  if (typeof value !== "string" || value.length > 7000) throw Error("Invalid worker input");
  const cleaned = sanitizeAiText(value, 7001);
  if (cleaned.length > 7000) throw Error("Worker input too long after redaction");
  return cleaned;
}

// Parse only the server-built worker payload. Never pass arbitrary job metadata to the model.
export function prepareAnnouncement(payload: string) {
  try {
    const input = JSON.parse(payload);
    const selected = selectInput(
      {
        title: clean(input.title),
        description: clean(input.description),
        dueOn: clean(input.dueOn),
        revisionReason: clean(input.revisionReason),
      },
      true,
      true,
      withdrawnSentence,
    );
    // The pilot does not have a human answer. Select it separately so an old
    // draft in the description cannot swallow the answer or vice versa.
    const answer = selectFacts(clean(input.answer), true, true, withdrawnSentence);
    if (input.answer && !answer?.trim()) return null;
    const source: AnnouncementSource = answer
      ? {
          ...selected,
          description: [selected.description, "回答：\n" + answer].filter(Boolean).join("\n"),
        }
      : selected;
    const prompt = participantPrompt(source);
    if (new TextEncoder().encode(system + prompt).length > 7000) return null;
    return {
      source,
      messages: [
        { role: "system", content: system },
        { role: "user", content: prompt },
      ] as const,
    };
  } catch {
    return null;
  }
}

export function readAnnouncement(content: string, source: AnnouncementSource) {
  try {
    const value = JSON.parse(content);
    const text = value?.summary;
    if (
      typeof text !== "string" ||
      Object.keys(value).length !== 1 ||
      !/[ぁ-ん]/u.test(text) ||
      [...text].length > 2000 ||
      /<\/?think>/i.test(text)
    )
      return null;
    const summary = sanitizeAiText(text, text.length);
    if (summary !== text.trim()) return null;
    checkContent(summary, source);
    requireFacts(summary, source);
    requireGrounding(summary, source);
    requireParticipantCopy(summary);
    return summary;
  } catch {
    return null;
  }
}
