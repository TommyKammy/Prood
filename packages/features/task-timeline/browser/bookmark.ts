import { mountBookmarkControls, type BookmarkOptions } from "@timelinekit/element/bookmark";

// This module and the SDK controls are loaded only on an explicit user action.
export function mountTaskBookmark(
  container: HTMLElement, options: Omit<BookmarkOptions, "store">, disable: () => void,
) {
  const { scope } = options;
  const url = `/api/v1/tasks/${encodeURIComponent(scope.subject.id)}/timeline/bookmark?` +
    new URLSearchParams({ workspaceId: scope.tenantId });

  async function request(signal: AbortSignal, body?: string) {
    const response = await fetch(url, { signal, ...(body && {
      method: "PUT", body, headers: { "Content-Type": "application/json" },
    }) });
    if (response.ok) return response.json();
    if (response.status === 501 && !signal.aborted) disable();
    if (response.status === 409) throw { code: "IDEMPOTENCY_CONFLICT" };
    if ([401, 403, 404].includes(response.status)) throw { code: "ACCESS_DENIED" };
    throw new Error("Bookmark request failed");
  }

  return mountBookmarkControls(container, {
    ...options,
    store: {
      read: ({ signal }) => request(signal),
      update: ({ signal, operationId, expectedRevision, target, accessVersion }) =>
        request(signal, JSON.stringify({ operationId, expectedRevision, target, accessVersion })),
    },
  });
}
