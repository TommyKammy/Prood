// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AttachmentDto, ProjectDto, ProjectFileItemDto } from "@prood/contracts";
import type { AttachmentId, ProjectId, StatusId, TaskPublicId, UserId, WorkspaceId } from "@prood/domain";
import { openAttachmentPreviewModal } from "../../apps/web/src/attachment-preview-modal.js";
import { createI18n } from "../../apps/web/src/i18n/messages.js";
import { renderProjectFilesView } from "../../apps/web/src/project-files-view.js";

const WS = "wks_01J00000000000000000000001" as WorkspaceId;
const PRJ = "prj_01J00000000000000000000001" as ProjectId;
const STS = "sts_01J00000000000000000000001" as StatusId;
const USR = "usr_01J00000000000000000000001" as UserId;
const TSK = "tsk_01J00000000000000000000001" as TaskPublicId;
const ATT_IMG = "att_01J00000000000000000000001" as AttachmentId;
const ATT_PDF = "att_01J00000000000000000000002" as AttachmentId;
const ATT_TXT = "att_01J00000000000000000000003" as AttachmentId;

function makeProject(myRole: "admin" | "member" | "viewer" = "admin"): ProjectDto {
  return {
    id: PRJ,
    workspaceId: WS,
    name: "Files Demo",
    description: "",
    kind: "standard",
    visibility: "workspace",
    myRole,
    color: "blue",
    icon: null,
    projectStatus: null,
    version: 1,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    archivedAt: null,
    deletedAt: null,
    devSettings: null,
    statuses: [{ id: STS, name: "To Do", category: "todo", position: 0 }],
  } as unknown as ProjectDto;
}

function makeItem(
  id: AttachmentId,
  filename: string,
  mimeType: string,
  isInlineImage: boolean,
  canWrite = true,
): ProjectFileItemDto {
  const attachment: AttachmentDto = {
    id,
    workspaceId: WS,
    projectId: PRJ,
    ownerType: "task",
    ownerId: TSK,
    filename,
    mimeType,
    sizeBytes: 2048,
    sha256: "0".repeat(64),
    isInlineImage,
    version: 1,
    url: `/api/v1/attachments/${id}`,
    uploadedBy: USR,
    createdAt: "2026-12-20T00:00:00.000Z",
    deletedAt: null,
  };
  return {
    attachment,
    ownerType: "task",
    ownerId: TSK,
    ownerTitle: "Design Doc",
    ownerIssueKey: "FIL-1",
    uploadedByDisplayName: "Alice",
    canWrite,
  };
}

describe("Phase 30 PR-A: attachment-preview-modal & project-files-view", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.replaceChildren();
  });

  it("opens preview modal, keeps focus inside on Next/Prev, stops single-key & Escape propagation, announces changes, and restores focus (H3, M2, L4, T3)", () => {
    const i18n = createI18n({ locale: "en" });
    const opener = document.createElement("button");
    opener.setAttribute("data-file-preview", ATT_IMG);
    document.body.append(opener);
    opener.focus();

    const leakedKeys: string[] = [];
    const onWinKey = (ev: KeyboardEvent) => {
      leakedKeys.push(ev.key);
    };
    window.addEventListener("keydown", onWinKey);

    const items = [
      makeItem(ATT_IMG, "hero.png", "image/png", true),
      makeItem(ATT_PDF, "spec.pdf", "application/pdf", false),
      makeItem(ATT_TXT, "readme.txt", "text/plain", false),
    ];

    const modal = openAttachmentPreviewModal({ items, initialIndex: 0, i18n, opener });
    const dialog = document.querySelector<HTMLDialogElement>("[data-attachment-preview-dialog]")!;
    expect(dialog).not.toBeNull();
    expect(dialog.querySelectorAll("[style]")).toHaveLength(0);

    // Zoom toggle on image
    const zoomBtn = dialog.querySelector<HTMLButtonElement>("[data-preview-zoom]")!;
    zoomBtn.click();
    expect(dialog.querySelector(".prood-preview-image")!.classList.contains("is-zoomed")).toBe(true);
    expect(zoomBtn.getAttribute("aria-pressed")).toBe("true");

    // H3: Next click keeps focus inside dialog & updates aria-live
    const nextBtn = dialog.querySelector<HTMLButtonElement>("[data-preview-next]")!;
    nextBtn.focus();
    nextBtn.click();
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(dialog.querySelector("[data-preview-live]")!.textContent).toContain("spec.pdf");
    const frame = dialog.querySelector<HTMLIFrameElement>("[data-preview-pdf]")!;
    expect(frame.getAttribute("src")).toBe(`/api/v1/attachments/${ATT_PDF}?preview=inline`);
    expect(dialog.querySelectorAll("[style]")).toHaveLength(0);

    // M2: Single-key shortcuts dispatched on activeElement do NOT bubble to window
    (document.activeElement as HTMLElement).dispatchEvent(
      new KeyboardEvent("keydown", { key: "b", bubbles: true, cancelable: true }),
    );
    (document.activeElement as HTMLElement).dispatchEvent(
      new KeyboardEvent("keydown", { key: "/", bubbles: true, cancelable: true }),
    );
    expect(leakedKeys).toEqual([]);

    // ArrowRight -> unsupported fallback with download link
    (document.activeElement as HTMLElement).dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }),
    );
    expect(dialog.querySelector(".prood-preview-unsupported")).not.toBeNull();
    expect(dialog.contains(document.activeElement)).toBe(true);

    // H3: Escape closes dialog WITHOUT bubbling to window, and restores focus to opener
    (document.activeElement as HTMLElement).dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    expect(document.querySelector("[data-attachment-preview-dialog]")).toBeNull();
    expect(leakedKeys).toEqual([]);
    expect(document.activeElement).toBe(opener);

    window.removeEventListener("keydown", onWinKey);
    modal.close();
  });

  it("handles per-item canWrite, clears stale items on status switch, keeps search input mounted, supports empty-page Load more, and closes preview on destroy (H1, M3, M4, M5, L3)", async () => {
    const i18n = createI18n({ locale: "en" });
    const items = [
      makeItem(ATT_IMG, "hero.png", "image/png", true, false), // read-only owner even for admin!
      makeItem(ATT_PDF, "spec.pdf", "application/pdf", false, true),
    ];
    const urls: string[] = [];
    let nextFetchResolver: ((res: Response) => void) | null = null;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      urls.push(`${init?.method ?? "GET"} ${url}`);
      if (init?.method === "DELETE") {
        return new Response(
          JSON.stringify({ contractVersion: 1, attachmentId: ATT_PDF, version: 2, deletedAt: "2026-12-23T00:00:00.000Z" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/restore")) {
        return new Response(
          JSON.stringify({ contractVersion: 1, attachment: { ...items[1]!.attachment, version: 3, deletedAt: null } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("status=deleted")) {
        return new Promise<Response>((resolve) => {
          nextFetchResolver = resolve;
        });
      }
      return new Response(
        JSON.stringify({ contractVersion: 1, items, nextCursor: null }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const openedTasks: string[] = [];
    const view = renderProjectFilesView({
      i18n,
      workspaceId: WS,
      project: makeProject("admin"),
      onOpenTask: (id) => openedTasks.push(id),
      onOpenNote: () => {},
    });
    document.body.append(view.element);

    await vi.waitFor(() => expect(view.element.querySelectorAll("[data-file-id]")).toHaveLength(2));
    expect(view.element.querySelectorAll("[style]")).toHaveLength(0);

    // H1: Per-item canWrite=false hides Delete even for project admin
    expect(view.element.querySelector(`[data-file-delete="${ATT_IMG}"]`)).toBeNull();
    expect(view.element.querySelector(`[data-file-delete="${ATT_PDF}"]`)).not.toBeNull();

    // Owner button opens task
    view.element.querySelector<HTMLButtonElement>(`[data-file-owner="${TSK}"]`)!.click();
    expect(openedTasks).toEqual([TSK]);

    // L3: Filter pill keeps exact same search <input> DOM node mounted
    const searchElBefore = view.element.querySelector("[data-files-search]");
    view.element.querySelector<HTMLButtonElement>('[data-files-type="pdf"]')!.click();
    await vi.waitFor(() => expect(urls.some((u) => u.includes("type=pdf"))).toBe(true));
    expect(view.element.querySelector("[data-files-search]")).toBe(searchElBefore);

    // M3: Opening preview and calling view.destroy() cleans up dialog in document.body
    view.element.querySelector<HTMLButtonElement>(`[data-file-preview="${ATT_PDF}"]`)!.click();
    await vi.waitFor(() => expect(document.querySelector("[data-attachment-preview-dialog]")).not.toBeNull());
    view.destroy();
    expect(document.querySelector("[data-attachment-preview-dialog]")).toBeNull();

    // Re-mount for M4 + M5 checks
    const view2 = renderProjectFilesView({
      i18n,
      workspaceId: WS,
      project: makeProject("admin"),
      onOpenTask: () => {},
      onOpenNote: () => {},
    });
    document.body.append(view2.element);
    await vi.waitFor(() => expect(view2.element.querySelectorAll("[data-file-id]")).toHaveLength(2));

    // Delete + Undo restore
    view2.element.querySelector<HTMLButtonElement>(`[data-file-delete="${ATT_PDF}"]`)!.click();
    await vi.waitFor(() => expect(view2.element.querySelector(`[data-files-undo="${ATT_PDF}"]`)).not.toBeNull());
    view2.element.querySelector<HTMLButtonElement>(`[data-files-undo="${ATT_PDF}"]`)!.click();
    await vi.waitFor(() => expect(view2.element.querySelector(`[data-files-undo="${ATT_PDF}"]`)).toBeNull());

    // M4: Switching to Deleted clears old items immediately before fetch resolves
    view2.element.querySelector<HTMLButtonElement>('[data-files-status="deleted"]')!.click();
    expect(view2.element.querySelectorAll("[data-file-id]")).toHaveLength(0);
    await vi.waitFor(() => expect(nextFetchResolver).not.toBeNull());

    // M5: Empty page with nextCursor still shows Load more button
    nextFetchResolver!(
      new Response(
        JSON.stringify({ contractVersion: 1, items: [], nextCursor: `2026-12-20T00:00:00.000Z|${ATT_IMG}` }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    await vi.waitFor(() => expect(view2.element.querySelector("[data-files-load-more]")).not.toBeNull());

    // Viewer mode hides Deleted status toggle and Delete buttons
    view2.setContext({ workspaceId: WS, project: makeProject("viewer") });
    expect(view2.element.querySelector('[data-files-status="deleted"]')?.closest<HTMLElement>(".prood-segmented-toggle")?.hidden).toBe(true);
    expect(view2.element.querySelectorAll("[data-file-delete]")).toHaveLength(0);

    view2.destroy();
  });

  it("resets loadingMore when delete invalidates an in-flight Load more request (Codex P2 #5028633538)", async () => {
    const i18n = createI18n({ locale: "en" });
    const items = [
      makeItem(ATT_IMG, "hero.png", "image/png", true, true),
      makeItem(ATT_PDF, "spec.pdf", "application/pdf", false, true),
    ];
    let resolveLoadMore!: (res: Response) => void;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "DELETE") {
        return new Response(
          JSON.stringify({ contractVersion: 1, attachmentId: ATT_PDF, version: 2, deletedAt: "2026-12-23T00:00:00.000Z" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("cursor=")) {
        return new Promise<Response>((resolve) => {
          resolveLoadMore = resolve;
        });
      }
      return new Response(
        JSON.stringify({ contractVersion: 1, items, nextCursor: `2026-12-20T00:00:00.000Z|${ATT_PDF}` }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const view = renderProjectFilesView({
      i18n,
      workspaceId: WS,
      project: makeProject("admin"),
      onOpenTask: () => {},
      onOpenNote: () => {},
    });
    document.body.append(view.element);
    await vi.waitFor(() => expect(view.element.querySelector("[data-files-load-more]")).not.toBeNull());

    // Start Load more (stays pending), then delete a visible item
    view.element.querySelector<HTMLButtonElement>("[data-files-load-more]")!.click();
    expect(view.element.querySelector<HTMLButtonElement>("[data-files-load-more]")!.disabled).toBe(true);
    view.element.querySelector<HTMLButtonElement>(`[data-file-delete="${ATT_PDF}"]`)!.click();

    await vi.waitFor(() => expect(view.element.querySelector("[data-files-undo]")).not.toBeNull());
    // Load more must NOT stay stuck disabled even before stale request settles
    expect(view.element.querySelector<HTMLButtonElement>("[data-files-load-more]")!.disabled).toBe(false);

    // Resolving the invalidated Load more request must not resurrect deleted item or lock the button
    resolveLoadMore(
      new Response(JSON.stringify({ contractVersion: 1, items: [items[1]!], nextCursor: null }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await Promise.resolve();
    expect(view.element.querySelector(`[data-file-id="${ATT_PDF}"]`)).toBeNull();
    expect(view.element.querySelector<HTMLButtonElement>("[data-files-load-more]")!.disabled).toBe(false);
    view.destroy();
  });

  it("reloads the current status filter when delete invalidates an in-flight status switch (Codex P2 #5028702690)", async () => {
    const i18n = createI18n({ locale: "en" });
    const activeItem = makeItem(ATT_IMG, "hero.png", "image/png", true, true);
    const deletedItem = makeItem(ATT_PDF, "old.pdf", "application/pdf", false, true);
    let resolveDelete!: (res: Response) => void;
    let resolveFirstDeletedLoad!: (res: Response) => void;
    let deletedFetchCount = 0;

    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "DELETE") {
        return new Promise<Response>((resolve) => {
          resolveDelete = resolve;
        });
      }
      if (url.includes("status=deleted")) {
        deletedFetchCount += 1;
        if (deletedFetchCount === 1) {
          return new Promise<Response>((resolve) => {
            resolveFirstDeletedLoad = resolve;
          });
        }
        return new Response(
          JSON.stringify({ contractVersion: 1, items: [deletedItem], nextCursor: null }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ contractVersion: 1, items: [activeItem], nextCursor: null }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const view = renderProjectFilesView({
      i18n,
      workspaceId: WS,
      project: makeProject("admin"),
      onOpenTask: () => {},
      onOpenNote: () => {},
    });
    document.body.append(view.element);
    await vi.waitFor(() =>
      expect(view.element.querySelector(`[data-file-delete="${ATT_IMG}"]`)).not.toBeNull(),
    );

    // Start DELETE on active item, then immediately switch to Deleted tab while DELETE is in flight.
    view.element.querySelector<HTMLButtonElement>(`[data-file-delete="${ATT_IMG}"]`)!.click();
    view.element.querySelector<HTMLButtonElement>('[data-files-status="deleted"]')!.click();
    expect(deletedFetchCount).toBe(1);

    // DELETE succeeds -> invalidates first Deleted request and must trigger a fresh Deleted reload.
    resolveDelete(
      new Response(
        JSON.stringify({ contractVersion: 1, attachmentId: ATT_IMG, version: 2, deletedAt: "2026-12-23T00:00:00.000Z" }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    await vi.waitFor(() => expect(deletedFetchCount).toBe(2));
    await vi.waitFor(() =>
      expect(view.element.querySelector(`[data-file-id="${ATT_PDF}"]`)).not.toBeNull(),
    );

    // Stale first Deleted response must not overwrite the fresh list.
    resolveFirstDeletedLoad(
      new Response(JSON.stringify({ contractVersion: 1, items: [], nextCursor: null }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await Promise.resolve();
    expect(view.element.querySelector(`[data-file-id="${ATT_PDF}"]`)).not.toBeNull();
    view.destroy();
  });
});
