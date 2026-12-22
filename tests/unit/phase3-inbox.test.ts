// @vitest-environment happy-dom
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { CONTRACT_VERSION, type InboxItemDto } from "@prood/contracts";
import { createWorkbenchView, type WorkbenchViewOptions } from "@prood/feature-workbench/browser";
import { jaMessages } from "../../apps/web/src/i18n/ja.js";
import { createI18n } from "../../apps/web/src/i18n/messages.js";

const item: InboxItemDto = {
  id: "ibx_00000000000000000000000001" as InboxItemDto["id"],
  workspaceId: "wks_00000000000000000000000001" as InboxItemDto["workspaceId"],
  recipientUserId: "usr_00000000000000000000000001" as InboxItemDto["recipientUserId"],
  actorUserId: null,
  actorDisplayName: "Alice",
  kind: "mention",
  category: "directed",
  projectId: null,
  taskId: "tsk_00000000000000000000000001" as InboxItemDto["taskId"],
  commentId: null,
  approvalId: null,
  title: "Prepare the release",
  bodyPreview: "Check the notes",
  readAt: null,
  archivedAt: null,
  createdAt: "2026-11-30T00:00:00Z",
};

const response = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const list = (items: InboxItemDto[], unreadCount = 1) =>
  response({ contractVersion: CONTRACT_VERSION, workspaceId: item.workspaceId, items, unreadCount });

async function mount(inbox: (url: string, method: string) => Response | Promise<Response>) {
  const i18n = createI18n();
  const counts: number[] = [];
  const listener = (event: Event) => counts.push((event as CustomEvent).detail.count);
  window.addEventListener("prood:inbox-unread", listener);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) =>
    url.includes("/approval-requests") ? response({ items: [] }) : inbox(url, init?.method ?? "GET"),
  ));
  const options: WorkbenchViewOptions = {
    workspaceId: item.workspaceId,
    mode: "inbox",
    locale: "en",
    t: (key, params) => i18n.t(key as never, params),
    onOpenTask: vi.fn(),
  };
  const view = createWorkbenchView(options);
  onTestFinished(() => {
    view.destroy();
    window.removeEventListener("prood:inbox-unread", listener);
  });
  const root = view.element;
  document.body.append(root);
  const button = (selector: string) => root.querySelector<HTMLButtonElement>(selector)!;
  const filter = (name: string) => button(`[data-inbox-filter="${name}"]`);
  await vi.waitFor(() => expect(button("[data-inbox-read]")).toBeTruthy());
  return { view, root, options, button, filter, counts };
}

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe("Inbox notifications", () => {
  it("localizes generated notification text without changing saved task titles or custom wording", async () => {
    const entries: InboxItemDto[] = [
      { ...item, title: "Mentioned in 新しい画面を確認" },
      { ...item, taskId: null, kind: "approval_requested", title: "Approval requested: Agent change set (2 tasks)", bodyPreview: "Agent: Studio" },
      { ...item, taskId: null, kind: "approval_decided", title: "Approval canceled: Agent change set" },
      { ...item, kind: "approval_decided", title: "Approval approved: 資料を配布する", bodyPreview: "資料を配布する" },
      { ...item, kind: "approval_decided", title: "Approval by external reviewer" },
      { ...item, kind: "approval_requested", title: "Approval requested: Mentioned in notes" },
    ];
    const { root, view, options } = await mount(() =>
      list(entries.map((entry, index) => ({
        ...entry, id: `ibx_${String(index).padStart(26, "0")}` as InboxItemDto["id"],
      })), entries.length),
    );
    const ja = createI18n({ locale: "ja", catalogs: { ja: jaMessages } });
    view.update({ ...options, locale: "ja", t: (key, params) => ja.t(key as never, params) });
    const rows = root.querySelectorAll("[data-inbox-item]");
    expect(rows[0]?.querySelector("h3")?.textContent).toBe("新しい画面を確認");
    expect(rows[1]?.textContent).toContain("エージェントの変更セット（2件）");
    expect(rows[1]?.textContent).toContain("エージェント: Studio");
    expect(rows[2]?.textContent).toContain("取消済み");
    expect(rows[2]?.textContent).not.toContain("Agent change set");
    expect(rows[3]?.textContent).toContain("承認済み");
    expect(rows[3]?.querySelector(".prood-inbox-item-preview")).toBeNull();
    expect(rows[4]?.querySelector("h3")?.textContent).toBe("Approval by external reviewer");
    expect(rows[5]?.querySelector("h3")?.textContent).toBe("Mentioned in notes");
  });

  it("keeps filters, focus and the active unread badge in sync with the server", async () => {
    let current = item;
    const paths: string[] = [];
    const { root, button, filter, counts } = await mount((url, method) => {
      if (method === "POST") {
        paths.push(url);
        const action = url.split("/").at(-1);
        if (action === "archive" || action === "unarchive") {
          current = { ...current, archivedAt: action === "archive" ? item.createdAt : null };
        } else {
          current = { ...current, readAt: action === "read" ? item.createdAt : null };
        }
        return response({ item: current, unreadCount: current.archivedAt || current.readAt ? 0 : 1 });
      }
      const visible = url.endsWith("?archived=true") === !!current.archivedAt;
      return list(visible ? [current] : [], current.archivedAt || current.readAt ? 0 : 1);
    });
    expect(filter("all").getAttribute("aria-pressed")).toBe("true");
    filter("unread").click();
    button("[data-inbox-read]").click();
    await vi.waitFor(() => expect(root.querySelector("[data-inbox-item]")).toBeNull());
    expect(document.activeElement).toBe(filter("unread"));
    expect(counts.at(-1)).toBe(0);
    filter("all").click();
    button("[data-inbox-mark-unread]").click();
    await vi.waitFor(() => expect(counts.at(-1)).toBe(1));
    expect(document.activeElement).toBe(button("[data-inbox-read]"));
    button("[data-inbox-archive]").click();
    await vi.waitFor(() => expect(counts.at(-1)).toBe(0));
    filter("archived").click();
    await vi.waitFor(() => expect(button("[data-inbox-restore]")).toBeTruthy());
    expect(button("[data-inbox-read-all]")).toBeNull();
    expect(root.querySelector("[data-inbox-item]")?.getAttribute("data-inbox-unread")).toBe("true");
    button("[data-inbox-restore]").click();
    await vi.waitFor(() => expect(counts.at(-1)).toBe(1));
    expect(root.querySelector("[data-inbox-item]")).toBeNull();
    expect(paths).toEqual(["read", "unread", "archive", "unarchive"].map(action =>
      `/api/v1/workspaces/${item.workspaceId}/inbox/${item.id}/${action}`,
    ));
  });

  it("does not show active items in the archive or accept a late archive response", async () => {
    let deliver!: (result: Response) => void;
    const archive = new Promise<Response>(resolve => { deliver = resolve; });
    const { root, filter } = await mount(url =>
      url.endsWith("?archived=true") ? archive : list([item]),
    );
    filter("archived").click();
    expect(root.querySelector("[data-inbox-item]")).toBeNull();
    filter("all").click();
    await vi.waitFor(() => expect(root.getAttribute("aria-busy")).toBe("false"));
    deliver(list([{ ...item, archivedAt: item.createdAt, title: "Stale archive" }]));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(root.textContent).toContain(item.title);
    expect(root.textContent).not.toContain("Stale archive");
    expect(filter("all").getAttribute("aria-pressed")).toBe("true");
  });

  it("coalesces detached Inbox refreshes and reloads once when history reattaches it", async () => {
    const read = vi.fn().mockImplementationOnce(() => list([item])).mockImplementation(() => list([], 0));
    const { root, view, options, counts } = await mount(read);
    root.remove();
    window.dispatchEvent(new Event("prood:workbench-refresh"));
    view.refresh();
    expect(read).toHaveBeenCalledTimes(1);
    view.update({ ...options, inboxFilter: "all" });
    expect(root.querySelector("[data-inbox-item]")).toBeNull();
    document.body.append(root);
    await vi.waitFor(() => expect(counts.at(-1)).toBe(0));
    expect(read).toHaveBeenCalledTimes(2);
    expect(root.querySelector("[data-inbox-item]")).toBeNull();
  });

  it("updates the selected filter from history without reporting a second navigation", async () => {
    const { view, options, filter } = await mount(() => list([item]));
    const onInboxFilterChange = vi.fn();
    view.update({ ...options, inboxFilter: "unread", onInboxFilterChange });
    expect(filter("unread").getAttribute("aria-pressed")).toBe("true");
    expect(onInboxFilterChange).not.toHaveBeenCalled();
    filter("all").click();
    expect(onInboxFilterChange).toHaveBeenCalledExactlyOnceWith("all");
  });

  it("keeps the item and count on failure and ignores stale writes after workspace changes", async () => {
    let deliver!: (result: Response) => void;
    const retry = new Promise<Response>(resolve => { deliver = resolve; });
    let attempts = 0;
    const { root, button, counts, view, options } = await mount((url, method) => {
      if (method === "POST") {
        attempts++;
        return attempts === 1 ? response({ error: { messageKey: "error.generic" } }, 503) : retry;
      }
      return url.includes(item.workspaceId) ? list([item]) : list([], 0);
    });
    button("[data-inbox-archive]").click();
    await vi.waitFor(() => expect(root.querySelector("[data-workbench-error]")).toBeTruthy());
    expect(root.textContent).toContain(item.title);
    expect(counts.at(-1)).toBe(1);
    button("[data-inbox-archive]").click();
    expect(button("[data-inbox-archive]").disabled).toBe(true);
    view.update({ ...options, workspaceId: "wks_00000000000000000000000002" as InboxItemDto["workspaceId"] });
    await vi.waitFor(() => expect(counts.at(-1)).toBe(0));
    deliver(response({ item: { ...item, archivedAt: item.createdAt }, unreadCount: 7 }));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(counts.at(-1)).toBe(0);
    expect(root.querySelector("[data-workbench-notice]")).toBeNull();
    expect(button("[data-inbox-filter]").disabled).toBe(false);
  });

  it("renders localized labels for all Phase 28A inbox notification kinds", async () => {
    const extraKinds = [
      ["task_assigned", "directed", "Assigned: Ship release", "Task assigned"],
      ["comment", "following", "Commented on Ship release", "Comment"],
      ["due_changed", "following", "Due date changed: Ship release", "Due date changed"],
      ["task_completed", "following", "Completed: Ship release", "Task completed"],
      ["status_changed", "following", "Status changed: Ship release", "Status changed"],
      ["due_soon", "following", "Ship release", "Due soon"],
    ] as const;
    const items: InboxItemDto[] = extraKinds.map(([kind, category, title], idx) => ({
      ...item,
      id: `ibx_0000000000000000000000001${idx}` as InboxItemDto["id"],
      kind,
      category,
      title,
    }));
    const { root } = await mount(() => list(items, items.length));
    for (const [, , , label] of extraKinds) {
      expect(root.textContent).toContain(label);
    }
    expect(root.querySelector('[data-inbox-category="all"]')).toBeTruthy();
    expect(root.querySelector('[data-inbox-category="directed"]')).toBeTruthy();
    expect(root.querySelector('[data-inbox-category="following"]')).toBeTruthy();
  });

  it("dismisses notification settings on outside pointerdown without detaching the clicked control", async () => {
    const { root, button } = await mount((url) => {
      if (url.includes("/notifications/preferences")) {
        return response({
          contractVersion: CONTRACT_VERSION,
          preferences: {
            inAppKinds: {
              mention: true,
              approval_requested: true,
              approval_decided: true,
              task_assigned: true,
              comment: true,
              due_changed: true,
              task_completed: true,
              status_changed: true,
              due_soon: true,
            },
          },
        });
      }
      return list([item]);
    });
    button("[data-inbox-prefs-toggle]").click();
    await vi.waitFor(() =>
      expect(root.querySelector("[data-inbox-notification-prefs]")).toBeTruthy(),
    );
    const openToggle = button("[data-inbox-prefs-toggle]");
    expect(openToggle.getAttribute("aria-expanded")).toBe("true");

    const directed = button('[data-inbox-category="directed"]');
    directed.dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true, cancelable: true }),
    );
    // Popover closes immediately while the pressed button stays connected.
    expect(root.querySelector("[data-inbox-notification-prefs]")).toBeNull();
    expect(openToggle.getAttribute("aria-expanded")).toBe("false");
    expect(directed.isConnected).toBe(true);

    // Subsequent click on the same element triggers the category change on the first click.
    directed.click();
    expect(
      button('[data-inbox-category="directed"]').getAttribute("aria-pressed"),
    ).toBe("true");
  });

  it("reloads inbox data when View All clears a non-all category from Unread", async () => {
    const requestedUrls: string[] = [];
    const { root, button, filter } = await mount((url) => {
      requestedUrls.push(url);
      if (url.includes("category=directed")) {
        return list([], 0);
      }
      return list([item], 1);
    });

    filter("unread").click();
    button('[data-inbox-category="directed"]').click();
    await vi.waitFor(() =>
      expect(root.querySelector("[data-inbox-empty-view-all]")).toBeTruthy(),
    );

    const beforeCount = requestedUrls.length;
    button("[data-inbox-empty-view-all]").click();
    await vi.waitFor(() =>
      expect(requestedUrls.length).toBeGreaterThan(beforeCount),
    );
    expect(requestedUrls.at(-1)).not.toContain("category=directed");
    await vi.waitFor(() => {
      expect(root.querySelector("[data-workbench-retry]")).toBeNull();
      expect(root.querySelector("[data-inbox-item]")).toBeTruthy();
    });
    expect(filter("all").getAttribute("aria-pressed")).toBe("true");
    expect(
      button('[data-inbox-category="all"]').getAttribute("aria-pressed"),
    ).toBe("true");
  });
});
