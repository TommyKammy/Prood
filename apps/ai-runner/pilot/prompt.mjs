// Narrow grammar for the offline Japanese pilot. Never infer that all quotes are old.
export class SourceRejection extends Error {}

const inlinePrior =
  /(?:以下は)?(?:旧案|旧情報|不採用案?|却下案|(?:却下した|採用しなかった)(?:案|文例|例文))(?:の引用)?\s*[:：]\s*/u;
const prior = new RegExp("^" + inlinePrior.source, "u");
const current = /^(?:確定(?:事項|版)?|決定事項|採用案)\s*[:：]\s*/u;

// Keep quoted sentences together. Refuse ambiguous boundaries in labelled input.
export function selectFacts(value) {
  if (!value || !/(?:旧案|旧情報|不採用|却下|採用しなかった|確定|決定事項|採用案)/u.test(value)) return value;
  const kept = [];
  let needsLabel = false;
  let part = "";
  let outside = "";
  let labelled = false;
  const stack = [];
  const end = () => {
    const line = part.trim();
    const visible = outside.trim();
    outside = "";
    part = "";
    if (!line) return;
    const label = line.match(prior)?.[0];
    if (label) {
      labelled = true;
      const body = line.slice(label.length).replace(/。$/u, "").trim();
      if (!body || /(?:確定(?:事項|版)?|決定事項|採用案)\s*[:：]/u.test(body))
        throw new SourceRejection("Ambiguous draft");
      if (/^[「『]/u.test(body) && !/^(?:「[^」]*」|『[^』]*』)$/u.test(body))
        throw new SourceRejection("Ambiguous quote");
      needsLabel = true;
      return;
    }
    // A second label in the same sentence has no reliable boundary.
    if (inlinePrior.test(visible)) throw new SourceRejection("Ambiguous inline draft");
    const confirmed = line.match(current)?.[0];
    if (confirmed) {
      labelled = true;
      if (!line.slice(confirmed.length).replace(/[。「」『』\s]/gu, ""))
        throw new SourceRejection("Empty confirmation");
    }
    if (needsLabel && !confirmed) throw new SourceRejection("Unclear end of old draft");
    needsLabel = false;
    kept.push(line);
  };
  for (const char of value) {
    if (!stack.length) outside += char;
    if (char === "「" || char === "『") stack.push(char === "「" ? "」" : "』");
    if ((char === "」" || char === "』") && stack.pop() !== char)
      throw new SourceRejection("Unbalanced quotes");
    part += char;
    if (!stack.length && /[。\n]/u.test(char)) end();
  }
  if (stack.length) throw new SourceRejection("Unbalanced quotes");
  end();
  if (!labelled) return value;
  return kept.join("\n") || null;
}

export function selectInput(data) {
  const title = selectFacts(data.title);
  const description = selectFacts(data.description);
  const revision = selectFacts(data.revisionReason);
  if (data.revisionReason && !revision?.trim()) throw new SourceRejection("No current revision");
  if (!title?.trim() || (data.description && !description?.trim() && !revision?.trim()))
    throw new SourceRejection("No current facts");
  return { title, description, dueOn: data.dueOn, revisionReason: revision };
}
