import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Window } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  computeLatestCronFireAt,
  computeNextCronFireAt,
  parseCronExpression,
} from "@prood/domain";
import {
  createSmtpEmailTransport,
  createSmtpEmailTransportFromEnv,
} from "@prood/integration-email";
import { startWorkerProcess } from "@prood/worker";
import {
  DEFAULT_JSON_BODY_MAX_BYTES,
  parseJsonBody,
  parseOptionalJsonBody,
} from "../../apps/server/src/middleware.js";
import {
  disposeAutomationView,
  ensureAutomationFeature,
  renderAutomationView,
} from "../../apps/web/src/automation-view.js";
import { ShellWorkspaceRuntime } from "../../apps/web/src/shell-workspace.js";
import type { ProodShellElement } from "../../apps/web/src/shell.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  disposeAutomationView();
  vi.unstubAllGlobals();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe("Stage 4 Hardening Part 2 — Unit Verification", () => {
  describe("Cron DST fall-back & Sunday-step normalization", () => {
    it("fires a fixed-hour cron only once during America/New_York DST fall-back repeated hour", () => {
      // 2026-11-01 01:30 occurs twice in America/New_York:
      //   1st: 2026-11-01T05:30:00.000Z (EDT, UTC-4)
      //   2nd: 2026-11-01T06:30:00.000Z (EST, UTC-5)
      const firstFire = computeNextCronFireAt(
        "30 1 * * *",
        new Date("2026-11-01T05:00:00.000Z"),
        "America/New_York",
      );
      expect(firstFire?.toISOString()).toBe("2026-11-01T05:30:00.000Z");

      // Immediately after the 1st occurrence, the repeated 01:30 EST MUST be skipped;
      // the next fire MUST be the following day (2026-11-02 01:30 EST = 06:30Z).
      const secondFire = computeNextCronFireAt(
        "30 1 * * *",
        new Date("2026-11-01T05:30:00.000Z"),
        "America/New_York",
      );
      expect(secondFire?.toISOString()).toBe("2026-11-02T06:30:00.000Z");

      // Backward misfire recovery across the repeated 01:30 EST MUST skip the
      // duplicate and return the first occurrence (05:30Z) without looping.
      const latestAcrossFallback = computeLatestCronFireAt(
        "30 1 * * *",
        new Date("2026-11-01T06:35:00.000Z"),
        new Date("2026-11-01T05:30:00.000Z"),
        "America/New_York",
      );
      expect(latestAcrossFallback?.toISOString()).toBe(
        "2026-11-01T05:30:00.000Z",
      );

      // When notBeforeDate is strictly after the first occurrence, the repeated
      // 01:30 EST MUST NOT fire.
      const latestAfterFirst = computeLatestCronFireAt(
        "30 1 * * *",
        new Date("2026-11-01T06:35:00.000Z"),
        new Date("2026-11-01T05:31:00.000Z"),
        "America/New_York",
      );
      expect(latestAfterFirst).toBeNull();
    });

    it("normalizes dayOfWeek 7/N Sunday-based steps identically to 0/N", () => {
      const parsed7 = parseCronExpression("0 9 * * 7/2");
      const parsed0 = parseCronExpression("0 9 * * 0/2");
      expect(parsed7).not.toBeNull();
      expect(parsed0).not.toBeNull();
      if (parsed7 && parsed0) {
        expect([...parsed7.dayOfWeek.values].sort()).toEqual(
          [...parsed0.dayOfWeek.values].sort(),
        );
        expect(parsed7.dayOfWeek.values.has(0)).toBe(true);
        expect(parsed7.dayOfWeek.values.has(2)).toBe(true);
        expect(parsed7.dayOfWeek.values.has(4)).toBe(true);
        expect(parsed7.dayOfWeek.values.has(6)).toBe(true);
      }
    });
  });

  describe("SMTP requireTLS defaults & header/recipient injection guards", () => {
    it("defaults requireTLS to true for authenticated non-TLS-wrapped SMTP and allows explicit opt-out", () => {
      const authDefault = createSmtpEmailTransportFromEnv({
        PROOD_SMTP_HOST: "smtp.example.test",
        PROOD_SMTP_PORT: "587",
        PROOD_SMTP_SECURE: "false",
        PROOD_SMTP_USER: "mailer",
        PROOD_SMTP_PASS: "secret",
        PROOD_SMTP_FROM: "noreply@example.test",
      });
      expect(authDefault?.requireTLS).toBe(true);
      void authDefault?.transport.close?.();

      const authOptOut = createSmtpEmailTransportFromEnv({
        PROOD_SMTP_HOST: "smtp.example.test",
        PROOD_SMTP_PORT: "587",
        PROOD_SMTP_SECURE: "false",
        PROOD_SMTP_REQUIRE_TLS: "false",
        PROOD_SMTP_USER: "mailer",
        PROOD_SMTP_PASS: "secret",
        PROOD_SMTP_FROM: "noreply@example.test",
      });
      expect(authOptOut?.requireTLS).toBe(false);
      void authOptOut?.transport.close?.();

      const mailpitNoAuth = createSmtpEmailTransportFromEnv({
        PROOD_SMTP_HOST: "127.0.0.1",
        PROOD_SMTP_PORT: "1025",
        PROOD_SMTP_SECURE: "false",
        PROOD_SMTP_FROM: "noreply@prood.local",
      });
      expect(mailpitNoAuth?.requireTLS).toBe(false);
      void mailpitNoAuth?.transport.close?.();
    });

    it("rejects CR/LF header injection and multi-recipient addresses before SMTP dispatch", async () => {
      const transport = createSmtpEmailTransport({
        host: "127.0.0.1",
        port: 1,
        secure: false,
        from: "noreply@example.test",
      });
      cleanups.push(() => transport.close?.());

      await expect(
        transport.sendMail({
          to: "victim@example.test\r\nBcc: attacker@evil.test",
          subject: "Safe Subject",
          text: "Hello",
          html: "<p>Hello</p>",
        }),
      ).rejects.toThrow(/CR\/LF|single/i);

      await expect(
        transport.sendMail({
          to: "a@example.test, b@example.test",
          subject: "Safe Subject",
          text: "Hello",
          html: "<p>Hello</p>",
        }),
      ).rejects.toThrow(/single/i);

      await expect(
        transport.sendMail({
          to: "victim@example.test",
          subject: "Injected\nBcc: attacker@evil.test",
          text: "Hello",
          html: "<p>Hello</p>",
        }),
      ).rejects.toThrow(/CR\/LF/i);
    });
  });

  describe("JSON body streaming size guard", () => {
    function makeJsonContext(body: string, contentType = "application/json") {
      const req = new Request("http://localhost/test", {
        method: "POST",
        headers: { "content-type": contentType },
        body,
      });
      return {
        req: {
          raw: req,
          header: (name: string) => req.headers.get(name) ?? undefined,
          text: () => req.text(),
        },
      } as unknown as Parameters<typeof parseJsonBody>[0];
    }

    it("rejects oversized JSON payloads above DEFAULT_JSON_BODY_MAX_BYTES", async () => {
      const ok = await parseJsonBody<Record<string, unknown>>(
        makeJsonContext(
          JSON.stringify({ hello: "world" }),
          "application/json; charset=utf-8",
        ), ["hello"],
      );
      expect(ok).toEqual({ hello: "world" });

      const hugePayload = JSON.stringify({
        blob: "x".repeat(DEFAULT_JSON_BODY_MAX_BYTES + 1024),
      });
      expect(await parseJsonBody(makeJsonContext(hugePayload), ["blob"])).toBeNull();
      expect(
        await parseOptionalJsonBody(makeJsonContext(hugePayload), ["blob"]),
      ).toBeNull();
    });
  });

  describe("Production startWorkerProcess() loopback /healthz & /metrics smoke", () => {
    it("starts worker process with metrics server, serves /healthz and /metrics, and shuts down cleanly", async () => {
      const dir = mkdtempSync(join(tmpdir(), "prood-worker-smoke-"));
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

      const handle = await startWorkerProcess({
        PROOD_DB_DRIVER: "sqlite",
        PROOD_SQLITE_PATH: join(dir, "worker-smoke.sqlite"),
        PROOD_ATTACHMENT_LOCAL_DIR: join(dir, "attachments"),
        PROOD_WORKER_METRICS_HOST: "127.0.0.1",
        PROOD_WORKER_METRICS_PORT: "0",
        PROOD_WORKER_POLL_MS: "60000",
      });
      cleanups.push(() => handle.shutdown());

      expect(handle.metricsServer).toBeDefined();
      const baseUrl = handle.metricsServer!.url;

      const healthRes = await fetch(`${baseUrl}/healthz`);
      expect(healthRes.status).toBe(200);
      const healthBody = (await healthRes.json()) as { ok: boolean; running: boolean };
      expect(healthBody.ok).toBe(true);
      expect(healthBody.running).toBe(true);
      expect(healthBody).toMatchObject({ poll: { overdueSeconds: expect.any(Number) } });

      const metricsRes = await fetch(`${baseUrl}/metrics`);
      expect(metricsRes.status).toBe(200);
      expect(metricsRes.headers.get("cache-control")).toBe("no-store");
      const metricsBody = (await metricsRes.json()) as {
        outbox: { pending: number };
        schedules: { due: number };
        email: { pending: number };
        ai: { inFlight: number };
      };
      expect(metricsBody).toMatchObject({
        poll: { intervalMs: expect.any(Number), enabled: { schedules: true } },
        automation: { oldestDueAgeSeconds: null },
        schedules: { oldestDueAgeSeconds: null },
        email: { oldestDueAgeSeconds: null },
      });
      expect(metricsBody.outbox.pending).toBe(0);
      expect(metricsBody.schedules.due).toBe(0);
      expect(metricsBody.email.pending).toBe(0);
      expect(metricsBody.ai.inFlight).toBe(0);

      await handle.shutdown();
    });
  });

  describe("Web Shell detach() & Automation Studio locale/lifecycle cleanup", () => {
    it("skips an aborted attachment and keeps only the latest live listener set", () => {
      const win = new Window({ url: "http://localhost/" });
      vi.stubGlobal("window", win);
      vi.stubGlobal("document", win.document);
      const runtime = new ShellWorkspaceRuntime({
        i18n: { getLocale: () => "en", t: (key: string) => key },
      } as unknown as ProodShellElement);
      const route = vi.spyOn(runtime as unknown as { applyRouteFromLocation(): void },
        "applyRouteFromLocation").mockImplementation(() => {});
      const timer = vi.spyOn(win, "setInterval");
      const clear = vi.spyOn(win, "clearInterval");
      const cancelled = new AbortController();
      cancelled.abort();
      const first = new AbortController();
      const second = new AbortController();
      try {
        runtime.attach(cancelled.signal);
        win.dispatchEvent(new win.Event("popstate"));
        expect(route).not.toHaveBeenCalled();
        expect(timer).not.toHaveBeenCalled();
        runtime.attach(first.signal);
        runtime.attach(second.signal);
        expect(timer).toHaveBeenCalledTimes(2);
        expect(clear).toHaveBeenCalledWith(timer.mock.results[0]!.value);
        first.abort();
        win.dispatchEvent(new win.Event("popstate"));
        expect(route).toHaveBeenCalledOnce();
        second.abort();
        expect(clear).toHaveBeenCalledWith(timer.mock.results[1]!.value);
        win.dispatchEvent(new win.Event("popstate"));
        expect(route).toHaveBeenCalledOnce();
      } finally {
        runtime.detach();
        clear.mockRestore();
        timer.mockRestore();
      }
    });

    it("removes window listeners immediately on ShellWorkspaceController.detach() even when parent signal stays active", () => {
      const win = new Window({ url: "http://localhost/" });
      vi.stubGlobal("window", win);
      vi.stubGlobal("document", win.document);

      let routeReads = 0;
      const fakeHost = {
        getAuthState: () => "authenticated",
        i18n: {
          getLocale: () => "en",
          t: (k: string) => k,
        },
        render: () => undefined,
      } as unknown as ProodShellElement;

      const wsController = new ShellWorkspaceRuntime(fakeHost);
      // Spy on applyRouteFromLocation via private method replacement
      (
        wsController as unknown as { applyRouteFromLocation: () => void }
      ).applyRouteFromLocation = () => {
        routeReads += 1;
      };

      const parentAbort = new AbortController();
      wsController.attach(parentAbort.signal);

      win.dispatchEvent(new win.Event("popstate"));
      expect(routeReads).toBe(1);

      // Detach BEFORE parentAbort fires -> listeners MUST already be removed!
      wsController.detach();
      expect(parentAbort.signal.aborted).toBe(false);

      win.dispatchEvent(new win.Event("popstate"));
      expect(routeReads).toBe(1);
    });

    it("recreates Automation Studio view on locale or userId change and disposes cleanly", async () => {
      const win = new Window({ url: "http://localhost/" });
      vi.stubGlobal("window", win);
      vi.stubGlobal("document", win.document);
      vi.stubGlobal("HTMLElement", win.HTMLElement);
      vi.stubGlobal("Node", win.Node);

      const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => {
        return new Response(
          JSON.stringify({
            project: "Demo",
            workspaceId: "wks_01arz3ndektsv4rrffq69g5fav",
            manage: true,
            draflowConnected: false,
            members: [],
            rules: [],
            statuses: [],
            tasks: [],
            entries: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      });
      vi.stubGlobal("fetch", fetchMock);

      await ensureAutomationFeature();

      const elEn = renderAutomationView({
        projectId: "prj_01arz3ndektsv4rrffq69g5fav",
        currentUserId: "usr_01arz3ndektsv4rrffq69g5fav",
        locale: "en",
        t: (k) => `en:${k}`,
      });
      // Same project/user/locale retains identical element
      const elEnSame = renderAutomationView({
        projectId: "prj_01arz3ndektsv4rrffq69g5fav",
        currentUserId: "usr_01arz3ndektsv4rrffq69g5fav",
        locale: "en",
        t: (k) => `en:${k}`,
      });
      expect(elEnSame).toBe(elEn);

      // Switching locale recreates controller so JA strings render immediately
      const elJa = renderAutomationView({
        projectId: "prj_01arz3ndektsv4rrffq69g5fav",
        currentUserId: "usr_01arz3ndektsv4rrffq69g5fav",
        locale: "ja",
        t: (k) => `ja:${k}`,
      });
      expect(elJa).not.toBe(elEn);

      // Switching userId also recreates controller
      const elUser2 = renderAutomationView({
        projectId: "prj_01arz3ndektsv4rrffq69g5fav",
        currentUserId: "usr_01arz3ndektsv4rrffq69g5faw",
        locale: "ja",
        t: (k) => `ja:${k}`,
      });
      expect(elUser2).not.toBe(elJa);

      // Explicit disposeAutomationView clears controller and DOM
      disposeAutomationView();
      expect(elUser2.textContent).toBe("");
    });
  });
});
