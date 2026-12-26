import { translateApiError } from "../../apps/web/src/i18n/api-error.js";
import { describe, expect, it } from "vitest";
import { createI18n, createShellI18n } from "@prood/web/i18n";
import { shellEnMessages, viewsEnMessages } from "@prood/web";

describe("@prood/web i18n", () => {
  it("uses English as default locale and interpolates parameters", () => {
    const i18n = createI18n();
    expect(i18n.getLocale()).toBe("en");
    expect(i18n.t("app.name")).toBe("Prood");
    expect(i18n.t("action.createTask")).toBe("Create task");
    expect(i18n.t("aria.copyPublicId", { id: "tsk_01jf8x9z2k3m4n5p6q7r8s9t0v" })).toBe(
      "Copy public task ID tsk_01jf8x9z2k3m4n5p6q7r8s9t0v",
    );
  });

  it("falls back to English for missing keys in a partial Japanese catalog", () => {
    const i18n = createI18n({
      locale: "ja",
      catalogs: {
        ja: {
          "action.createTask": "タスクを作成",
          "task.count.other": "{count}件のタスク",
        },
      },
    });

    expect(i18n.t("action.createTask")).toBe("タスクを作成");
    expect(i18n.t("empty.tasks.title")).toBe("No tasks yet");
    expect(i18n.formatTaskCount(1)).toBe("1件のタスク");
    expect(i18n.formatTaskCount(3)).toBe("3件のタスク");
  });

  it("applies English plural rules when count keys are missing or locale is unregistered", () => {
    const jaWithoutCatalog = createI18n({ locale: "ja" });
    expect(jaWithoutCatalog.formatTaskCount(0)).toBe("0 tasks");
    expect(jaWithoutCatalog.formatTaskCount(1)).toBe("1 task");
    expect(jaWithoutCatalog.formatTaskCount(2)).toBe("2 tasks");

    const jaPartialWithoutCounts = createI18n({
      locale: "ja",
      catalogs: {
        ja: {
          "action.createTask": "タスクを作成",
        },
      },
    });
    expect(jaPartialWithoutCounts.formatTaskCount(1)).toBe("1 task");

    const frUnregistered = createI18n({ locale: "fr" });
    expect(frUnregistered.formatTaskCount(0)).toBe("0 tasks");
    expect(frUnregistered.formatTaskCount(1)).toBe("1 task");
  });

  it("falls back to English when switched to an unregistered locale", () => {
    const i18n = createI18n();
    i18n.setLocale("fr");
    expect(i18n.getLocale()).toBe("fr");
    expect(i18n.t("nav.board")).toBe("Board");
  });

  it("formats dates, numbers, and plural counts according to locale", () => {
    const i18n = createI18n({ locale: "en" });
    const sampleDate = new Date("2026-11-27T00:00:00.000Z");

    expect(i18n.formatTaskCount(1)).toBe("1 task");
    expect(i18n.formatTaskCount(2)).toBe("2 tasks");
    expect(i18n.formatNumber(1234)).toBe("1,234");
    expect(
      i18n.formatDate(sampleDate, { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" }),
    ).toContain("2026");

    i18n.setLocale("ja");
    expect(
      i18n.formatDate(sampleDate, { year: "numeric", month: "numeric", day: "numeric", timeZone: "UTC" }),
    ).toContain("2026");
  });

  it("supports BCP-47 base-language fallback and safely normalizes invalid locale tags", () => {
    const regional = createI18n({
      locale: "ja-JP",
      catalogs: {
        ja: {
          "action.createTask": "タスクを作成",
          "task.count.other": "{count}件のタスク",
        },
      },
    });
    expect(regional.getLocale()).toBe("ja-JP");
    expect(regional.t("action.createTask")).toBe("タスクを作成");
    expect(regional.formatTaskCount(2)).toBe("2件のタスク");

    const invalid = createI18n({ locale: "en_US_invalid!!!" });
    expect(invalid.getLocale()).toBe("en");
    expect(invalid.formatNumber(1000)).toBe("1,000");

    invalid.setLocale("");
    expect(invalid.getLocale()).toBe("en");

    // Noncanonical catalog keys are canonicalized alongside locale
    const portuguese = createI18n({
      locale: "pt-br",
      catalogs: {
        "pt-br": {
          "action.createTask": "Criar tarefa",
        },
      },
    });
    expect(portuguese.getLocale()).toBe("pt-BR");
    expect(portuguese.t("action.createTask")).toBe("Criar tarefa");
  });
});

describe("@prood/web shell i18n split", () => {
  it("keeps shell messages eager and merges view catalogs on demand", () => {
    const shell = createShellI18n();
    expect(shell.getLocale()).toBe("en");
    expect(shell.t("nav.list")).toBe(shellEnMessages["nav.list"]);
    expect(shell.t("auth.signInTitle")).toBe("auth.signInTitle");

    shell.registerCatalog("en", viewsEnMessages);
    expect(shell.t("auth.signInTitle")).toBe("Sign in to Prood");
    expect(shell.t("settings.saved")).toBe("Settings saved.");
  });

  it("loads the Japanese catalog dynamically and falls back to English plural rules before it arrives", async () => {
    const shell = createShellI18n({ locale: "ja" });
    expect(shell.formatTaskCount(1)).toBe("1 task");
    await shell.ready();
    expect(shell.getLocale()).toBe("ja");
    expect(shell.t("nav.list")).toBe("一覧");
    expect(shell.t("auth.signInTitle")).toBe("Prood にサインイン");
    expect(shell.formatTaskCount(2)).toBe("2 件のタスク");
  });

  it("falls back to registered English view catalogs for partial non-English locales", async () => {
    const shell = createShellI18n({
      locale: "ja",
      catalogs: {
        ja: {
          "nav.list": "一覧（部分）",
        },
      },
    });
    shell.registerCatalog("en", viewsEnMessages);

    expect(shell.t("nav.list")).toBe("一覧（部分）");
    expect(shell.t("auth.signInTitle")).toBe(viewsEnMessages["auth.signInTitle"]);
    expect(shell.t("settings.saved")).toBe(viewsEnMessages["settings.saved"]);
    await shell.ready();
  });

  it("loads the dynamic locale catalog even when a partial catalog was registered first", async () => {
    const shell = createShellI18n();
    shell.registerCatalog("ja", {
      "nav.list": "一覧（先登録）",
    });

    await shell.loadLocale("ja");

    expect(shell.getLocale()).toBe("ja");
    // The explicitly registered partial entry keeps precedence over loaded copy.
    expect(shell.t("nav.list")).toBe("一覧（先登録）");
    // Keys only present in ja.js prove the dynamic loader actually ran.
    expect(shell.t("auth.signInTitle")).toBe("Prood にサインイン");
    expect(shell.formatTaskCount(2)).toBe("2 件のタスク");
  });
});

it("preloads a complete Japanese catalog without changing the active session locale", async () => {
  const shell = createShellI18n();
  const pending = shell.preloadCompleteCatalog!("ja");
  expect(shell.getLocale()).toBe("en");
  expect(await pending).toBe(true);
  expect(shell.getLocale()).toBe("en");
  expect(await shell.preloadCompleteCatalog!("en")).toBe(false);
  shell.setLocale("ja");
  expect(shell.t("action.createTask")).toBe("タスクを作成");
});

it("translates API errors from the active catalog and handles missing keys", async () => {
  for (const i18n of [createI18n(), createShellI18n({ locale: "ja" })]) {
    if ("ready" in i18n && typeof i18n.ready === "function") await i18n.ready();
    expect(translateApiError(i18n, "action.createTask")).toBe(i18n.t("action.createTask"));
    expect(translateApiError(i18n, "error.notInCatalog")).toBe(i18n.t("error.generic"));
  }
});
