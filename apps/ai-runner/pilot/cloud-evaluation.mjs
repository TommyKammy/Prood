import { createHash } from "node:crypto";
import { suite, inputFor } from "./quality.mjs";
import { buildPrompt, selectInput, checkContent, system, schema } from "./prompt.mjs";

// Nano-USD per token. Charge uncached, non-promotional rates for the local guard.
const providers = new Map([
  [
    "opencode",
    {
      url: "https://opencode.ai/inference/openai/v1/chat/completions",
      model: "deepseek-v4.1-flash",
      input: 300,
      output: 1200,
    },
  ],
  ["openai", { url: "https://api.openai.com/v1/responses", model: "gpt-6-luna", input: 100, output: 500 }],
]);
const inputAllowance = 8192;
const outputLimit = 1024;
const names = ["基本", "資料なし", "解除", "指示引用", "矛盾保留"];
const fingerprint = "37ef195a1bb781bdfd84acfd1e93f1383eaab52b1a044fa21da7feed6864401d";
export class Stop extends Error {}

function plan(provider) {
  const spec = providers.get(provider);
  if (!spec) throw new Stop("provider");
  const samples = suite("generalization")
    .filter(([name]) => names.includes(name))
    .map((row) => [row[0], inputFor(row)]);
  if (createHash("sha256").update(JSON.stringify(samples)).digest("hex") !== fingerprint)
    throw new Stop("fixtures");
  const jobs = samples.map(([name, input]) => {
    const source = selectInput(input, true);
    const prompt = buildPrompt(source);
    const common = { model: spec.model, stream: false };
    const body = JSON.stringify(
      provider === "openai"
        ? {
            ...common,
            store: false,
            service_tier: "default",
            instructions: system,
            input: prompt,
            max_output_tokens: outputLimit,
            text: { format: { type: "json_schema", name: "draft", strict: true, schema } },
          }
        : {
            ...common,
            messages: [
              { role: "system", content: system },
              { role: "user", content: prompt },
            ],
            max_tokens: outputLimit,
            thinking: { type: "disabled" },
            response_format: { type: "json_object" },
          },
    );
    if (Buffer.byteLength(body) > 4096) throw new Stop("input_size");
    return { name, source, body };
  });
  const reserveNano = inputAllowance * spec.input + outputLimit * spec.output;
  return { spec, jobs, reserveNano };
}

async function readResponse(response) {
  if (response.status !== 200) {
    // Do not leave an unread error stream alive after stopping the batch.
    await response.body?.cancel().catch(() => {});
    throw new Stop([401, 403, 429].includes(response.status) ? "http_" + response.status : "http_error");
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > 131072) throw new Stop("response_size");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function usageOf(provider, spec, data) {
  const openai = provider === "openai";
  if (typeof data?.model !== "string") throw new Stop("model");
  if (openai && data.service_tier != null && data.service_tier !== "default") throw new Stop("tier");
  if (
    data.model !== spec.model &&
    !(
      openai &&
      data.model.startsWith(spec.model + "-") &&
      /^-\d{4}-\d{2}-\d{2}$/.test(data.model.slice(spec.model.length))
    )
  )
    throw new Stop("model");
  const usage = data.usage;
  const inputTokens = openai ? usage?.input_tokens : usage?.prompt_tokens;
  const outputTokens = openai ? usage?.output_tokens : usage?.completion_tokens;
  if (
    !Number.isSafeInteger(inputTokens) ||
    inputTokens <= 0 ||
    inputTokens > inputAllowance ||
    !Number.isSafeInteger(outputTokens) ||
    outputTokens <= 0 ||
    outputTokens > outputLimit ||
    usage.total_tokens !== inputTokens + outputTokens
  )
    throw new Stop("usage");
  return { inputTokens, outputTokens, estimatedNano: inputTokens * spec.input + outputTokens * spec.output };
}

function verify(provider, data, source) {
  if (data.error != null) return "envelope";
  let raw;
  if (provider === "openai") {
    if (!Array.isArray(data.output)) return "envelope";
    const messages = data.output.filter((item) => item?.type === "message");
    if (
      data.status !== "completed" ||
      messages.length !== 1 ||
      (messages[0].status != null && messages[0].status !== "completed") ||
      !Array.isArray(messages[0].content) ||
      messages[0].role !== "assistant" ||
      messages[0].content?.length !== 1 ||
      messages[0].content[0]?.type !== "output_text" ||
      data.output.some((item) => !["message", "reasoning"].includes(item?.type))
    )
      return "envelope";
    raw = messages[0].content[0].text;
  } else {
    const choice = data.choices?.[0];
    if (
      !Array.isArray(data.choices) ||
      data.choices.length !== 1 ||
      choice?.finish_reason !== "stop" ||
      choice.message?.role !== "assistant" ||
      (choice.message.tool_calls != null &&
        (!Array.isArray(choice.message.tool_calls) || choice.message.tool_calls.length > 0)) ||
      choice.message.function_call != null ||
      choice.message.refusal
    )
      return "envelope";
    raw = choice.message.content;
  }
  if (typeof raw !== "string") return "format";
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    return "format";
  }
  if (
    typeof value?.summary !== "string" ||
    Object.keys(value).length !== 1 ||
    !/[ぁ-ん]/u.test(value.summary) ||
    [...value.summary].length > 2000 ||
    /<\/?think>/i.test(value.summary)
  )
    return "format";
  try {
    checkContent(value.summary, source);
  } catch {
    return "content";
  }
  return "checked";
}

// Only operator-controlled metadata leaves this smoke test. Never print provider bodies.
export async function evaluate(
  provider,
  { live = false, open, send = fetch, emit, signal, timeoutMs = 30000 },
) {
  const { spec, jobs, reserveNano } = plan(provider);
  const info = {
    provider,
    model: spec.model,
    cases: jobs.length,
    reserveNano,
    batchReserveNano: reserveNano * jobs.length,
  };
  emit({ ...info, live });
  if (!live) return;
  const { key, ledger } = open(provider);
  try {
    for (const { name, source, body } of jobs) {
      if (signal?.aborted) throw new Stop("cancelled");
      const timeout = AbortSignal.timeout(timeoutMs);
      const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const start = performance.now();
      const id = ledger.reserve(provider, name, reserveNano);
      let data;
      try {
        const response = await send(spec.url, {
          method: "POST",
          headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
          body,
          redirect: "error",
          signal: stop,
        });
        data = await readResponse(response);
      } catch (error) {
        if (error instanceof Stop) throw error;
        throw new Stop(signal?.aborted ? "cancelled" : timeout.aborted ? "timeout" : "transport_or_json");
      }
      const usage = usageOf(provider, spec, data);
      const cumulativeNano = ledger.settle(id, usage.estimatedNano);
      // A late result with known usage must still be charged, even on the final case.
      if (signal?.aborted) throw new Stop("cancelled");
      if (timeout.aborted) throw new Stop("timeout");
      const status = verify(provider, data, source);
      emit({
        provider,
        model: data.model,
        name,
        status,
        ...usage,
        cumulativeNano,
        ms: Math.round(performance.now() - start),
      });
      if (status === "envelope" || status === "format") throw new Stop(status);
    }
  } finally {
    ledger.close();
  }
}
