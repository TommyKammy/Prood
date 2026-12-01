import { randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  chmod,
  mkdir,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, posix, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import type {
  AttachmentStoragePort,
  StorageReadResult,
  StoredObjectInfo,
} from "@prood/application";

export interface LocalFsAttachmentStorageOptions {
  rootDir: string;
}

const TEMP_FILE_MARKER = ".prood-tmp-";

export function assertSafeStorageKey(key: string): string {
  const normalized = key.replace(/\\/g, "/");
  if (
    !normalized ||
    normalized.startsWith("/") ||
    normalized.endsWith("/") ||
    normalized.includes("//") ||
    normalized.includes("\0")
  ) {
    throw new RangeError(`Invalid storage key: ${key}`);
  }
  const segments = normalized.split("/");
  for (const segment of segments) {
    if (
      !segment ||
      segment === "." ||
      segment === ".." ||
      segment.startsWith(TEMP_FILE_MARKER)
    ) {
      throw new RangeError(`Invalid storage key segment in: ${key}`);
    }
  }
  return normalized;
}

function assertSafePrefix(prefix: string): string {
  const normalized = prefix.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!normalized) {
    return "";
  }
  if (
    normalized.startsWith("/") ||
    normalized.includes("//") ||
    normalized.includes("\0")
  ) {
    throw new RangeError(`Invalid storage prefix: ${prefix}`);
  }
  for (const segment of normalized.split("/")) {
    if (!segment || segment === "." || segment === "..") {
      throw new RangeError(`Invalid storage prefix segment in: ${prefix}`);
    }
  }
  return normalized;
}

function resolveContainedPath(rootDir: string, relativePosixPath: string): string {
  const root = resolve(rootDir);
  const fullPath = relativePosixPath
    ? resolve(root, ...relativePosixPath.split("/"))
    : root;
  const rel = relative(root, fullPath);
  if (rel.startsWith("..") || rel.includes(`..${sep}`) || resolve(root, rel) !== fullPath) {
    throw new RangeError("Storage path escaped root directory");
  }
  return fullPath;
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

/**
 * Local filesystem attachment storage adapter for single-host / development
 * deployments. Writes atomically via 0600 temp files and enforces strict root
 * directory containment.
 */
export function createLocalFsAttachmentStorage(
  options: LocalFsAttachmentStorageOptions,
): AttachmentStoragePort {
  const rootDir = resolve(options.rootDir);

  return {
    backend: "local",

    async put(key: string, body: Uint8Array): Promise<void> {
      const safeKey = assertSafeStorageKey(key);
      const targetPath = resolveContainedPath(rootDir, safeKey);
      const parentDir = dirname(targetPath);
      await mkdir(parentDir, { recursive: true, mode: 0o700 });

      const tmpName = `${TEMP_FILE_MARKER}${randomBytes(12).toString("hex")}`;
      const tmpPath = resolve(parentDir, tmpName);
      try {
        await writeFile(tmpPath, body, { mode: 0o600 });
        await chmod(tmpPath, 0o600).catch(() => undefined);
        await rename(tmpPath, targetPath);
      } catch (error) {
        await rm(tmpPath, { force: true }).catch(() => undefined);
        throw error;
      }
    },

    async get(key: string): Promise<StorageReadResult | null> {
      const safeKey = assertSafeStorageKey(key);
      const targetPath = resolveContainedPath(rootDir, safeKey);
      let info;
      try {
        info = await stat(targetPath);
      } catch (error) {
        if (isEnoent(error)) {
          return null;
        }
        throw error;
      }
      if (!info.isFile()) {
        return null;
      }
      const nodeStream = createReadStream(targetPath);
      const webStream = Readable.toWeb(nodeStream) as unknown as ReadableStream<Uint8Array>;
      return {
        body: webStream,
        sizeBytes: info.size,
      };
    },

    async delete(key: string): Promise<boolean> {
      const safeKey = assertSafeStorageKey(key);
      const targetPath = resolveContainedPath(rootDir, safeKey);
      try {
        await stat(targetPath);
      } catch (error) {
        if (isEnoent(error)) {
          return false;
        }
        throw error;
      }
      await rm(targetPath, { force: true });
      return true;
    },

    async *list(prefix: string): AsyncIterable<StoredObjectInfo> {
      const safePrefix = assertSafePrefix(prefix);
      const startDir = resolveContainedPath(rootDir, safePrefix);
      const queue: Array<{ absDir: string; relPosix: string }> = [
        { absDir: startDir, relPosix: safePrefix },
      ];

      while (queue.length > 0) {
        const current = queue.shift()!;
        let entries;
        try {
          entries = await readdir(current.absDir, { withFileTypes: true });
        } catch (error) {
          if (isEnoent(error)) {
            continue;
          }
          throw error;
        }
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
          if (entry.name.startsWith(TEMP_FILE_MARKER)) {
            continue;
          }
          const absEntry = resolve(current.absDir, entry.name);
          const relEntry = current.relPosix
            ? posix.join(current.relPosix, entry.name)
            : entry.name;
          if (entry.isDirectory()) {
            queue.push({ absDir: absEntry, relPosix: relEntry });
          } else if (entry.isFile()) {
            try {
              const info = await stat(absEntry);
              if (info.isFile()) {
                yield {
                  storageKey: relEntry,
                  sizeBytes: info.size,
                  lastModified: info.mtime,
                };
              }
            } catch (error) {
              if (!isEnoent(error)) {
                throw error;
              }
            }
          }
        }
      }
    },

    async cleanupAbandonedTempFiles(olderThan: Date): Promise<number> {
      const cutoffMs = olderThan.getTime();
      if (!Number.isFinite(cutoffMs)) {
        throw new RangeError(`Invalid temp-file cleanup cutoff: ${String(olderThan)}`);
      }
      const queue: string[] = [rootDir];
      let removed = 0;

      while (queue.length > 0) {
        const currentDir = queue.shift()!;
        let entries;
        try {
          entries = await readdir(currentDir, { withFileTypes: true });
        } catch (error) {
          if (isEnoent(error)) {
            continue;
          }
          throw error;
        }
        for (const entry of entries) {
          const absEntry = resolve(currentDir, entry.name);
          if (entry.isDirectory()) {
            queue.push(absEntry);
            continue;
          }
          if (!entry.isFile() || !entry.name.startsWith(TEMP_FILE_MARKER)) {
            continue;
          }
          try {
            const info = await stat(absEntry);
            if (!info.isFile() || info.mtimeMs >= cutoffMs) {
              continue;
            }
            await rm(absEntry, { force: true });
            removed += 1;
          } catch (error) {
            if (!isEnoent(error)) {
              throw error;
            }
          }
        }
      }
      return removed;
    },
  };
}
