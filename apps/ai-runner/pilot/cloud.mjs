import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, isAbsolute, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { evaluate, Stop } from "./cloud-evaluation.mjs";

function privatePath(path, dir = false) {
  const stat = lstatSync(path);
  if (
    stat.uid !== process.getuid() ||
    (stat.mode & 0o077) !== 0 ||
    !(dir ? stat.isDirectory() : stat.isFile() && stat.nlink === 1)
  )
    throw new Stop("permissions");
}

function locations() {
  if (!process.getuid) throw new Stop("platform");
  const dir = join(homedir(), ".config", "prood-ai-eval");
  privatePath(dir, true);
  const root = realpathSync(fileURLToPath(new URL("../../../", import.meta.url)));
  const rel = relative(root, realpathSync(dir));
  if (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep)) throw new Stop("permissions");
  const journal = join(dir, "budget.sqlite");
  process.umask(0o077);
  if (lstatSync(journal, { throwIfNoEntry: false })) privatePath(journal);

  return { dir, journal };
}
async function run() {
  const [provider, flag, limit, ...extra] = process.argv.slice(2);
  if (provider === "--status" || provider === "--account-pending") {
    const inspect = provider === "--status";
    if (
      limit !== undefined ||
      (inspect
        ? flag !== undefined
        : !(/^[1-9][0-9]*$/.test(flag ?? "") && Number.isSafeInteger(Number(flag))))
    )
      throw new Stop("arguments");
    const { journal } = locations();
    privatePath(journal);
    const { openBudget } = await import("./cloud-budget.mjs");
    const ledger = openBudget(journal);
    try {
      if (!inspect) ledger.accountPending(Number(flag));
      console.log(JSON.stringify(ledger.status()));
    } finally {
      ledger.close();
    }
    return;
  }
  const live = flag === "--live";
  if (
    (flag !== undefined && !live) ||
    extra.length ||
    (limit !== undefined && !/^(?:[1-9][0-9]?|100)$/.test(limit))
  )
    throw new Stop("arguments");
  const limitCents = Number(limit ?? 100);
  const controller = new AbortController();
  for (const event of ["SIGINT", "SIGTERM"]) process.once(event, () => controller.abort());
  const { openBudget } = live ? await import("./cloud-budget.mjs") : {};
  const open = (name) => {
    const { dir, journal } = locations();
    const path = join(dir, name + ".key");
    privatePath(path);
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let key;
    try {
      const stat = fstatSync(fd);
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        stat.uid !== process.getuid() ||
        (stat.mode & 0o077) !== 0 ||
        stat.size > 4098
      )
        throw new Stop("permissions");
      key = readFileSync(fd, "utf8").replace(/\r?\n$/u, "");
    } finally {
      closeSync(fd);
    }
    if (!/^[!-~]{16,4096}$/.test(key)) throw new Stop("key");
    return { key, ledger: openBudget(journal, limitCents * 10_000_000) };
  };
  await evaluate(provider, {
    live,
    open,
    signal: controller.signal,
    emit: (row) => console.log(JSON.stringify({ ...row, limitCents })),
  });
}
run().catch((error) => {
  console.error(
    JSON.stringify({ stopped: error instanceof Stop ? error.message : "configuration_or_storage" }),
  );
  process.exitCode = 1;
});
