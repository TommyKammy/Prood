// Local SQLite development instance only. No provider credentials in CLI arguments.
import {
  createAiUseCases,
  createAuditBackpressureGuard,
  createSystemIdGenerator,
  resolveAuditBackpressurePolicyFromEnv,
} from "@prood/application";
import { createSqliteDatabase } from "@prood/persistence-sqlite";
import {
  createAiSecretCipherFromEnv,
  createOpenAiCompatibleLlmClient,
  resolveAiEgressPolicyFromEnv,
} from "@prood/integration-llm";
import { selectedCloudModel } from "@prood/domain";
import { resolveServerConfig } from "./dist/index.js";
import {
  compare,
  fixtures,
  models,
  withComparisonGateway,
} from "../ai-runner/pilot/cloud-comparison.mjs";
import { existsSync, openSync, writeFileSync, closeSync } from "node:fs";

const revision = process.env.PROOD_COMPARE_REVISION ?? "c3";
const [workspaceId, userId, mode, dir] = process.argv.slice(2);
if (
  process.env.NODE_ENV !== "development" ||
  !existsSync("prood.sqlite") ||
  !workspaceId ||
  !userId
)
  throw Error("Local development only");
const db = createSqliteDatabase({ filePath: "prood.sqlite" });
const actor = { actorType: "user", channel: "system", userId };
const clock = { now: () => new Date() };
const llmGateway = createOpenAiCompatibleLlmClient(resolveAiEgressPolicyFromEnv(process.env));
const ai = createAiUseCases({
  uow: db.uow,
  clock,
  idGenerator: createSystemIdGenerator(),
  auditBackpressure: createAuditBackpressureGuard({
    uow: db.uow,
    clock,
    policy: resolveAuditBackpressurePolicyFromEnv(process.env, { retracedConfigured: false }),
  }),
  llmGateway,
  aiSecretCipher: createAiSecretCipherFromEnv(process.env, resolveServerConfig().secret),
});
let stop = false;
for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, () => {
    stop = true;
  });
async function run() {
  const initial = await db.uow.run(async (r) => {
    const user = await r.users.findById(userId);
    const member = await r.memberships.findByWorkspaceAndUser(workspaceId, userId);
    if (!user || user.disabledAt != null || member?.role !== "admin")
      throw Error("Active workspace admin required");
    return r.ai.findSettings(workspaceId);
  });
  if (
    !initial ||
    initial.enabled ||
    initial.monthlyBudgetMicros !== null ||
    Object.keys(initial.cloud?.routes ?? {}).length ||
    initial.baseUrl
  )
    throw Error("Expected unused gateway");
  for (const [p, m] of Object.entries(models)) {
    if (!llmGateway.allowsCloudHost(p)) throw Error("Host not allowed");
    const catalog = initial.cloud?.keys[p]?.catalog;
    if (!catalog || selectedCloudModel(p, catalog) !== m) throw Error("Unexpected model");
  }
  console.error("Preflight", revision, fixtures(revision).length, models);
  if (!mode) return;
  if (mode !== "--live" || !dir || process.argv.length !== 6)
    throw Error("Expected --live and a private output directory");
  const files = new Map();
  try {
    for (const p of Object.keys(models))
      files.set(p, openSync(dir + "/" + p + ".txt", "wx", 0o600));
    await withComparisonGateway(
      initial,
      (patch) => ai.updateAiSettings(actor, workspaceId, patch),
      async (version) => {
        for (const [p, fd] of [...files].reverse()) {
          await compare(
            p,
            async (evaluation) => {
              if (stop) throw Error("Stopped");
              const res = await ai.directGeneration(actor, workspaceId, {
                probe: p,
                version,
                evaluation,
              });
              if (!res.ok) throw Error("Generation stopped " + res.status + " " + res.code);
              return { ...res.data, content: res.data.summary };
            },
            (line) => writeFileSync(fd, line),
            revision,
          );
        }
      },
    );
  } finally {
    for (const fd of files.values()) closeSync(fd);
  }
}
try {
  await run();
} finally {
  await db.close();
}
