import { getRequestListener, serve } from "@hono/node-server";
import { Hono, type Context } from "hono";
import { createHash } from "node:crypto";
import {
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
} from "node:fs";
import { dirname, extname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  brotliCompressSync,
  constants as zlibConstants,
  gzipSync,
} from "node:zlib";
import {
  createRealtimeHub,
  createSystemIdGenerator,
  createWorkUseCases,
  type Clock,
} from "@prood/application";
import { createBetterAuthAdapter } from "@prood/integration-better-auth";
import { createProodMcpServer } from "@prood/integration-fastmcp";
import {
  isValidSignupMode,
  normalizeSignupDomain,
  type AuditActorContext,
  type SignupMode,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import type { KyselyBackedDatabaseClient } from "@prood/persistence-common";
import { createPostgresDatabase } from "@prood/persistence-postgres";
import { createSqliteDatabase } from "@prood/persistence-sqlite";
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
  const isProduction = env.NODE_ENV === "production";
  let secret: string;
  if (rawSecret !== undefined) {
    if (rawSecret.trim().length < 32) {
      throw new Error(
        "PROOD_AUTH_SECRET must be at least 32 characters when configured",
      );
    }
    secret = rawSecret;
  } else if (isProduction) {
    throw new Error(
      "PROOD_AUTH_SECRET (>= 32 chars) is required when NODE_ENV=production",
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

function parseCliArgs(argv: readonly string[]): {
  command: string;
  options: Map<string, string>;
} {
  const command = argv[0] ?? "";
  const options = new Map<string, string>();
  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (!arg.startsWith("--")) {
      throw new Error(`Unexpected argument: ${arg}`);
    }
    const key = arg.slice(2);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`Missing value for --${key}`);
    }
    options.set(key, value);
    index += 1;
  }
  return { command, options };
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
  const commandArgs = argv[0] === "admin" ? argv.slice(1) : argv;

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
  try {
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
    const config = resolveServerConfig(env);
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
    let workspaceId = summaries[0]?.workspaceId;
    if (!workspaceId) {
      const workspaceRow = await db.kysely
        .selectFrom("workspaces")
        .select("id")
        .orderBy("id", "asc")
        .executeTakeFirst();
      workspaceId = (workspaceRow?.id as WorkspaceId | undefined) ?? undefined;
    }
    if (!workspaceId) {
      writeLine(JSON.stringify({ error: "WORKSPACE_NOT_FOUND" }));
      return 1;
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
    return createPostgresDatabase({ connectionString: url });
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
  if (fileName.endsWith(".html")) {
    return HTML_CONTENT_TYPE;
  }
  return null;
}

function cacheControlForAssetFile(fileName: string): string {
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

function selectContentEncoding(
  acceptEncoding: string | undefined,
): "br" | "gzip" | "identity" {
  if (!acceptEncoding) {
    return "identity";
  }
  const weights = new Map<string, number>();
  for (const part of acceptEncoding.split(",")) {
    const [rawName, ...rawParams] = part.trim().split(";");
    const name = rawName?.trim().toLowerCase();
    if (!name) {
      continue;
    }
    let quality = 1;
    for (const rawParam of rawParams) {
      const [rawKey, rawValue] = rawParam.trim().split("=");
      if (rawKey?.trim().toLowerCase() !== "q") {
        continue;
      }
      const parsed = Number(rawValue);
      if (Number.isFinite(parsed)) {
        quality = Math.min(1, Math.max(0, parsed));
      }
    }
    weights.set(name, quality);
  }
  const weightFor = (name: string): number => {
    const direct = weights.get(name);
    if (direct !== undefined) {
      return direct;
    }
    return weights.get("*") ?? 0;
  };
  const brWeight = weightFor("br");
  const gzipWeight = weightFor("gzip");
  if (brWeight > 0 && brWeight >= gzipWeight) {
    return "br";
  }
  if (gzipWeight > 0) {
    return "gzip";
  }
  return "identity";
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
    { route: "/automation", file: "studio.html" },
    {
      route: "/projects/:projectId/automation",
      file: "studio.html",
    },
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

  const compatibilityRoutes: Array<{ route: string; file: string }> = [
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
  if (options.closeMcp) {
    await Promise.allSettled([options.closeMcp()]);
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
}

export async function startNodeServer(): Promise<void> {
  const config = resolveServerConfig();
  const db = selectDatabaseClient();
  await db.migrate();
  await applyStartupInstanceSettings(db);

  const origin = new URL(config.baseURL).origin;
  const clock = { now: () => new Date() };
  const auth = createBetterAuthAdapter({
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
      ...(parseOptionalPositiveInt(process.env.PROOD_DCR_UNUSED_TTL_MS) !==
      undefined
        ? {
            unusedClientTtlMs: parseOptionalPositiveInt(
              process.env.PROOD_DCR_UNUSED_TTL_MS,
            )!,
          }
        : {}),
    },
  });

  const idGenerator = createSystemIdGenerator();
  const realtimeHub = createRealtimeHub();
  const realtimeShutdown = new AbortController();
  const workUseCases = createWorkUseCases({
    uow: db.uow,
    idGenerator,
    clock,
    realtimeHub,
    auth,
  });

  const mcpHandler = createProodMcpServer({
    resource: config.mcpResource,
    tokenVerifier: auth,
    uow: db.uow,
    idGenerator,
    clock,
    realtimeHub,
    trustedOrigins: [origin],
    onAuthFailure: (info) =>
      workUseCases.recordEntryAuthFailure({
        channel: "mcp",
        path: info.path,
        reasonCode: info.reasonCode,
        detail: info.detail,
      }),
  });

  const operatorBase = process.env.PROOD_DRAFLOW_OPERATOR_URL;
  const operatorConsole = operatorBase ? new URL("/operator/", operatorBase) : undefined;
  if (
    operatorConsole &&
    (!["https:", "http:"].includes(operatorConsole.protocol) ||
      operatorConsole.username ||
      operatorConsole.password)
  )
    throw Error("Invalid Draflow operator URL");
  const apiApp = createApp({
    operatorConsole:operatorConsole?.href,
    clock,
    dbHealth: db,
    auth,
    uow: db.uow,
    idGenerator,
    mcpAuth: auth,
    mcpHandler,
    trustedOrigins: [origin],
    realtimeHub,
    realtime: {
      shutdownSignal: realtimeShutdown.signal,
    },
  });

  const rootApp = new Hono();
  rootApp.route("/", apiApp);
  mountWebShellAssets(rootApp);

  const server = serve(
    { fetch: rootApp.fetch, port: config.port, hostname: config.hostname },
    () => {
      console.log(`Prood server listening on ${config.baseURL} (${db.driver})`);
    },
  );

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    await shutdownServerResources({
      server,
      closeMcp: mcpHandler.close,
      closeRealtime: () => realtimeShutdown.abort(),
      closeDb: () => db.close(),
    });
  };

  process.once("SIGINT", () => {
    void shutdown().then(() => process.exit(0));
  });
  process.once("SIGTERM", () => {
    void shutdown().then(() => process.exit(0));
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  if (process.argv[2] === "admin") {
    void runAdminCli(process.argv.slice(2)).then((code) => {
      process.exitCode = code;
    });
  } else {
    void startNodeServer();
  }
}
