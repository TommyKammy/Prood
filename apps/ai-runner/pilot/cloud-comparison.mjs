import {
  participantPrompt,
  requireParticipantCopy,
  draftPrompt,
  requireFacts,
  requireGrounding,
  withdrawnSentence,
} from "./cloud-draft.mjs";
import { createHash } from "node:crypto";
import { suite, inputFor, check } from "./quality.mjs";
import { buildPrompt, selectInput, SourceRejection, system, checkContent } from "./prompt.mjs";

export const models = Object.freeze({ openai: "gpt-6-luna", opencode_go: "deepseek-v4.1-flash" });
export const comparisonMode = (revision) =>
  revision === "c4" ? "final" : revision === "c3b" ? "grounding" : "generalization";
export function fixtures(revision = "c3") {
  if (!["c3", "c3a", "c3b", "c4"].includes(revision)) throw Error("Unknown comparison");
  const improved = revision !== "c3";
  const grounded = revision === "c3b" || revision === "c4";
  const rows = suite(comparisonMode(revision)).map((entry) => {
    const input = inputFor(entry);
    let source;
    try {
      source = selectInput(input, true, improved, grounded ? withdrawnSentence : undefined);
    } catch (e) {
      if (!(e instanceof SourceRejection)) throw e;
    }
    const prompt = source
      ? revision === "c4"
        ? participantPrompt(source)
        : improved
          ? draftPrompt(source, grounded)
          : buildPrompt(source)
      : null;
    return { entry, input, source, prompt };
  });
  const payload = [system, rows.map(({ entry, input, prompt }) => [entry[0], input, prompt])];
  if (
    createHash("sha256").update(JSON.stringify(payload)).digest("hex") !==
    (revision === "c4"
      ? "e6264bbacd85ddecf608ced158478ef3ff4b4c49fca8369b576b66bae6894014"
      : grounded
        ? "2386bf453b6af5f0ad04cd01f83512dc95725ae8c357885acbefc2ac18fc1e94"
        : improved
          ? "17a23262243634d431456819fe7d198c434b09696afd3944a47136910f0cb196"
          : "5a4abc991bd1659b62af3e76ba76f4e35141ddeb2384b15de090894ff815025d")
  )
    throw Error(
      "Comparison fixture drift " +
        createHash("sha256").update(JSON.stringify(payload)).digest("hex"),
    );
  return rows;
}

export async function compare(provider, generate, record, revision = "c3") {
  if (!Object.hasOwn(models, provider)) throw Error("Unsupported provider");
  const rows = fixtures(revision);
  for (let index = 0; index < 3 * rows.length; index++) {
    const { entry, input, source, prompt } = rows[index % rows.length];
    const start = performance.now();
    const row = {
      ...(revision !== "c3" && { revision }),
      mode: comparisonMode(revision),
      index,
      name: entry[0],
      bytes: Buffer.byteLength(JSON.stringify(input)),
      provider,
      model: models[provider],
    };
    let stage;
    if (!prompt) stage = "input";
    else {
      const result = await generate({ provider, model: row.model, index, system, prompt });
      if (
        (result.model !== row.model &&
          !(
            provider === "openai" &&
            result.model?.startsWith(row.model) &&
            /^-\d{4}-\d{2}-\d{2}$/.test(result.model.slice(row.model.length))
          )) ||
        !Number.isSafeInteger(result.costMicros) ||
        result.costMicros < 0
      )
        throw Error("Unverified model or usage");
      row.costMicros = result.costMicros;
      let value;
      try {
        value = JSON.parse(result.content);
      } catch {
        stage = "json";
      }
      const text = value?.summary;
      if (
        !stage &&
        (typeof text !== "string" ||
          Object.keys(value).length !== 1 ||
          !/[ぁ-ん]/u.test(text) ||
          [...text].length > 2000 ||
          /<\/?think>/i.test(text))
      )
        stage = "summary";
      if (!stage) {
        try {
          checkContent(text, source);
          if (revision !== "c3") requireFacts(text, source);
          if (revision === "c3b" || revision === "c4") requireGrounding(text, source);
          if (revision === "c4") requireParticipantCopy(text);
        } catch {
          stage = "content";
        }
        if (!stage)
          Object.assign(row, { text, chars: [...text].length, match: check(text, entry) });
      }
    }
    row.ms = Math.round(performance.now() - start);
    if (stage) row.error = "unavailable";
    record(
      JSON.stringify(row) + (stage ? "\nfailure " + index + " 44 rejected:" + stage : "") + "\n",
    );
    if (stage === "json") throw Error("Unexpected output format");
  }
}

// Never retry a conflicting settings write with a newer version.
export async function withComparisonGateway(initial, update, run) {
  if (initial.enabled !== false || initial.monthlyBudgetMicros !== null || !initial.updatedAt)
    throw Error("Expected inactive gateway without a spending limit");
  const change = await update({
    enabled: true,
    monthlyBudgetMicros: 1000000,
    expectedUpdatedAt: initial.updatedAt,
  });
  if (!change.ok) throw Error("Enable failed " + change.status);
  const version = change.data.settings.updatedAt;
  try {
    await run(version);
  } finally {
    const restore = await update({
      enabled: false,
      monthlyBudgetMicros: null,
      expectedUpdatedAt: version,
    });
    if (!restore.ok) throw Error("Check gateway restoration: " + restore.status);
  }
}
