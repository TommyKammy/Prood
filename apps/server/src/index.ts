import { workerSettings } from "./worker-settings.js";
import { assertRecoveryReady, createWorkerService, scheduleDedicatedCutover, scheduleReplayCutover } from "@prood/persistence-common";
import { exportRecovery, reconcileRestore } from "@prood/worker";
import { selectContentEncoding } from "./content-encoding.js";
import { getRequestListener, serve } from "@hono/node-server";
import { Hono, type Context } from "hono";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, fsyncSync, openSync, unlinkSync, realpathSync, writeFileSync,
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
} from "node:fs";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  brotliCompressSync,
  constants as zlibConstants,
  gzipSync,
} from "node:zlib";
import {
  createAttachmentUseCases,
  createAuditBackpressureGuard,
  createRealtimeHub,
  createRealtimeUseCases,
  createSystemIdGenerator,
  createWorkflowApprovalUseCases,
  createWorkUseCases,
  getRetentionPolicyWarnings,
  isDevelopmentOrTest,
  resolveAuditBackpressurePolicyFromEnv,
  resolveRetentionPolicyFromEnv,
  type Clock,
  type PostgresTxidGuardMode,
  type TelemetryPort,
} from "@prood/application";
import { createKnowledgeUseCases } from "@prood/feature-knowledge/server";
import {
  createBetterAuthAdapter,
  createBetterAuthBreakGlassVerifier,
} from "@prood/integration-better-auth";
import {
  createEnterpriseOidcAdapter,
  resolveAuthProfileFromEnv,
  resolveEnterpriseOidcConfigFromEnv,
  type EnterpriseOidcConfig,
} from "@prood/integration-enterprise-oidc";
import { createProodAccessKitEvaluatorFromEnv } from "@prood/integration-accesskit";
import {
  createDraflowOperatorClientFromEnv,
  resolveDraflowOperatorConsoleUrlFromEnv,
} from "@prood/integration-draflow";
import { createSmtpEmailTransportFromEnv } from "@prood/integration-email";
import { createProodMcpServer } from "@prood/integration-mcp-sdk";
import {
  createAiSecretCipherFromEnv,
  createOpenAiCompatibleLlmClient,
  resolveAiEgressPolicyFromEnv,
} from "@prood/integration-llm";
import { createOtelTelemetryFromEnv } from "@prood/integration-otel";
import {
  createRetracedAuditLogPort,
  createRetracedClientFromEnv,
  type RetracedClient,
} from "@prood/integration-retraced";
import {
  createAttachmentStorageFromEnv,
  resolveAttachmentLimitsFromEnv,
} from "@prood/integration-storage";
import {
  OUTBOX_SCHEMA_VERSION,
  isValidEntityId,
  isValidSignupMode,
  normalizeSignupDomain,
  type AuditActorContext,
  type SignupMode,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import {
  backfillTaskCompletion,
  changeStatusRole,
  createPassphraseKeyMaterial,
  parseBackupKeyMaterial,
  readCompletionPreflight,
  readPurgePreflight,
  readStatusFieldPreflight,
  type BackupKeyMaterial,
  type KyselyBackedDatabaseClient,
} from "@prood/persistence-common";
import {
  backupPostgresDatabase,
  createPostgresDatabase,
  createPostgresRealtimeListener,
  readPostgresCompletionPreflight,
  readPostgresPurgePreflight,
  restorePostgresDatabase,
} from "@prood/persistence-postgres";
import {
  backupSqliteDatabase,
  createSqliteDatabase,
  readSqliteCompletionPreflight,
  readSqlitePurgePreflight,
  readSqliteStatusFieldPreflight,
  restoreSqliteDatabase,
} from "@prood/persistence-sqlite";
import {
  createDraflowHttpDispatcher,
  createProodWorker,
  resolveWorkerMetricsServerConfig,
  resolveWorkerOutboxRetryOptions,
  startWorkerMetricsServer,
  type WorkerMetricsServerHandle,
} from "@prood/worker";
import { createApp } from "./app.js";

export { createApp, type AppDeps, type RealtimeAppOptions } from "./app.js";

const DEV_FALLBACK_AUTH_SECRET = "prood-dev-secret-change-in-production-32";

export interface ServerConfig {
  port: number;
  hostname: string;
  baseURL: string;
  secret: string;
  mcpResource: string;
}

export function resolveServerConfig(
  env: NodeJS.ProcessEnv = process.env,
): ServerConfig {
  const rawPort = env.PORT ?? "3000";
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new RangeError(`Invalid PORT: ${rawPort}`);
  }

  const rawHost = env.HOST?.trim() || "127.0.0.1";
  const hostname =
    rawHost.startsWith("[") && rawHost.endsWith("]")
      ? rawHost.slice(1, -1)
      : rawHost;
  const urlHost = hostname.includes(":") ? `[${hostname}]` : hostname;
  const baseURL = (env.PROOD_BASE_URL ?? `http://${urlHost}:${port}`).replace(
    /\/+$/,
    "",
  );
  new URL(baseURL);
  const mcpResource = `${baseURL}/mcp`;

  const rawSecret = env.PROOD_AUTH_SECRET;
  let secret: string;
  if (rawSecret !== undefined) {
    if (rawSecret.trim().length < 32) {
      throw new Error(
        "PROOD_AUTH_SECRET must be at least 32 characters when configured",
      );
    }
    secret = rawSecret;
  } else if (!isDevelopmentOrTest(env.NODE_ENV)) {
    throw new Error(
      "PROOD_AUTH_SECRET (>= 32 chars) is required unless NODE_ENV is development or test",
    );
  } else {
    secret = DEV_FALLBACK_AUTH_SECRET;
  }

  return {
    port,
    hostname,
    baseURL,
    secret,
    mcpResource,
  };
}

function parseOptionalPositiveInt(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === "") {
    return undefined;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new RangeError(`Expected a positive integer, received: ${raw}`);
  }
  return Math.trunc(parsed);
}

function parseSignupDomains(raw: string | undefined): string[] | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const domains: string[] = [];
  for (const part of raw.split(",")) {
    if (part.trim() === "") {
      continue;
    }
    const domain = normalizeSignupDomain(part);
    if (!domain) {
      throw new Error(`Invalid allowed sign-up domain: ${part}`);
    }
    if (!domains.includes(domain)) {
      domains.push(domain);
    }
  }
  return domains;
}

export async function applyStartupInstanceSettings(
  db: KyselyBackedDatabaseClient,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const rawMode = env.PROOD_SIGNUP_MODE?.trim();
  const rawDomains = env.PROOD_ALLOWED_SIGNUP_DOMAINS;
  if (!rawMode && rawDomains === undefined) {
    return;
  }
  let signupMode: SignupMode | undefined;
  if (rawMode) {
    if (!isValidSignupMode(rawMode)) {
      throw new Error(
        `Invalid PROOD_SIGNUP_MODE: ${rawMode} (expected invite_only or allowed_domains)`,
      );
    }
    signupMode = rawMode;
  }
  const domains = parseSignupDomains(rawDomains);
  await db.uow.run(async (repos) => {
    const current = await repos.instanceSettings.get();
    const nextMode = signupMode ?? current.signupMode;
    const nextDomains = domains ?? current.allowedDomains;
    if (nextMode === "allowed_domains" && nextDomains.length === 0) {
      throw new Error(
        "PROOD_ALLOWED_SIGNUP_DOMAINS is required when signup mode is allowed_domains",
      );
    }
    await repos.instanceSettings.update({
      signupMode: nextMode,
      allowedDomains: nextDomains,
      updatedAt: new Date().toISOString(),
    });
  });
}

export interface AdminCliDeps {
  db?: KyselyBackedDatabaseClient;
  env?: NodeJS.ProcessEnv;
  clock?: Clock;
  writeLine?: (line: string) => void;
}

function parseCliArgs(
  argv: readonly string[],
  booleanFlags: ReadonlySet<string> = new Set(),
): {
  command: string;
  options: Map<string, string>;
  flags: Set<string>;
} {
  const command = argv[0] ?? "";
  const options = new Map<string, string>();
  const flags = new Set<string>();
  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (!arg.startsWith("--")) {
      throw new Error(`Unexpected argument: ${arg}`);
    }
    const key = arg.slice(2);
    if (booleanFlags.has(key)) {
      flags.add(key);
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`Missing value for --${key}`);
    }
    if (key === "actor-id" && options.has(key)) throw new Error("Duplicate --actor-id");
    options.set(key, value);
    index += 1;
  }
  return { command, options, flags };
}

function parseTtlMinutes(raw: string | undefined): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`Invalid --ttl-minutes value: ${raw}`);
  }
  return parsed;
}

/**
 * Runs the short-lived admin CLI against the configured Prood database and
 * returns a process exit code. It never starts the HTTP server.
 */
export async function runAdminCli(
  argv: readonly string[],
  deps: AdminCliDeps = {},
): Promise<number> {
  const env = deps.env ?? process.env;
  const writeLine = deps.writeLine ?? ((line: string) => console.log(line));
  const afterAdmin = argv[0] === "admin" ? argv.slice(1) : argv;
  const commandArgs = afterAdmin[0] === "--" ? afterAdmin.slice(1) : afterAdmin;

  if (commandArgs[0] === "worker-stop") {
    const [, workspaceId, reason, ...workerIds] = commandArgs;
    if (!workspaceId || !isValidEntityId("wks", workspaceId) || !reason?.trim() || !workerIds.length) {
      writeLine("Usage: admin worker-stop <workspace> <reason> <worker...|--all>");
      return 1;
    }
    let db: KyselyBackedDatabaseClient | undefined;
    try {
      db = deps.db ?? selectDatabaseClient(env);
      await assertRecoveryReady(db);
      const service = createWorkerService(db);
      const all = workerIds.length === 1 && workerIds[0] === "--all";
      await service.stop({ workspaceId, userId: "host-cli", workerIds: all ? [] : workerIds, all, reason, cli: true });
      writeLine("Workers stopped");
      return 0;
    } catch {
      writeLine("Unable to stop workers");
      return 1;
    } finally {
      if (!deps.db) await db?.close();
    }
  }

  if (commandArgs[0] === "worker-secret") {
    const [, workspaceId, dutyId, flag, actor, output, path] = commandArgs;
    if (commandArgs.length !== 7 || !workspaceId || !isValidEntityId("wks", workspaceId) ||
      !dutyId || flag !== "--actor-id" || !actor || !isValidEntityId("usr", actor) ||
      output !== "--out" || !path || !isAbsolute(path)) {
      writeLine("Usage: admin worker-secret <workspace> <duty> --actor-id <user> --out <absolute-file>");
      return 1;
    }
    let db: KyselyBackedDatabaseClient | undefined;
    let fd: number | undefined;
    let delivered = false;
    try {
      db = deps.db ?? selectDatabaseClient(env);
      await assertRecoveryReady(db);
      const dir = statSync(dirname(path));
      if (!dir.isDirectory() || !process.getuid || dir.uid !== process.getuid() || (dir.mode & 0o077) !== 0)
        throw new Error("Private directory required");
      fd = openSync(path, "wx", 0o600);
      const clock = deps.clock ?? { now: () => new Date() };
      const policy = resolveAuditBackpressurePolicyFromEnv(env, {
        retracedConfigured: Boolean(createRetracedClientFromEnv(env)),
      });
      const guard = createAuditBackpressureGuard({ uow: db.uow, clock, policy });
      const service = createWorkerService(db, {
        ...workerSettings(env), now: () => clock.now(), checkCapacity: () => guard.enforceOrThrow("worker.operation"),
      });
      const result = await service.issue({ workspaceId, userId: actor, dutyId });
      writeFileSync(fd, result.credential, "utf8");
      fsyncSync(fd);
      delivered = true;
      writeLine("Worker credential issued");
      return 0;
    } catch {
      writeLine("Worker credential delivery failed");
      return 1;
    } finally {
      if (fd !== undefined) {
        closeSync(fd);
        if (!delivered) { try { unlinkSync(path); } catch { /* no paths in diagnostics */ } }
      }
      if (!deps.db) await db?.close();
    }
  }

  if (commandArgs[0] === "business-app-secret") {
    const [, workspaceId, id, version, flag, actor, output, path] = commandArgs;
    if (commandArgs.length !== 8 || !workspaceId || !isValidEntityId("wks", workspaceId) ||
      !id || !isValidEntityId("app", id) || !version || !/^[1-9][0-9]*$/.test(version) ||
      !Number.isSafeInteger(Number(version)) || flag !== "--actor-id" || !actor || !isValidEntityId("usr", actor) ||
      output !== "--out" || !path || !isAbsolute(path)) {
      writeLine("Usage: admin business-app-secret <workspace> <app> <version> --actor-id <user> --out <absolute-file>");
      return 1;
    }
    let db: KyselyBackedDatabaseClient | undefined;
    let fd: number | undefined;
    let delivered = false;
    try {
      db = deps.db ?? selectDatabaseClient(env);
      await assertRecoveryReady(db);
      const dir = statSync(dirname(path));
      if (!dir.isDirectory() || !process.getuid || dir.uid !== process.getuid() || (dir.mode & 0o077) !== 0)
        throw new Error("Private directory required");
      fd = openSync(path, "wx", 0o600);
      const clock = deps.clock ?? { now: () => new Date() };
      const policy = resolveAuditBackpressurePolicyFromEnv(env, {
        retracedConfigured: Boolean(createRetracedClientFromEnv(env)),
      });
      const work = createWorkUseCases({
        uow: db.uow, idGenerator: createSystemIdGenerator(), clock,
        authzEvaluator: createProodAccessKitEvaluatorFromEnv(env),
        auditBackpressure: createAuditBackpressureGuard({ uow: db.uow, clock, policy }),
      });
      const result = await work.manageBusinessApps({ actorType: "user", userId: actor, channel: "system" },
        workspaceId, { kind: "rotate", id, input: { expectedVersion: Number(version) } });
      if (!result.ok || !result.data.clientSecret) throw new Error("Not issued");
      writeFileSync(fd, result.data.clientSecret, "utf8");
      fsyncSync(fd);
      delivered = true;
      writeLine(JSON.stringify({ appId: id, version: Number(version) + 1 }));
      return 0;
    } catch {
      writeLine("Credential delivery failed. Check registration version, permissions and private output directory.");
      return 1;
    } finally {
      if (fd !== undefined) {
        closeSync(fd);
        if (!delivered) { try { unlinkSync(path); } catch { /* no paths in diagnostics */ } }
      }
      if (!deps.db) await db?.close();
    }
  }

  if (commandArgs[0] === "mcp-control") {
    const operation = commandArgs[1];
    const clientOp = operation === "grant" || operation === "revoke";
    const clientId = clientOp ? commandArgs[2] : undefined;
    const actor = commandArgs.at(-1);
    if (commandArgs.length !== (clientOp ? 5 : 4) || commandArgs.at(-2) !== "--actor-id"
        || !actor || !isValidEntityId("usr", actor)
        || (clientOp ? !clientId || !/^[A-Za-z0-9_.:-]{1,128}$/.test(clientId)
          : operation !== "stop" && operation !== "resume")) {
      writeLine(JSON.stringify({ error: "Usage: admin mcp-control (stop|resume|grant <client>|revoke <client>) --actor-id <usr_id>" }));
      return 1;
    }
    let db: KyselyBackedDatabaseClient | undefined;
    try {
      db = deps.db ?? selectDatabaseClient(env);
      const ids = createSystemIdGenerator();
      const enabled = operation === "resume";
      await db.uow.run(async repos => {
        await repos.instanceSettings.lockForUpdate?.();
        const user = await repos.users.findById(actor);
        if (!user?.isInstanceAdmin || user.disabledAt != null) throw new Error("Forbidden");
        if (clientId) {
          const clients = new Set((await repos.instanceSettings.mcpPolicy()).clients);
          if (operation === "grant") clients.add(clientId);
          else clients.delete(clientId);
          await repos.instanceSettings.setMcpClients([...clients].sort());
        } else {
          await repos.instanceSettings.setMcpEnabled(enabled);
        }
        await repos.outbox.append({
          id: ids.next("out"), eventId: ids.next("evt"), schemaVersion: OUTBOX_SCHEMA_VERSION,
          workspaceId: null, projectId: null, actorType: "user", actorUserId: user.id,
          eventType: "mcp.control.changed", action: "mcp." + operation, channel: "system",
          outcome: "succeeded", targetType: "instance", targetId: null, reasonCode: null,
          payload: clientId ? { clientId } : { enabled }, occurredAt: new Date().toISOString(),
        });
      });
      writeLine(JSON.stringify(clientId ? { operation, clientId } : { enabled }));
      return 0;
    } catch {
      writeLine(JSON.stringify({ error: "Cannot change MCP policy. Check administrator, database and audit." }));
      return 1;
    } finally {
      if (!deps.db) await db?.close();
    }
  }

  // Repair runs on v66 before startup. Never apply migrations via this command.
  if (commandArgs[0] === "completion-backfill") {
    const file = commandArgs[2];
    const valid = commandArgs[1] === "--file" && file && (commandArgs.length === 3 ||
      (commandArgs.length === 5 && commandArgs[3] === "--actor-id"));
    const actor = commandArgs[4] ?? env.PROOD_OPERATOR_ID;
    let db: KyselyBackedDatabaseClient | undefined;
    try {
      let plan: unknown;
      if (valid) {
        try { plan = JSON.parse(readFileSync(file, "utf8")); }
        catch { plan = null; }
      }
      const driver = env.PROOD_DB_DRIVER ?? (env.DATABASE_URL ? "postgres" : "sqlite");
      if (!deps.db && driver === "sqlite" && !existsSync(env.PROOD_SQLITE_PATH ?? resolve("prood.sqlite"))) {
        throw new Error("Missing SQLite file");
      }
      db = deps.db ?? selectDatabaseClient(env);
      const result = await backfillTaskCompletion(db, plan, actor ?? "");
      writeLine(JSON.stringify({ driver: db.driver, ...result }));
      return 0;
    } catch {
      writeLine(JSON.stringify({ error: "Cannot apply review. Check --actor-id, the v66 database, audit and completion-preflight --details." }));
      return 1;
    } finally {
      if (!deps.db) await db?.close();
    }
  }

  if (commandArgs[0] === "status-field-role") {
    const file = commandArgs[2];
    const actor = commandArgs[4];
    const valid = commandArgs.length === 5 && commandArgs[1] === "--file" && file &&
      commandArgs[3] === "--actor-id" && actor && isValidEntityId("usr", actor);
    let db: KyselyBackedDatabaseClient | undefined;
    try {
      let plan: unknown;
      if (file && commandArgs[1] === "--file") {
        try { plan = JSON.parse(readFileSync(file, "utf8")); }
        catch { plan = null; }
      }
      const driver = env.PROOD_DB_DRIVER ?? (env.DATABASE_URL ? "postgres" : "sqlite");
      if (!deps.db && driver === "sqlite" && !existsSync(env.PROOD_SQLITE_PATH ?? resolve("prood.sqlite"))) {
        throw new Error("Missing SQLite file");
      }
      db = deps.db ?? selectDatabaseClient(env);
      writeLine(JSON.stringify(await changeStatusRole(db, plan, valid ? actor : "")));
      return 0;
    } catch {
      writeLine(JSON.stringify({ error: valid
        ? "Cannot change status role. Check operator, plan, project versions and audit availability."
        : "Usage: admin status-field-role --file <plan.json> --actor-id <usr_id>" }));
      return 1;
    } finally {
      if (!deps.db) await db?.close();
    }
  }

  if (commandArgs[0] === "purge-preflight") {
    const driver = deps.db?.driver ?? env.PROOD_DB_DRIVER ?? (env.DATABASE_URL ? "postgres" : "sqlite");
    try {
      if (commandArgs.length !== 1) throw new Error("Unexpected arguments");
      const report = deps.db ? await readPurgePreflight(deps.db)
        : driver === "sqlite" ? await readSqlitePurgePreflight(env.PROOD_SQLITE_PATH ?? resolve("prood.sqlite"))
        : driver === "postgres" && env.DATABASE_URL
          ? await readPostgresPurgePreflight(env.DATABASE_URL, env.PROOD_PG_SCHEMA?.trim()) : undefined;
      if (!report) throw new Error("Invalid database configuration");
      writeLine(JSON.stringify({ driver, ...report }));
      return [report.task, report.note].some(r => r.residual || r.unverified) ? 2 : 0;
    } catch {
      writeLine(JSON.stringify({ error: "Cannot inspect purge history. Check admin purge-preflight, v72+ schema and read access." }));
      return 1;
    }
  }

  if (commandArgs[0] === "status-field-preflight") {
    let db: KyselyBackedDatabaseClient | undefined;
    try {
      const driver = env.PROOD_DB_DRIVER ?? (env.DATABASE_URL ? "postgres" : "sqlite");
      if (commandArgs.length !== 1 || (!deps.db && driver === "sqlite" &&
          !existsSync(env.PROOD_SQLITE_PATH ?? resolve("prood.sqlite")))) throw new Error("Invalid input");
      db = deps.db ?? (driver === "sqlite" ? undefined : selectDatabaseClient(env));
      const report = db ? await readStatusFieldPreflight(db) :
        await readSqliteStatusFieldPreflight(env.PROOD_SQLITE_PATH ?? resolve("prood.sqlite"));
      writeLine(JSON.stringify({ driver: db?.driver ?? driver, ...report }));
      return report.invalidTasks || report.blockers.length ? 2 : 0;
    } catch {
      writeLine(JSON.stringify({ error: "Cannot inspect status fields. Check the v67 database and read permissions." }));
      return 1;
    } finally {
      if (!deps.db) await db?.close();
    }
  }

  // This command must never initialize an instance or apply migrations.
  if (commandArgs[0] === "completion-preflight") {
    const details = commandArgs[1] === "--details";
    if (commandArgs.length !== (details ? 2 : 1)) {
      writeLine(JSON.stringify({ error: "Usage: admin completion-preflight [--details]" }));
      return 1;
    }
    const driver = deps.db?.driver ?? env.PROOD_DB_DRIVER ?? (env.DATABASE_URL ? "postgres" : "sqlite");
    try {
      let report;
      if (deps.db) {
        report = await readCompletionPreflight(deps.db, details);
      } else if (driver === "sqlite") {
        report = await readSqliteCompletionPreflight(env.PROOD_SQLITE_PATH ?? resolve("prood.sqlite"), details);
      } else if (driver === "postgres" && env.DATABASE_URL) {
        report = await readPostgresCompletionPreflight(env.DATABASE_URL, env.PROOD_PG_SCHEMA?.trim(), details);
      } else {
        writeLine(JSON.stringify({ error: "Check PROOD_DB_DRIVER and DATABASE_URL" }));
        return 1;
      }
      writeLine(JSON.stringify({ driver, ...report }));
      return report.totals.reviewRequired ? 2 : 0;
    } catch {
      // Do not print database URLs, credentials or task data in operational logs.
      writeLine(JSON.stringify({ error: "Cannot read completion data. Check connection, schema and read permissions." }));
      return 1;
    }
  }

  let parsed: ReturnType<typeof parseCliArgs>;
  try {
    parsed = parseCliArgs(commandArgs);
  } catch (error) {
    writeLine(
      JSON.stringify({
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    return 1;
  }

  if (
    parsed.command !== "create" &&
    parsed.command !== "external-admin" &&
    parsed.command !== "bootstrap-token" &&
    parsed.command !== "reset-password-token"
  ) {
    writeLine(
      JSON.stringify({
        error: `Unknown admin command: ${parsed.command || "(missing)"}`,
      }),
    );
    return 1;
  }

  const ownsDb = deps.db === undefined;
  let db: KyselyBackedDatabaseClient;
  let config: ServerConfig;
  try {
    config = resolveServerConfig(env);
    db = deps.db ?? selectDatabaseClient(env);
    await db.migrate();
  } catch (error) {
    writeLine(
      JSON.stringify({
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    return 1;
  }

  try {
    const clock = deps.clock ?? { now: () => new Date() };
    const idGenerator = createSystemIdGenerator();
    const auth = createBetterAuthAdapter({
      db,
      secret: config.secret,
      baseURL: config.baseURL,
      mcpResource: config.mcpResource,
      clock,
    });
    const workUseCases = createWorkUseCases({
      uow: db.uow,
      idGenerator,
      clock,
      auth,
    });

    if (parsed.command === "create") {
      const email = parsed.options.get("email");
      const name = parsed.options.get("name");
      const password = parsed.options.get("password");
      if (!email || !name || !password) {
        writeLine(
          JSON.stringify({
            error:
              "Usage: admin create --email <email> --name <name> --password <password>",
          }),
        );
        return 1;
      }
      const result = await workUseCases.createInitialAdminDirect(
        { email, displayName: name, password },
        auth,
      );
      if (!result.ok) {
        writeLine(
          JSON.stringify({
            error: result.code,
            messageKey: result.messageKey,
          }),
        );
        return 1;
      }
      writeLine(JSON.stringify(result.data));
      return 0;
    }

    if (parsed.command === "external-admin") {
      const email = parsed.options.get("email");
      const name = parsed.options.get("name");
      const provider = parsed.options.get("provider");
      const subject = parsed.options.get("subject");
      if (!email || !name) {
        writeLine(
          JSON.stringify({
            error:
              "Usage: admin external-admin --email <email> --name <name> [--provider <providerId> --subject <sub>]",
          }),
        );
        return 1;
      }
      const result = await workUseCases.createExternalInitialAdmin({
        email,
        displayName: name,
        ...(provider !== undefined ? { authProvider: provider } : {}),
        ...(subject !== undefined ? { authSubject: subject } : {}),
      });
      if (!result.ok) {
        writeLine(
          JSON.stringify({
            error: result.code,
            messageKey: result.messageKey,
          }),
        );
        return 1;
      }
      writeLine(JSON.stringify(result.data));
      return 0;
    }

    if (parsed.command === "bootstrap-token") {
      let ttlMinutes: number | undefined;
      try {
        ttlMinutes = parseTtlMinutes(parsed.options.get("ttl-minutes"));
      } catch (error) {
        writeLine(
          JSON.stringify({
            error: error instanceof Error ? error.message : String(error),
          }),
        );
        return 1;
      }
      const result = await workUseCases.issueBootstrapToken({
        ...(ttlMinutes !== undefined ? { ttlMinutes } : {}),
      });
      if (!result.ok) {
        writeLine(
          JSON.stringify({
            error: result.code,
            messageKey: result.messageKey,
          }),
        );
        return 1;
      }
      writeLine(JSON.stringify(result.data));
      return 0;
    }

    const email = parsed.options.get("email");
    if (!email) {
      writeLine(
        JSON.stringify({
          error:
            "Usage: admin reset-password-token --email <email> [--ttl-minutes <n>]",
        }),
      );
      return 1;
    }
    let ttlMinutes: number | undefined;
    try {
      ttlMinutes = parseTtlMinutes(parsed.options.get("ttl-minutes"));
    } catch (error) {
      writeLine(
        JSON.stringify({
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      return 1;
    }
    const targetUser = await db.uow.run((repos) =>
      repos.users.findByEmail(email),
    );
    if (!targetUser) {
      writeLine(JSON.stringify({ error: "USER_NOT_FOUND" }));
      return 1;
    }
    let actorUserId: UserId | null = targetUser.isInstanceAdmin
      ? targetUser.id
      : null;
    if (!actorUserId) {
      const adminRow = await db.kysely
        .selectFrom("users")
        .select("id")
        .where("is_instance_admin", "=", 1)
        .where("disabled_at", "is", null)
        .executeTakeFirst();
      actorUserId = (adminRow?.id as UserId | undefined) ?? null;
    }
    if (!actorUserId) {
      writeLine(JSON.stringify({ error: "INSTANCE_ADMIN_NOT_FOUND" }));
      return 1;
    }
    const summaries = await db.uow.run((repos) =>
      repos.memberships.listSummariesForUser(targetUser.id),
    );
    let workspaceId: WorkspaceId | null = summaries[0]?.workspaceId ?? null;
    if (!workspaceId) {
      const workspaceRow = await db.kysely
        .selectFrom("workspaces")
        .select("id")
        .orderBy("id", "asc")
        .executeTakeFirst();
      workspaceId = (workspaceRow?.id as WorkspaceId | undefined) ?? null;
    }
    const actor: AuditActorContext = {
      userId: actorUserId,
      actorType: "user",
      channel: "system",
    };
    const result = await workUseCases.issuePasswordResetToken(
      actor,
      workspaceId,
      targetUser.id,
      {
        ...(ttlMinutes !== undefined ? { ttlMinutes } : {}),
      },
    );
    if (!result.ok) {
      writeLine(
        JSON.stringify({
          error: result.code,
          messageKey: result.messageKey,
        }),
      );
      return 1;
    }
    writeLine(JSON.stringify(result.data));
    return 0;
  } catch (error) {
    writeLine(
      JSON.stringify({
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    return 1;
  } finally {
    if (ownsDb) {
      await db.close();
    }
  }
}

export function operatorId(options: ReadonlyMap<string, string>, env: NodeJS.ProcessEnv) {
  const value = options.get("actor-id") ?? env.PROOD_OPERATOR_ID;
  return value && isValidEntityId("usr", value) ? value : null;
}

type MaintenanceCommand = "backup.sqlite" | "backup.postgres" | "restore.sqlite" | "restore.postgres" | "restore.finalize";
type Step = "validation" | "backup" | "restore" | "finalize";
type MaintenanceOptions = {
  env: NodeJS.ProcessEnv;
  command: MaintenanceCommand;
  actor: string | null;
  paths: string[];
  database?: string | undefined;
  schema?: string | undefined;
  force?: boolean;
  skipFinalize?: boolean;
  suppliedDriver?: "sqlite" | "postgres" | undefined;
  writeLine: (line: string) => void;
};

function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function databaseFingerprint(connection: string | undefined, schema: string | undefined) {
  if (!connection) return undefined;
  try {
    const { host, pathname } = new URL(connection);
    return digest(JSON.stringify([host, pathname, schema]));
  } catch { return undefined; }
}

// Audit storage must survive an offline replacement of the application DB.
// One exclusive journal per run prevents interleaving concurrent writers.
export async function auditedCommand(options: MaintenanceOptions,
  execute: (step: (next: Step) => void, output: (line: string) => void) => Promise<number>,
): Promise<number> {
  const { env, command, writeLine } = options;
  const actor = options.actor && isValidEntityId("usr", options.actor) ? options.actor : null;
  const runId = randomUUID();
  let fd: number | undefined;
  let step: Step = "validation";
  let output: string | undefined;
  let started = false;
  try {
    const dir = env.PROOD_MAINTENANCE_AUDIT_DIR;
    if (!dir || !isAbsolute(dir)) throw new Error("Audit directory required");
    const root = realpathSync(dir);
    fd = openSync(join(root, runId + ".jsonl"), "wx", 0o600);
    const file = fd;
    const record = (result: "started" | "succeeded" | "failed" | "denied" | "progress", reason?: string) => {
      writeFileSync(file, JSON.stringify({
        version: 1, runId, command, actor, uid: process.getuid?.(), at: new Date().toISOString(),
        step, result, reason, suppliedDriver: options.suppliedDriver, force: options.force, skipFinalize: options.skipFinalize,
        paths: options.paths.map(path => digest(resolve(path))),
        database: databaseFingerprint(options.database, options.schema),
      }) + "\n");
      fsyncSync(file);
    };
    const directory = openSync(root, "r");
    try { fsyncSync(directory); } finally { closeSync(directory); }
    if (!actor) {
      record("denied", "INVALID_OPERATOR");
      writeLine(JSON.stringify({ error: "Specify --actor-id or PROOD_OPERATOR_ID." }));
      return 1;
    }
    for (const path of options.paths) {
      // Resolve the closest existing ancestor even for a new nested output.
      let ancestor = resolve(path);
      while (!existsSync(ancestor) && dirname(ancestor) !== ancestor) ancestor = dirname(ancestor);
      const real = realpathSync(ancestor);
      if (real === root || real.startsWith(root + sep)) {
        record("denied", "AUDIT_PATH_CONFLICT");
        writeLine(JSON.stringify({ error: "Keep maintenance data outside the audit directory." }));
        return 1;
      }
    }
    record("started");
    started = true;
    let code: number;
    try {
      code = await execute(next => { step = next; record("progress"); }, line => { output = line; });
    } catch {
      record("failed", step.toUpperCase() + "_FAILED");
      writeLine(JSON.stringify({ runId, error: "Maintenance interrupted. Verify the target before retrying." }));
      return 1;
    }
    if (code === 0) record("succeeded");
    else record("failed", step.toUpperCase() + "_FAILED");
    if (output !== undefined) writeLine(output);
    return code;
  } catch {
    writeLine(JSON.stringify({ runId, error: started
      ? "Maintenance outcome uncertain. Check audit and target before retrying."
      : "Cannot persist maintenance audit. Check PROOD_MAINTENANCE_AUDIT_DIR." }));
    return 1;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export interface BackupCliDeps {
  env?: NodeJS.ProcessEnv;
  clock?: Clock;
  writeLine?: (line: string) => void;
}

function resolveCliBackupKeyMaterial(
  options: ReadonlyMap<string, string>,
  flags: ReadonlySet<string>,
  env: NodeJS.ProcessEnv,
  requireEncryptionByDefault: boolean,
): BackupKeyMaterial | undefined {
  const explicitKeyFile = options.get("key-file")?.trim();
  const explicitPassphraseEnv = options.get("passphrase-env")?.trim();
  if (explicitKeyFile && explicitPassphraseEnv) {
    throw new Error(
      "Specify only one of --key-file or --passphrase-env, not both",
    );
  }

  // Explicit CLI options always take precedence over deployment env defaults.
  if (explicitKeyFile) {
    if (!existsSync(explicitKeyFile)) {
      throw new Error(`Backup key file does not exist: ${explicitKeyFile}`);
    }
    return parseBackupKeyMaterial(readFileSync(explicitKeyFile));
  }
  if (explicitPassphraseEnv) {
    const passphrase = env[explicitPassphraseEnv];
    if (!passphrase) {
      throw new Error(
        `Environment variable ${explicitPassphraseEnv} is empty or unset`,
      );
    }
    return createPassphraseKeyMaterial(passphrase);
  }

  // Fallback to environment defaults when no explicit CLI key option was passed.
  const envKeyFile = env.PROOD_BACKUP_KEY_FILE?.trim();
  if (envKeyFile) {
    if (!existsSync(envKeyFile)) {
      throw new Error(`Backup key file does not exist: ${envKeyFile}`);
    }
    return parseBackupKeyMaterial(readFileSync(envKeyFile));
  }

  const envPassphrase = env.PROOD_BACKUP_PASSPHRASE;
  if (envPassphrase) {
    return createPassphraseKeyMaterial(envPassphrase);
  }

  if (requireEncryptionByDefault && !flags.has("allow-unencrypted")) {
    throw new Error(
      "Backup encryption is required by default: provide --key-file (or PROOD_BACKUP_KEY_FILE), PROOD_BACKUP_PASSPHRASE (or --passphrase-env), or pass --allow-unencrypted explicitly",
    );
  }
  return undefined;
}

const BACKUP_BOOLEAN_FLAGS = new Set(["allow-unencrypted"]);
const RESTORE_BOOLEAN_FLAGS = new Set(["force", "no-finalize"]);

/**
 * Runs `prood backup sqlite|postgres` to produce an authenticated encrypted
 * online backup (pre-rotating `epoch` inside SQLite backup copies).
 */
export async function runBackupCli(
  argv: readonly string[],
  deps: BackupCliDeps = {},
): Promise<number> {
  const env = deps.env ?? process.env;
  const writeLine = deps.writeLine ?? ((line: string) => console.log(line));
  const commandArgs = argv[0] === "backup" ? argv.slice(1) : argv;

  let parsed: ReturnType<typeof parseCliArgs>;
  try {
    parsed = parseCliArgs(commandArgs, BACKUP_BOOLEAN_FLAGS);
  } catch (error) {
    writeLine(
      JSON.stringify({
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    return 1;
  }

  if (parsed.command !== "sqlite" && parsed.command !== "postgres") {
    writeLine(
      JSON.stringify({
        error: `Usage: backup <sqlite|postgres> --output <path> [--key-file <path> | --passphrase-env <VAR> | --allow-unencrypted] (received: ${parsed.command || "(missing)"})`,
      }),
    );
    return 1;
  }

  const outputPath = parsed.options.get("output")?.trim();
  const sourcePath = parsed.options.get("source")?.trim() || env.PROOD_SQLITE_PATH?.trim() ||
    resolve(process.cwd(), "prood.sqlite");
  return auditedCommand({
    env, command: `backup.${parsed.command}`, actor: operatorId(parsed.options, env), writeLine,
    paths: [...(parsed.command === "sqlite" ? [sourcePath] : []), ...(outputPath ? [outputPath] : [])],
    database: parsed.command === "postgres" ? env.DATABASE_URL : undefined,
    schema: parsed.options.get("schema")?.trim() || env.PROOD_PG_SCHEMA?.trim(),
  }, async (step, writeLine) => {
    if (!outputPath) {
      writeLine(
        JSON.stringify({
          error: `Usage: backup ${parsed.command} --output <path> [--key-file <path> | --passphrase-env <VAR> | --allow-unencrypted]`,
        }),
      );
      return 1;
    }

    try {
      const encryptionKey = resolveCliBackupKeyMaterial(
        parsed.options,
        parsed.flags,
        env,
        true,
      );

      if (parsed.command === "sqlite") {
        step("backup");
        const result = await backupSqliteDatabase({
          sourcePath,
          outputPath,
          ...(encryptionKey ? { encryptionKey } : {}),
          ...(deps.clock ? { clock: deps.clock } : {}),
        });
        writeLine(JSON.stringify({ backedUp: true, ...result }));
        return 0;
      }

      const connectionString = env.DATABASE_URL?.trim();
      if (!connectionString) {
        throw new Error("DATABASE_URL is required for backup postgres");
      }
      const schema =
        parsed.options.get("schema")?.trim() || env.PROOD_PG_SCHEMA?.trim();
      const pgDumpBin = parsed.options.get("pg-dump-bin")?.trim();
      step("backup");
      const result = await backupPostgresDatabase({
        connectionString,
        outputPath,
        ...(schema ? { schema } : {}),
        ...(encryptionKey ? { encryptionKey } : {}),
        ...(pgDumpBin ? { pgDumpBin } : {}),
        env,
      });
      writeLine(JSON.stringify({ backedUp: true, ...result }));
      return 0;
    } catch (error) {
      writeLine(
        JSON.stringify({
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      return 1;
    }
  });
}

export interface RestoreCliDeps {
  db?: KyselyBackedDatabaseClient;
  env?: NodeJS.ProcessEnv;
  clock?: Clock;
  writeLine?: (line: string) => void;
}

/**
 * Runs `prood restore finalize|sqlite|postgres`:
 * - `finalize`: clears realtime history and rotates `epoch` so every existing SSE cursor resyncs.
 * - `sqlite` / `postgres`: decrypts and restores a backup archive and runs `finalize` by default
 *   unless `--no-finalize` is passed.
 */
export async function runRestoreCli(
  argv: readonly string[],
  deps: RestoreCliDeps = {},
): Promise<number> {
  const env = deps.env ?? process.env;
  const writeLine = deps.writeLine ?? ((line: string) => console.log(line));
  const commandArgs = argv[0] === "restore" ? argv.slice(1) : argv;

  let parsed: ReturnType<typeof parseCliArgs>;
  try {
    parsed = parseCliArgs(commandArgs, RESTORE_BOOLEAN_FLAGS);
  } catch (error) {
    writeLine(
      JSON.stringify({
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    return 1;
  }

  if (parsed.command !== "finalize" && parsed.command !== "sqlite" && parsed.command !== "postgres") {
    writeLine(
      JSON.stringify({
        error: `Usage: restore <finalize|sqlite|postgres> (received: ${parsed.command || "(missing)"})`,
      }),
    );
    return 1;
  }

  const inputPath = parsed.options.get("input")?.trim();
  const skipFinalize = parsed.flags.has("no-finalize");
  const targetPath = parsed.options.get("target")?.trim() || env.PROOD_SQLITE_PATH?.trim() ||
    resolve(process.cwd(), "prood.sqlite");
  const suppliedDriver = parsed.command === "finalize" ? deps.db?.driver : undefined;
  const postgres = parsed.command === "finalize"
    ? (deps.db?.driver ?? env.PROOD_DB_DRIVER ?? (env.DATABASE_URL ? "postgres" : "sqlite")) === "postgres"
    : parsed.command === "postgres";
  return auditedCommand({
    env, command: `restore.${parsed.command}`, actor: operatorId(parsed.options, env), writeLine,
    suppliedDriver,
    paths: suppliedDriver ? [] : [...(inputPath ? [inputPath] : []), ...(postgres ? [] : [targetPath])],
    database: postgres && !suppliedDriver ? env.DATABASE_URL : undefined,
    schema: parsed.options.get("schema")?.trim() || env.PROOD_PG_SCHEMA?.trim(),
    force: parsed.flags.has("force"), skipFinalize,
  }, async (step, writeLine) => {
    if (parsed.command === "finalize") {
      if ([...parsed.options.keys()].some(key => key !== "actor-id") || parsed.flags.size > 0) {
        writeLine(
          JSON.stringify({
            error: "Usage: restore finalize [--actor-id <usr_id>]",
          }),
        );
        return 1;
      }

      step("finalize");
      let db: KyselyBackedDatabaseClient | undefined;
      try {
        db = deps.db ?? selectDatabaseClient(env);
        await db.migrate();
        const clock = deps.clock ?? { now: () => new Date() };
        const realtimeUseCases = createRealtimeUseCases({
          uow: db.uow,
          clock,
          idGenerator: createSystemIdGenerator(),
        });
        const result = await realtimeUseCases.finalizeRestore();
        await reconcileRestore(db, env);
        writeLine(JSON.stringify({ restored: true, ...result }));
        return 0;
      } catch (error) {
        writeLine(
          JSON.stringify({
            error: error instanceof Error ? error.message : String(error),
          }),
        );
        return 1;
      } finally {
        if (!deps.db) await db?.close();
      }
    }

    if (!inputPath) {
      writeLine(
        JSON.stringify({
          error: `Usage: restore ${parsed.command} --input <path> [--key-file <path> | --passphrase-env <VAR>] [--no-finalize]`,
        }),
      );
      return 1;
    }

    try {
      const decryptionKey = resolveCliBackupKeyMaterial(
        parsed.options,
        parsed.flags,
        env,
        false,
      );

      if (parsed.command === "sqlite") {
        step("restore");
        const restoreResult = await restoreSqliteDatabase({
          inputPath,
          targetPath,
          ...(decryptionKey ? { decryptionKey } : {}),
          overwrite: parsed.flags.has("force"),
        });

        if (skipFinalize) {
          writeLine(
            JSON.stringify({
              restored: true,
              ...restoreResult,
              finalized: false,
            }),
          );
          return 0;
        }

        step("finalize");
        const restoredDb = createSqliteDatabase({ filePath: restoreResult.targetPath });
        try {
          await restoredDb.migrate();
          const clock = deps.clock ?? { now: () => new Date() };
          const realtimeUseCases = createRealtimeUseCases({
            uow: restoredDb.uow,
            clock,
            idGenerator: createSystemIdGenerator(),
          });
          const finalize = await realtimeUseCases.finalizeRestore();
          await reconcileRestore(restoredDb, env);
          writeLine(
            JSON.stringify({
              restored: true,
              ...restoreResult,
              finalized: true,
              finalize,
            }),
          );
          return 0;
        } finally {
          await restoredDb.close();
        }
      }

      const connectionString = env.DATABASE_URL?.trim();
      if (!connectionString) {
        throw new Error("DATABASE_URL is required for restore postgres");
      }
      const schema =
        parsed.options.get("schema")?.trim() || env.PROOD_PG_SCHEMA?.trim();
      const pgRestoreBin = parsed.options.get("pg-restore-bin")?.trim();
      step("restore");
      const restoreResult = await restorePostgresDatabase({
        connectionString,
        inputPath,
        ...(schema ? { schema } : {}),
        ...(decryptionKey ? { decryptionKey } : {}),
        ...(pgRestoreBin ? { pgRestoreBin } : {}),
        env,
      });

      if (skipFinalize) {
        writeLine(
          JSON.stringify({
            restored: true,
            ...restoreResult,
            finalized: false,
          }),
        );
        return 0;
      }

      step("finalize");
      const restoredDb = createPostgresDatabase({
        connectionString,
        ...(schema ? { schema } : {}),
      });
      try {
        await restoredDb.migrate();
        const clock = deps.clock ?? { now: () => new Date() };
        const realtimeUseCases = createRealtimeUseCases({
          uow: restoredDb.uow,
          clock,
          idGenerator: createSystemIdGenerator(),
        });
        const finalize = await realtimeUseCases.finalizeRestore();
        await reconcileRestore(restoredDb, env);
        writeLine(
          JSON.stringify({
            restored: true,
            ...restoreResult,
            finalized: true,
            finalize,
          }),
        );
        return 0;
      } finally {
        await restoredDb.close();
      }
    } catch (error) {
      writeLine(
        JSON.stringify({
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      return 1;
    }
  });
}

export function resolvePostgresTxidGuardMode(
  env: NodeJS.ProcessEnv = process.env,
): PostgresTxidGuardMode {
  const raw = env.PROOD_PG_TXID_GUARD_MODE?.trim();
  if (!raw) {
    return "refuse";
  }
  if (raw === "refuse" || raw === "auto-finalize") {
    return raw;
  }
  throw new Error(
    `Invalid PROOD_PG_TXID_GUARD_MODE: ${raw} (expected refuse or auto-finalize)`,
  );
}

/**
 * SQLite installs embed the unified worker by default; PostgreSQL deployments
 * run `pnpm worker` as one or more separate processes. PROOD_EMBEDDED_WORKER
 * explicitly overrides either default.
 */
export function resolveEmbeddedWorkerEnabled(
  driver: "sqlite" | "postgres",
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = env.PROOD_EMBEDDED_WORKER?.trim().toLowerCase();
  if (raw === undefined || raw === "") {
    return driver === "sqlite";
  }
  if (raw === "true" || raw === "1") {
    return true;
  }
  if (raw === "false" || raw === "0") {
    return false;
  }
  throw new Error(
    `Invalid PROOD_EMBEDDED_WORKER: ${env.PROOD_EMBEDDED_WORKER} (expected true or false)`,
  );
}

export function createNodeAppListener(app: Hono) {
  return getRequestListener(app.fetch);
}

export function selectDatabaseClient(
  env: NodeJS.ProcessEnv = process.env,
): KyselyBackedDatabaseClient {
  const driver = env.PROOD_DB_DRIVER ?? (env.DATABASE_URL ? "postgres" : "sqlite");
  if (driver === "postgres") {
    const url = env.DATABASE_URL;
    if (!url) {
      throw new Error("DATABASE_URL is required when PROOD_DB_DRIVER=postgres");
    }
    const schema = env.PROOD_PG_SCHEMA?.trim();
    return createPostgresDatabase({
      connectionString: url,
      ...(schema ? { schema } : {}),
    });
  }
  if (driver === "sqlite") {
    const dbPath = env.PROOD_SQLITE_PATH ?? resolve(process.cwd(), "prood.sqlite");
    return createSqliteDatabase({ filePath: dbPath });
  }
  throw new Error(`Unsupported PROOD_DB_DRIVER: ${driver}`);
}

const MAX_CACHED_WEB_ASSETS = 512;
const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";
const HTML_CONTENT_TYPE = "text/html; charset=utf-8";
const JS_CONTENT_TYPE = "application/javascript; charset=utf-8";
const CSS_CONTENT_TYPE = "text/css; charset=utf-8";
const HASHED_ASSET_FILENAME_PATTERN =
  /^[a-zA-Z0-9_-]+-[a-zA-Z0-9]+\.(?:js|css)$/;
const SAFE_ASSET_FILENAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]*\.(?:js|css)$/;
const SAFE_CHUNK_FILENAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]*\.js$/;

interface CachedAsset {
  raw: Buffer;
  gzip: Buffer;
  brotli: Buffer;
  contentType: string;
  etag: string;
  cacheControl: string;
  isHtml: boolean;
}

interface AssetMeta {
  contentType: string;
  cacheControl: string;
  isHtml: boolean;
}

function contentTypeForAssetFile(fileName: string): string | null {
  if (fileName.endsWith(".js")) {
    return JS_CONTENT_TYPE;
  }
  if (fileName.endsWith(".css")) {
    return CSS_CONTENT_TYPE;
  }
  if (fileName === "favicon.ico") {
    return "image/vnd.microsoft.icon";
  }
  if (fileName.endsWith(".html")) {
    return HTML_CONTENT_TYPE;
  }
  return null;
}

function cacheControlForAssetFile(fileName: string): string {
  if (fileName === "favicon.ico") return "public, max-age=86400";
  return HASHED_ASSET_FILENAME_PATTERN.test(fileName)
    ? IMMUTABLE_CACHE_CONTROL
    : "no-store";
}

function assetMetaForFile(fileName: string): AssetMeta {
  return {
    contentType: contentTypeForAssetFile(fileName) ?? "application/octet-stream",
    cacheControl: cacheControlForAssetFile(fileName),
    isHtml: false,
  };
}

function htmlAssetMeta(): AssetMeta {
  return {
    contentType: HTML_CONTENT_TYPE,
    cacheControl: "no-store",
    isHtml: true,
  };
}

function createCachedAsset(raw: Buffer, meta: AssetMeta): CachedAsset {
  const digest = createHash("sha256").update(raw).digest("hex").slice(0, 16);
  return {
    raw,
    gzip: gzipSync(raw),
    brotli: brotliCompressSync(raw, {
      params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 5 },
    }),
    contentType: meta.contentType,
    etag: `W/"${digest}"`,
    cacheControl: meta.cacheControl,
    isHtml: meta.isHtml,
  };
}

function toResponseBody(buffer: Buffer): Uint8Array<ArrayBuffer> {
  return new Uint8Array(
    buffer.buffer,
    buffer.byteOffset,
    buffer.byteLength,
  ) as Uint8Array<ArrayBuffer>;
}

function etagMatches(ifNoneMatch: string | undefined, etag: string): boolean {
  if (!ifNoneMatch) {
    return false;
  }
  if (ifNoneMatch.trim() === "*") {
    return true;
  }
  const opaque = etag.replace(/^W\//, "");
  return ifNoneMatch.split(",").some((candidate) => {
    return candidate.trim().replace(/^W\//, "") === opaque;
  });
}

export function mountWebShellAssets(rootApp: Hono, customWebDistDir?: string): void {
  const currentDir = dirname(fileURLToPath(import.meta.url));
  const webDistDir = customWebDistDir ?? resolve(currentDir, "../../web/dist");
  const cache = new Map<string, CachedAsset>();

  const setCachedAsset = (key: string, asset: CachedAsset): CachedAsset => {
    if (cache.has(key)) {
      cache.delete(key);
    } else if (cache.size >= MAX_CACHED_WEB_ASSETS) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey !== undefined) {
        cache.delete(oldestKey);
      }
    }
    cache.set(key, asset);
    return asset;
  };

  const resolveAssetPath = (key: string): string | null => {
    if (key.includes("..") || key.includes("\\")) {
      return null;
    }
    const fullPath = resolve(webDistDir, key);
    const relativePath = relative(webDistDir, fullPath);
    if (relativePath.startsWith("..") || isAbsolute(relativePath)) {
      return null;
    }
    return fullPath;
  };

  const loadAssetFromDisk = (key: string, meta: AssetMeta): CachedAsset | null => {
    const fullPath = resolveAssetPath(key);
    if (!fullPath) {
      return null;
    }
    try {
      if (!statSync(fullPath).isFile()) {
        return null;
      }
      return setCachedAsset(key, createCachedAsset(readFileSync(fullPath), meta));
    } catch {
      return null;
    }
  };

  const getAsset = (key: string, meta: AssetMeta): CachedAsset | null => {
    const cached = cache.get(key);
    if (cached) {
      // Refresh insertion order so the 512-entry cap evicts cold entries first.
      cache.delete(key);
      cache.set(key, cached);
      return cached;
    }
    return loadAssetFromDisk(key, meta);
  };

  const preloadAsset = (key: string, meta: AssetMeta): void => {
    if (cache.has(key)) {
      return;
    }
    const fullPath = resolveAssetPath(key);
    if (!fullPath || !existsSync(fullPath)) {
      return;
    }
    try {
      if (!statSync(fullPath).isFile()) {
        return;
      }
      setCachedAsset(key, createCachedAsset(readFileSync(fullPath), meta));
    } catch {
      // Optional assets that vanish during startup are retried on demand.
    }
  };

  const sendAsset = (c: Context, asset: CachedAsset): Response => {
    const headers: Record<string, string> = {
      "Content-Type": asset.contentType,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": asset.cacheControl,
      ETag: asset.etag,
      Vary: "Accept-Encoding",
    };
    if (asset.isHtml) {
      headers["X-Frame-Options"] = "DENY";
      headers["Content-Security-Policy"] =
        "default-src 'self'; frame-ancestors 'none'";
      headers["Referrer-Policy"] = "no-referrer";
      headers["Cache-Control"] = "no-store";
    }
    if (etagMatches(c.req.header("if-none-match"), asset.etag)) {
      return c.body(null, 304, headers);
    }
    const encoding = selectContentEncoding(c.req.header("accept-encoding"));
    if (encoding === "br") {
      headers["Content-Encoding"] = "br";
      return c.body(toResponseBody(asset.brotli), 200, headers);
    }
    if (encoding === "gzip") {
      headers["Content-Encoding"] = "gzip";
      return c.body(toResponseBody(asset.gzip), 200, headers);
    }
    return c.body(toResponseBody(asset.raw), 200, headers);
  };

  for (const fileName of [
    "index.html",
    "studio.html",
    "automation.html",
  ]) {
    preloadAsset(fileName, htmlAssetMeta());
  }
  for (const fileName of [
    "favicon.ico",
    "shell.js",
    "shell.css",
    "automation.js",
    "studio.js",
  ]) {
    preloadAsset(fileName, assetMetaForFile(fileName));
  }

  const hydratedAssetDirectories: Array<{
    directory: string;
    extensions: readonly string[];
  }> = [
    { directory: "assets", extensions: [".js", ".css"] },
    { directory: "chunks", extensions: [".js"] },
  ];
  for (const { directory, extensions } of hydratedAssetDirectories) {
    let entries;
    try {
      entries = readdirSync(resolve(webDistDir, directory), {
        withFileTypes: true,
      });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (
        !entry.isFile() ||
        !extensions.includes(extname(entry.name)) ||
        !resolveAssetPath(`${directory}/${entry.name}`)
      ) {
        continue;
      }
      preloadAsset(
        `${directory}/${entry.name}`,
        assetMetaForFile(entry.name),
      );
    }
  }

  const htmlRoutes: Array<{ route: string; file: string }> = [
    { route: "/", file: "index.html" },
    { route: "/oauth/consent", file: "index.html" },
    { route: "/oauth/consent/", file: "index.html" },
    { route: "/automation/studio", file: "index.html" },
    { route: "/automation/review", file: "automation.html" },
  ];
  for (const { route, file } of htmlRoutes) {
    rootApp.get(route, (c) => {
      const asset = getAsset(file, htmlAssetMeta());
      if (!asset) {
        return c.text("Web assets not built. Run pnpm build:web.", 404);
      }
      return sendAsset(c, asset);
    });
  }

  // Redirect legacy standalone automation editor routes to the integrated
  // Automation Studio view so Stage 4 compound/HTTP rule fields are never stripped.
  rootApp.get("/automation", (c) => {
    c.header("Cache-Control", "no-store");
    return c.redirect("/?view=automation", 302);
  });
  rootApp.get("/projects/:projectId/automation", (c) => {
    c.header("Cache-Control", "no-store");
    const projectId = c.req.param("projectId") ?? "";
    const target = isValidEntityId("prj", projectId)
      ? `/?project=${encodeURIComponent(projectId)}&view=automation`
      : "/?view=automation";
    return c.redirect(target, 302);
  });

  const compatibilityRoutes: Array<{ route: string; file: string }> = [
    { route: "/favicon.ico", file: "favicon.ico" },
    { route: "/shell.js", file: "shell.js" },
    { route: "/shell.css", file: "shell.css" },
    { route: "/automation/studio.js", file: "studio.js" },
    { route: "/automation/review.js", file: "automation.js" },
  ];
  for (const { route, file } of compatibilityRoutes) {
    rootApp.get(route, (c) => {
      const asset = getAsset(file, assetMetaForFile(file));
      if (!asset) {
        return c.text("Not found", 404);
      }
      return sendAsset(c, asset);
    });
  }

  rootApp.get("/assets/:file", (c) => {
    const file = c.req.param("file") ?? "";
    if (!SAFE_ASSET_FILENAME_PATTERN.test(file) || file.includes("..")) {
      return c.text("Not found", 404);
    }
    const asset = getAsset(`assets/${file}`, assetMetaForFile(file));
    if (!asset) {
      return c.text("Not found", 404);
    }
    return sendAsset(c, asset);
  });

  rootApp.get("/chunks/:file", (c) => {
    const file = c.req.param("file") ?? "";
    if (!SAFE_CHUNK_FILENAME_PATTERN.test(file) || file.includes("..")) {
      return c.text("Not found", 404);
    }
    const asset = getAsset(`chunks/${file}`, assetMetaForFile(file));
    if (!asset) {
      return c.text("Not found", 404);
    }
    return sendAsset(c, asset);
  });
}

export interface ShutdownServerOptions {
  server: {
    close(callback: () => void): unknown;
    closeIdleConnections?: () => void;
    closeAllConnections?: () => void;
  };
  closeMcp?: () => Promise<void>;
  closeRealtime?: () => void;
  closeRealtimeListener?: () => Promise<void>;
  closeWorker?: () => Promise<void>;
  closeTelemetry?: () => Promise<void>;
  closeDb: () => Promise<void>;
  timeoutMs?: number;
}

/**
 * Initiates HTTP closure, terminates active MCP and realtime SSE streams so
 * server.close() can drain cleanly, enforces a bounded fallback timeout, and
 * closes the DB.
 */
export async function shutdownServerResources(
  options: ShutdownServerOptions,
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 5000;
  const serverClosed = new Promise<void>((resolveClose) => {
    options.server.close(() => resolveClose());
  });

  options.closeRealtime?.();
  if (options.closeRealtimeListener) {
    await Promise.allSettled([options.closeRealtimeListener()]);
  }
  if (options.closeMcp) {
    await Promise.allSettled([options.closeMcp()]);
  }
  if (options.closeWorker) {
    // Finish the in-flight worker tick before the HTTP drain and, critically,
    // before closeDb(). A worker tick must never race a closing DB handle.
    await Promise.allSettled([options.closeWorker()]);
  }
  options.server.closeIdleConnections?.();

  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  try {
    await Promise.race([
      serverClosed,
      new Promise<void>((resolveTimeout) => {
        timer = setTimeout(() => {
          timedOut = true;
          options.server.closeAllConnections?.();
          resolveTimeout();
        }, timeoutMs);
        if (typeof timer === "object" && "unref" in timer) {
          timer.unref();
        }
      }),
    ]);
    if (timedOut) {
      await Promise.race([
        serverClosed,
        new Promise<void>((r) => setTimeout(r, 50)),
      ]);
    }
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }

  await Promise.allSettled([options.closeDb()]);
  if (options.closeTelemetry) {
    await Promise.allSettled([options.closeTelemetry()]);
  }
}

export async function startNodeServer(): Promise<void> {
  const config = resolveServerConfig();
  const authProfile = resolveAuthProfileFromEnv(process.env);
  const enterpriseOidcConfig: EnterpriseOidcConfig | null =
    authProfile === "enterprise"
      ? resolveEnterpriseOidcConfigFromEnv(process.env, config)
      : null;
  const db = selectDatabaseClient();

  let postgresRealtimeListener:
    | Awaited<ReturnType<typeof createPostgresRealtimeListener>>
    | undefined;
  let mcpHandler: ReturnType<typeof createProodMcpServer> | undefined;
  let embeddedEmailConfig:
    | ReturnType<typeof createSmtpEmailTransportFromEnv>
    | undefined;

  let realtimeShutdown!: AbortController;
  let embeddedWorker: ReturnType<typeof createProodWorker> | undefined;
  let telemetry: TelemetryPort | undefined;
  let server!: ReturnType<typeof serve>;

  // Any failure between opening DB/realtime resources and `serve()` must release
  // them; otherwise a bad migration, guard, or optional integration variable
  // leaks a DB pool, LISTEN connection, and MCP transport until the process exits.
  const closePreServeResources = async (): Promise<void> => {
    if (embeddedEmailConfig?.transport.close) {
      await embeddedEmailConfig.transport.close().catch(() => undefined);
    }
    if (mcpHandler?.close) {
      await mcpHandler.close().catch(() => undefined);
    }
    if (telemetry?.shutdown) {
      await telemetry.shutdown().catch(() => undefined);
    }
    if (postgresRealtimeListener) {
      await postgresRealtimeListener.close().catch(() => undefined);
    }
    await db.close().catch(() => undefined);
  };

  try {
    await db.migrate();
    await assertRecoveryReady(db);
    const cutover = process.env.PROOD_REPLAY_LEGACY_CUTOVER;
    const integration = process.env.PROOD_INTEGRATION_LEGACY_CUTOVER;
    const worker = process.env.PROOD_WORKER_LEGACY_CUTOVER;
    if (cutover || integration || worker) await db.kysely.transaction().execute(async tx => {
      if (cutover) await scheduleReplayCutover(tx, db.driver, cutover);
      if (integration) await scheduleDedicatedCutover(tx, db.driver, "integration", integration);
      if (worker) await scheduleDedicatedCutover(tx, db.driver, "worker", worker);
    });
    await applyStartupInstanceSettings(db);

    const origin = new URL(config.baseURL).origin;
    const clock = { now: () => new Date() };
    const idGenerator = createSystemIdGenerator();

    if (db.driver === "postgres") {
      const guardMode = resolvePostgresTxidGuardMode(process.env);
      const guard = await createRealtimeUseCases({
        uow: db.uow,
        clock,
        idGenerator,
      }).checkPostgresTxidGuard({ mode: guardMode });
      if (!guard.ok) {
        throw new Error(
          `PostgreSQL realtime txid guard refused startup: MAX(txid)=${guard.maxTxid} >= pg_snapshot_xmax=${guard.xmax}; run "prood restore finalize" or set PROOD_PG_TXID_GUARD_MODE=auto-finalize`,
        );
      }
    }

    let enterpriseAuthFailureHook:
      | ((info: { path: string; reasonCode: string; detail?: string }) => Promise<void>)
      | undefined;
    let enterpriseBreakGlassHook:
      | ((info: {
          outcome: "allowed" | "denied";
          path: string;
          reasonCode: string;
          userId?: UserId | null;
          detail?: string;
        }) => Promise<void>)
      | undefined;

    const auth =
      authProfile === "enterprise" && enterpriseOidcConfig
        ? createEnterpriseOidcAdapter({
            config: enterpriseOidcConfig,
            secret: config.secret,
            baseURL: config.baseURL,
            uow: db.uow,
            idGenerator,
            clock,
            onAuthFailure: (info) =>
              enterpriseAuthFailureHook
                ? enterpriseAuthFailureHook(info)
                : Promise.resolve(),
            onBreakGlassEvent: (info) =>
              enterpriseBreakGlassHook
                ? enterpriseBreakGlassHook(info)
                : Promise.resolve(),
            ...(enterpriseOidcConfig.breakGlass.enabled
              ? {
                  breakGlassCredentialVerifier:
                    createBetterAuthBreakGlassVerifier(db),
                }
              : {}),
          })
        : createBetterAuthAdapter({
            db,
            secret: config.secret,
            baseURL: config.baseURL,
            trustedOrigins: [origin],
            mcpResource: config.mcpResource,
            clock,
            dcrPolicy: {
              ...(parseOptionalPositiveInt(
                process.env.PROOD_DCR_MAX_UNAUTH_CLIENTS,
              ) !== undefined
                ? {
                    maxUnauthenticatedClients: parseOptionalPositiveInt(
                      process.env.PROOD_DCR_MAX_UNAUTH_CLIENTS,
                    )!,
                  }
                : {}),
              ...(parseOptionalPositiveInt(
                process.env.PROOD_DCR_UNUSED_TTL_MS,
              ) !== undefined
                ? {
                    unusedClientTtlMs: parseOptionalPositiveInt(
                      process.env.PROOD_DCR_UNUSED_TTL_MS,
                    )!,
                  }
                : {}),
            },
          });

    const realtimeHub = createRealtimeHub();
    realtimeShutdown = new AbortController();
    if (db.driver === "postgres") {
      const url = process.env.DATABASE_URL;
      if (!url) {
        throw new Error("DATABASE_URL is required for PostgreSQL LISTEN/NOTIFY");
      }
      const schema = process.env.PROOD_PG_SCHEMA?.trim();
      postgresRealtimeListener = await createPostgresRealtimeListener({
        connectionString: url,
        ...(schema ? { schema } : {}),
        onNotify: (notifiedWorkspaceId) => {
          if (isValidEntityId("wks", notifiedWorkspaceId)) {
            realtimeHub.notify(notifiedWorkspaceId as WorkspaceId);
          }
        },
        onError: (error) => {
          console.error("[prood:postgres] realtime LISTEN error:", error);
        },
      });
    }
    // When PostgreSQL LISTEN/NOTIFY is actively connected, commit-time pg_notify
    // already wakes this process as well as peers; avoid double-waking every SSE
    // stream on the same commit while keeping immediate local fallback if LISTEN
    // is temporarily reconnecting.
    const writeRealtimeHub = postgresRealtimeListener
      ? {
          subscribe: realtimeHub.subscribe,
          notify: (workspaceId: WorkspaceId) => {
            if (!postgresRealtimeListener?.isConnected()) {
              realtimeHub.notify(workspaceId);
            }
          },
        }
      : realtimeHub;
    const authzEvaluator = createProodAccessKitEvaluatorFromEnv(process.env);
    const workUseCases = createWorkUseCases({
      uow: db.uow,
      idGenerator,
      clock,
      realtimeHub: writeRealtimeHub,
      auth,
      authzEvaluator,
    });
    enterpriseAuthFailureHook = (info) =>
      workUseCases.recordEntryAuthFailure({
        channel: "web",
        path: info.path,
        reasonCode: info.reasonCode,
        detail: info.detail,
      });
    enterpriseBreakGlassHook = (info) =>
      workUseCases.recordBreakGlassEvent(info);

    const operatorConsoleUrl = resolveDraflowOperatorConsoleUrlFromEnv(
      process.env,
    );
    const draflowPublication = createDraflowOperatorClientFromEnv(process.env);

    // One Retraced client serves both the outbox dispatcher and the audit read
    // port, so env validation and connection settings cannot drift between the
    // write and read paths.
    const retracedClient: RetracedClient | undefined =
      createRetracedClientFromEnv(process.env);
    const auditBackpressurePolicy = resolveAuditBackpressurePolicyFromEnv(
      process.env,
      { retracedConfigured: Boolean(retracedClient) },
    );
    const auditBackpressure = createAuditBackpressureGuard({
      uow: db.uow,
      clock,
      policy: auditBackpressurePolicy,
    });

    const attachmentStorage = createAttachmentStorageFromEnv(process.env);
    const attachmentLimits = resolveAttachmentLimitsFromEnv(process.env);
    const retentionPolicy = resolveRetentionPolicyFromEnv(process.env, {
      ...(attachmentLimits.deletedRetentionMs !== undefined
        ? { attachmentDeletedRetentionMs: attachmentLimits.deletedRetentionMs }
        : {}),
    });
    for (const warning of getRetentionPolicyWarnings(retentionPolicy)) {
      console.warn(`[prood-server] ${warning}`);
    }

    const parsedNoteMaxBytes = parseOptionalPositiveInt(
      process.env.PROOD_NOTE_MAX_BYTES,
    );

    const knowledgeUseCases = createKnowledgeUseCases({
      uow: db.uow,
      idGenerator,
      clock,
      realtimeHub: writeRealtimeHub,
      authzEvaluator,
      auditBackpressure,
      ...(parsedNoteMaxBytes !== undefined
        ? { maxNoteBytes: parsedNoteMaxBytes }
        : {}),
    });
    const attachmentUseCases = createAttachmentUseCases({
      uow: db.uow,
      idGenerator,
      clock,
      storage: attachmentStorage,
      authzEvaluator,
      auditBackpressure,
      ...(attachmentLimits.maxBytes !== undefined
        ? { maxBytes: attachmentLimits.maxBytes }
        : {}),
    });
    const workflowApprovals = createWorkflowApprovalUseCases({
      uow: db.uow,
      idGenerator,
      clock,
      realtimeHub: writeRealtimeHub,
      authzEvaluator,
      auditBackpressure,
    });

    telemetry = createOtelTelemetryFromEnv(process.env, {
      defaultServiceName: "prood-server",
    });

    mcpHandler = createProodMcpServer({
      resource: config.mcpResource,
      tokenVerifier: auth,
      uow: db.uow,
      idGenerator,
      clock,
      realtimeHub: writeRealtimeHub,
      authzEvaluator,
      auditBackpressure,
      knowledgeUseCases,
      attachmentUseCases,
      workflowApprovals,
      telemetry,
      trustedOrigins: [origin],
      onAuthFailure: (info) =>
        workUseCases.recordEntryAuthFailure({
          channel: "mcp",
          path: info.path,
          reasonCode: info.reasonCode,
          detail: info.detail,
        }),
    });

    const llmGateway = createOpenAiCompatibleLlmClient(
      resolveAiEgressPolicyFromEnv(process.env),
    );
    const aiSecretCipher = createAiSecretCipherFromEnv(
      process.env,
      config.secret,
    );

    const lunaAnnouncementProjectId = process.env.PROOD_WORKER_LUNA_PROJECT_ID?.trim();
    if (lunaAnnouncementProjectId !== undefined && !isValidEntityId("prj", lunaAnnouncementProjectId))
      throw new Error("Invalid PROOD_WORKER_LUNA_PROJECT_ID");
    const apiApp = createApp({
      lunaAnnouncementProjectId,
      workerService: createWorkerService(db, {
        ...workerSettings(process.env), evaluator: authzEvaluator,
        checkCapacity: () => auditBackpressure.enforceOrThrow("worker.operation"),
      }),
      sourceUrlPolicy: {
        nodeEnv: process.env.NODE_ENV,
        allowHttpLocalhost: process.env.PROOD_BUSINESS_APP_HTTP_LOCALHOST === "true",
      },
      integrationBaseUrl: config.baseURL,
      businessAppHttps: new URL(config.baseURL).protocol === "https:",
      timelineHistory: {
        newer: process.env.PROOD_TIMELINE_NEWER === "1",
        summary: process.env.PROOD_TIMELINE_SUMMARY === "1",
        navigation: process.env.PROOD_TIMELINE_NAVIGATION === "1",
        bookmark: process.env.PROOD_TIMELINE_BOOKMARK === "1",
      },
      operatorConsole: operatorConsoleUrl,
      ...(draflowPublication ? { draflowPublication } : {}),
      clock,
      dbHealth: db,
      authProfile,
      enterpriseBreakGlassEnabled: Boolean(
        enterpriseOidcConfig?.breakGlass.enabled,
      ),
      auth,
      uow: db.uow,
      idGenerator,
      mcpAuth: auth,
      mcpHandler,
      authzEvaluator,
      auditBackpressure,
      telemetry,
      trustedOrigins: [origin],
      realtimeHub: writeRealtimeHub,
      workflowApprovals,
      llmGateway,
      ...(aiSecretCipher ? { aiSecretCipher } : {}),
      realtime: {
        shutdownSignal: realtimeShutdown.signal,
      },
      ...(retracedClient
        ? { auditLog: createRetracedAuditLogPort(retracedClient) }
        : {}),
      attachmentStorage,
      ...(attachmentLimits.maxBytes !== undefined
        ? { attachmentMaxBytes: attachmentLimits.maxBytes }
        : {}),
      ...(parsedNoteMaxBytes !== undefined
        ? { noteMaxBytes: parsedNoteMaxBytes }
        : {}),
    });

    const rootApp = new Hono();
    // The content-hashed entry also fingerprints its lazy imports. Read once at startup.
    const manifest = resolve(dirname(fileURLToPath(import.meta.url)), "../../web/dist/asset-manifest.json");
    if (existsSync(manifest)) {
      const { shellJs } = JSON.parse(readFileSync(manifest, "utf8"));
      if (typeof shellJs === "string" && /^\/assets\/shell-[\w-]+\.js$/.test(shellJs)) {
        rootApp.use("/api/*", async (c, next) => {
          c.header("X-App-Version", shellJs);
          await next();
        });
      }
    }
    rootApp.route("/", apiApp);
    mountWebShellAssets(rootApp);

    const embeddedWorkerEnabled = resolveEmbeddedWorkerEnabled(
      db.driver,
      process.env,
    );
    const draflowBaseUrl = process.env.PROOD_DRAFLOW_URL?.trim();
    let embeddedAutomationDispatcher:
      | ReturnType<typeof createDraflowHttpDispatcher>
      | undefined;
    if (embeddedWorkerEnabled && draflowBaseUrl) {
      const serviceToken = process.env.PROOD_DRAFLOW_SERVICE_TOKEN?.trim();
      if (!serviceToken) {
        throw new Error(
          "PROOD_DRAFLOW_SERVICE_TOKEN is required when PROOD_DRAFLOW_URL is set",
        );
      }
      const deliveryPath = process.env.PROOD_DRAFLOW_DELIVERY_PATH?.trim();
      const timeoutMs = parseOptionalPositiveInt(
        process.env.PROOD_DRAFLOW_TIMEOUT_MS,
      );
      embeddedAutomationDispatcher = createDraflowHttpDispatcher({
        baseUrl: draflowBaseUrl,
        serviceToken,
        ...(deliveryPath ? { path: deliveryPath } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      });
    }

    const embeddedOutboxDispatcher =
      embeddedWorkerEnabled && retracedClient
        ? retracedClient.createOutboxDispatcher()
        : undefined;

    let embeddedWorkerRetryOptions: ReturnType<
      typeof resolveWorkerOutboxRetryOptions
    > = {};
    if (embeddedWorkerEnabled) {
      embeddedWorkerRetryOptions = resolveWorkerOutboxRetryOptions(process.env);
      embeddedEmailConfig = createSmtpEmailTransportFromEnv(process.env);
    }

    embeddedWorker = embeddedWorkerEnabled
      ? createProodWorker({
          recoverWorkerJobs: () => createWorkerService(db).recoverJobs(),
          recoveryExport: () => exportRecovery(db),
          uow: db.uow,
          clock,
          idGenerator,
          realtimeHub: writeRealtimeHub,
          authzEvaluator,
          telemetry,
          auditBackpressure,
          auditBackpressurePolicy,
          retentionPolicy,
          ...embeddedWorkerRetryOptions,
          ...(embeddedOutboxDispatcher
            ? { outboxDispatcher: embeddedOutboxDispatcher }
            : {}),
          ...(embeddedAutomationDispatcher
            ? { automationDispatcher: embeddedAutomationDispatcher }
            : {}),
          ...(embeddedEmailConfig
            ? {
                emailTransport: embeddedEmailConfig.transport,
                emailAppBaseUrl:
                  embeddedEmailConfig.appBaseUrl ?? config.baseURL,
              }
            : {}),
          attachmentStorage,
          attachmentGc: {
            ...(attachmentLimits.uploadGraceMs !== undefined
              ? { uploadGraceMs: attachmentLimits.uploadGraceMs }
              : {}),
            ...(attachmentLimits.deletedRetentionMs !== undefined
              ? { deletedRetentionMs: attachmentLimits.deletedRetentionMs }
              : {}),
          },
        })
      : undefined;

    server = serve(
      { fetch: rootApp.fetch, port: config.port, hostname: config.hostname },
      () => {
        console.log(
          `Prood server listening on ${config.baseURL} (${db.driver})`,
        );
      },
    );
  } catch (error) {
    await closePreServeResources();
    throw error;
  }

  let embeddedMetricsServer: WorkerMetricsServerHandle | undefined;
  if (embeddedWorker) {
    try {
      await embeddedWorker.start();
      const metricsConfig = resolveWorkerMetricsServerConfig(process.env);
      if (metricsConfig) {
        embeddedMetricsServer = await startWorkerMetricsServer({
          worker: embeddedWorker,
          host: metricsConfig.host,
          port: metricsConfig.port,
        });
      }
      console.log(
        `[prood-worker] embedded ${embeddedWorker.workerId} started (${db.driver})${
          embeddedMetricsServer ? ` metrics=${embeddedMetricsServer.url}` : ""
        }`,
      );
    } catch (error) {
      await shutdownServerResources({
        server,
        closeMcp: mcpHandler.close,
        closeRealtime: () => realtimeShutdown.abort(),
        closeRealtimeListener: postgresRealtimeListener
          ? () => postgresRealtimeListener!.close()
          : undefined,
        closeWorker: async () => {
          if (embeddedMetricsServer) {
            await embeddedMetricsServer.close().catch(() => undefined);
          }
          await embeddedWorker.stop();
          if (embeddedEmailConfig?.transport.close) {
            await embeddedEmailConfig.transport
              .close()
              .catch(() => undefined);
          }
        },
        closeDb: () => db.close(),
        closeTelemetry: () => telemetry?.shutdown?.() ?? Promise.resolve(),
      });
      throw error;
    }
  }

  let shutdownPromise: Promise<void> | null = null;
  const shutdown = (): Promise<void> => {
    if (shutdownPromise) {
      return shutdownPromise;
    }
    shutdownPromise = shutdownServerResources({
      server,
      closeMcp: mcpHandler.close,
      closeRealtime: () => realtimeShutdown.abort(),
      closeRealtimeListener: postgresRealtimeListener
        ? () => postgresRealtimeListener!.close()
        : undefined,
      ...(embeddedWorker
        ? {
            closeWorker: async () => {
              if (embeddedMetricsServer) {
                await embeddedMetricsServer.close().catch(() => undefined);
              }
              await embeddedWorker.stop();
              if (embeddedEmailConfig?.transport.close) {
                await embeddedEmailConfig.transport
                  .close()
                  .catch(() => undefined);
              }
            },
          }
        : {}),
      closeDb: () => db.close(),
      closeTelemetry: () => telemetry?.shutdown?.() ?? Promise.resolve(),
    });
    return shutdownPromise;
  };

  const stopAndExit = (signal: string) => {
    void shutdown()
      .then(() => {
        console.log(`Prood server stopped after ${signal}`);
        process.exit(0);
      })
      .catch((error) => {
        console.error("Prood server shutdown failed:", error);
        process.exit(1);
      });
  };
  process.once("SIGINT", () => stopAndExit("SIGINT"));
  process.once("SIGTERM", () => stopAndExit("SIGTERM"));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  if (process.argv[2] === "admin") {
    void runAdminCli(process.argv.slice(2)).then((code) => {
      process.exitCode = code;
    });
  } else if (process.argv[2] === "backup") {
    void runBackupCli(process.argv.slice(2)).then((code) => {
      process.exitCode = code;
    });
  } else if (process.argv[2] === "restore") {
    void runRestoreCli(process.argv.slice(2)).then((code) => {
      process.exitCode = code;
    });
  } else {
    void startNodeServer().catch((error) => {
      console.error("Failed to start Prood server:", error);
      process.exitCode = 1;
    });
  }
}
