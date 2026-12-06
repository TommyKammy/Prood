import type { Hono, MiddlewareHandler } from "hono";
import type {
  AuthPort,
  createRealtimeUseCases,
  ParsedRealtimeCursor,
  RealtimeHub,
} from "@prood/application";
import {
  CONTRACT_VERSION,
  type RealtimeChangeEventDto,
} from "@prood/contracts";
import { isValidEntityId, type ProjectId } from "@prood/domain";
import type { RealtimeAppOptions } from "../app.js";
import {
  errorBody,
  type AppEnv,
  type createActorResolver,
} from "../middleware.js";

export interface RealtimeRouteDeps {
  auth: AuthPort;
  realtimeUseCases: ReturnType<typeof createRealtimeUseCases> | null;
  realtimeHub?: RealtimeHub;
  realtime?: RealtimeAppOptions;
  requireSessionWithCore: MiddlewareHandler<AppEnv>;
  resolveActorOrRespond: ReturnType<typeof createActorResolver>;
}

export function registerRealtimeRoutes(
  app: Hono<AppEnv>,
  deps: RealtimeRouteDeps,
): void {
  const { auth, realtimeUseCases, requireSessionWithCore, resolveActorOrRespond } =
    deps;

  app.get(
    "/api/v1/workspaces/:workspaceId/events",
    requireSessionWithCore,
    async (c) => {
      if (!realtimeUseCases) {
        return c.json(errorBody("INTERNAL_ERROR", "error.generic"), 500);
      }

      const workspaceId = c.req.param("workspaceId");
      if (!isValidEntityId("wks", workspaceId)) {
        return c.json(errorBody("FORBIDDEN", "error.forbidden"), 403);
      }

      const rawProjectId = c.req.query("projectId");
      let projectId: ProjectId | null = null;
      if (rawProjectId !== undefined && rawProjectId !== "") {
        if (!isValidEntityId("prj", rawProjectId)) {
          return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
        }
        projectId = rawProjectId;
      }

      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }

      const requestedCursor =
        c.req.header("last-event-id")?.trim() ||
        c.req.query("cursor")?.trim() ||
        null;
      const open = await realtimeUseCases.openSubscription(
        actorResult.actor,
        workspaceId,
        {
          projectId,
          cursor: requestedCursor,
        },
      );
      if (!open.ok) {
        return c.json(errorBody(open.code, open.messageKey), open.status);
      }

      const authHeaders = new Headers(c.req.raw.headers);
      const sessionCacheTtlMs = Math.max(
        0,
        Math.trunc(deps.realtime?.sessionCacheTtlMs ?? 1000),
      );
      const pollIntervalMs = Math.max(
        25,
        Math.trunc(deps.realtime?.pollIntervalMs ?? 250),
      );
      const heartbeatIntervalMs = Math.max(
        500,
        Math.trunc(deps.realtime?.heartbeatIntervalMs ?? 15_000),
      );
      const retryMs = Math.max(250, Math.trunc(deps.realtime?.retryMs ?? 1_500));
      const maxBufferedBytes = Math.max(
        64,
        Math.trunc(deps.realtime?.maxBufferedBytes ?? 65_536),
      );
      const maxBackpressureMs = Math.max(
        50,
        Math.trunc(deps.realtime?.maxBackpressureMs ?? 30_000),
      );

      const abortSignals = [c.req.raw.signal];
      if (deps.realtime?.shutdownSignal) {
        abortSignals.push(deps.realtime.shutdownSignal);
      }
      const streamSignal =
        abortSignals.length === 1
          ? abortSignals[0]!
          : AbortSignal.any(abortSignals);

      const encoder = new TextEncoder();
      let currentCursor = open.parsedCursor;
      let closed = false;
      let pumping = false;
      let dirty = false;
      let pausedForBackpressure = false;
      let bufferedExpansion: {
        items: RealtimeChangeEventDto[];
        finalCursor: ParsedRealtimeCursor;
        finalCursorEncoded: string;
        offset: number;
      } | null = null;
      let streamController: ReadableStreamDefaultController<Uint8Array> | null =
        null;
      let cachedSession: Awaited<ReturnType<AuthPort["getSession"]>> = null;
      let cachedSessionAtMs = 0;
      let pollTimer: ReturnType<typeof setTimeout> | undefined;
      let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
      let backpressureTimer: ReturnType<typeof setTimeout> | undefined;
      let unsubscribeHub: (() => void) | undefined;
      let onAbort: (() => void) | undefined;
      let schedulePollFn: (() => void) | undefined;
      let drainPendingFn: (() => Promise<void>) | undefined;
      let cleanupFn: (() => void) | undefined;

      const isBackpressured = (): boolean =>
        streamController !== null &&
        streamController.desiredSize !== null &&
        streamController.desiredSize <= 0;

      const clearBackpressureTimeout = () => {
        if (backpressureTimer !== undefined) {
          clearTimeout(backpressureTimer);
          backpressureTimer = undefined;
        }
      };

      const armBackpressureTimeout = () => {
        if (closed || streamSignal.aborted || backpressureTimer !== undefined) {
          return;
        }
        backpressureTimer = setTimeout(() => {
          backpressureTimer = undefined;
          if (!closed && isBackpressured()) {
            cleanupFn?.();
          }
        }, maxBackpressureMs);
      };

      const stream = new ReadableStream<Uint8Array>(
        {
          start(controller) {
            streamController = controller;
            const cleanup = () => {
              if (closed) {
                return;
              }
              closed = true;
              if (pollTimer !== undefined) {
                clearTimeout(pollTimer);
                pollTimer = undefined;
              }
              if (heartbeatTimer !== undefined) {
                clearInterval(heartbeatTimer);
                heartbeatTimer = undefined;
              }
              clearBackpressureTimeout();
              bufferedExpansion = null;
              unsubscribeHub?.();
              unsubscribeHub = undefined;
              if (onAbort) {
                streamSignal.removeEventListener("abort", onAbort);
                onAbort = undefined;
              }
              try {
                controller.close();
              } catch {
                // Stream controller may already be closed
              }
            };
            cleanupFn = cleanup;

            const enqueueFrame = (frame: string): boolean => {
              if (closed || streamSignal.aborted) {
                cleanup();
                return false;
              }
              try {
                controller.enqueue(encoder.encode(frame));
                if (isBackpressured()) {
                  pausedForBackpressure = true;
                  armBackpressureTimeout();
                }
                return true;
              } catch {
                cleanup();
                return false;
              }
            };

            const enqueueSseEvent = (
              eventName: string,
              data: unknown,
              id?: string,
            ): boolean => {
              const lines: string[] = [];
              if (id !== undefined) {
                lines.push(`id: ${id}`);
              }
              lines.push(`event: ${eventName}`);
              lines.push(`data: ${JSON.stringify(data)}`);
              return enqueueFrame(`${lines.join("\n")}\n\n`);
            };

            const emitRevokedAndClose = () => {
              enqueueSseEvent("revoked", {
                contractVersion: CONTRACT_VERSION,
                type: "revoked",
                workspaceId,
                projectId,
              });
              cleanup();
            };

            const schedulePollTimer = () => {
              if (
                closed ||
                streamSignal.aborted ||
                pausedForBackpressure ||
                isBackpressured()
              ) {
                return;
              }
              if (pollTimer !== undefined) {
                clearTimeout(pollTimer);
              }
              pollTimer = setTimeout(() => {
                pollTimer = undefined;
                void drainPending();
              }, pollIntervalMs);
            };
            schedulePollFn = schedulePollTimer;

            const revalidateSession = async (): Promise<boolean> => {
              const nowMs = Date.now();
              if (
                cachedSession !== null &&
                sessionCacheTtlMs > 0 &&
                nowMs - cachedSessionAtMs < sessionCacheTtlMs
              ) {
                return true;
              }
              const liveSession = await auth.getSession(authHeaders);
              cachedSession = liveSession;
              cachedSessionAtMs = nowMs;
              return liveSession !== null;
            };

            const drainPending = async () => {
              if (closed || streamSignal.aborted) {
                cleanup();
                return;
              }
              if (isBackpressured()) {
                pausedForBackpressure = true;
                dirty = true;
                armBackpressureTimeout();
                return;
              }
              if (pumping) {
                dirty = true;
                return;
              }
              pumping = true;
              try {
                do {
                  dirty = false;
                  if (closed || streamSignal.aborted) {
                    cleanup();
                    return;
                  }
                  if (isBackpressured()) {
                    pausedForBackpressure = true;
                    dirty = true;
                    armBackpressureTimeout();
                    return;
                  }
                  if (!(await revalidateSession())) {
                    bufferedExpansion = null;
                    emitRevokedAndClose();
                    return;
                  }
                  if (bufferedExpansion !== null) {
                    const checked =
                      await realtimeUseCases.filterAuthorizedExpansionItems(
                        actorResult.actor,
                        workspaceId,
                        bufferedExpansion.items.slice(bufferedExpansion.offset),
                        { projectId },
                      );
                    if (closed || streamSignal.aborted) {
                      cleanup();
                      return;
                    }
                    if (checked.status === "revoked") {
                      bufferedExpansion = null;
                      emitRevokedAndClose();
                      return;
                    }
                    if (checked.items.length > 0) {
                      checked.items[checked.items.length - 1] = {
                        ...checked.items[checked.items.length - 1]!,
                        cursor: bufferedExpansion.finalCursorEncoded,
                      };
                    }
                    bufferedExpansion.items = checked.items;
                    bufferedExpansion.offset = 0;

                    let pausedMidExpansion = false;
                    while (bufferedExpansion.offset < bufferedExpansion.items.length) {
                      if (bufferedExpansion.offset > 0 && isBackpressured()) {
                        pausedForBackpressure = true;
                        dirty = true;
                        armBackpressureTimeout();
                        pausedMidExpansion = true;
                        break;
                      }
                      const item = bufferedExpansion.items[bufferedExpansion.offset]!;
                      if (!enqueueSseEvent("change", item, item.cursor)) {
                        return;
                      }
                      bufferedExpansion.offset += 1;
                    }
                    if (pausedMidExpansion) {
                      return;
                    }
                    currentCursor = bufferedExpansion.finalCursor;
                    bufferedExpansion = null;
                    dirty = true;
                    if (isBackpressured()) {
                      pausedForBackpressure = true;
                      armBackpressureTimeout();
                      return;
                    }
                    continue;
                  }
                  const polled = await realtimeUseCases.pollSubscription(
                    actorResult.actor,
                    workspaceId,
                    currentCursor,
                    { projectId },
                  );
                  if (closed || streamSignal.aborted) {
                    cleanup();
                    return;
                  }
                  if (polled.status === "revoked") {
                    emitRevokedAndClose();
                    return;
                  }
                  if (polled.status === "resync") {
                    currentCursor = polled.parsedCursor;
                    if (
                      !enqueueSseEvent(
                        "resync",
                        {
                          contractVersion: CONTRACT_VERSION,
                          type: "resync",
                          workspaceId,
                          projectId,
                          reason: polled.reason,
                          cursor: polled.cursor,
                        },
                        polled.cursor,
                      )
                    ) {
                      return;
                    }
                    if (isBackpressured()) {
                      pausedForBackpressure = true;
                      armBackpressureTimeout();
                      return;
                    }
                    continue;
                  }

                  let pausedMidBatch = false;
                  for (let i = 0; i < polled.items.length; i++) {
                    if (i > 0 && isBackpressured()) {
                      const pausedEventId = polled.items[i]!.eventId;
                      if (pausedEventId === polled.items[i - 1]!.eventId) {
                        let endIdx = i;
                        while (
                          endIdx + 1 < polled.items.length &&
                          polled.items[endIdx + 1]!.eventId === pausedEventId
                        ) {
                          endIdx += 1;
                        }
                        bufferedExpansion = {
                          items: polled.items.slice(i, endIdx + 1),
                          finalCursor: polled.itemCursors[endIdx]!,
                          finalCursorEncoded: polled.items[endIdx]!.cursor,
                          offset: 0,
                        };
                      } else {
                        currentCursor = polled.itemCursors[i - 1]!;
                      }
                      pausedForBackpressure = true;
                      dirty = true;
                      armBackpressureTimeout();
                      pausedMidBatch = true;
                      break;
                    }
                    const item = polled.items[i]!;
                    if (!enqueueSseEvent("change", item, item.cursor)) {
                      return;
                    }
                  }
                  if (pausedMidBatch) {
                    return;
                  }
                  currentCursor = polled.nextCursor;
                  if (polled.hasMore) {
                    dirty = true;
                    if (isBackpressured()) {
                      pausedForBackpressure = true;
                      armBackpressureTimeout();
                      return;
                    }
                  }
                } while (dirty && !closed && !streamSignal.aborted);
              } catch {
                cleanup();
                return;
              } finally {
                pumping = false;
                if (!closed && !streamSignal.aborted) {
                  if (pausedForBackpressure || isBackpressured()) {
                    pausedForBackpressure = true;
                    armBackpressureTimeout();
                  } else {
                    clearBackpressureTimeout();
                    if (dirty) {
                      void drainPending();
                    } else {
                      schedulePollTimer();
                    }
                  }
                }
              }
            };
            drainPendingFn = drainPending;

            onAbort = () => cleanup();
            streamSignal.addEventListener("abort", onAbort, { once: true });
            if (streamSignal.aborted) {
              cleanup();
              return;
            }

            if (!enqueueFrame(`retry: ${retryMs}\n\n`)) {
              return;
            }
            if (open.mode === "resync") {
              if (
                !enqueueSseEvent(
                  "resync",
                  {
                    contractVersion: CONTRACT_VERSION,
                    type: "resync",
                    workspaceId,
                    projectId,
                    reason: open.reason,
                    cursor: open.cursor,
                  },
                  open.cursor,
                )
              ) {
                return;
              }
            } else {
              if (
                !enqueueSseEvent(
                  "ready",
                  {
                    contractVersion: CONTRACT_VERSION,
                    type: "ready",
                    workspaceId,
                    projectId,
                    cursor: open.cursor,
                  },
                  open.cursor,
                )
              ) {
                return;
              }
            }

            unsubscribeHub = deps.realtimeHub?.subscribe(workspaceId, () => {
              // Keep the short-lived session cache intact across task fan-out
              // bursts; membership removal and user disable are still enforced
              // immediately inside `pollSubscription` on every wake.
              if (isBackpressured()) {
                pausedForBackpressure = true;
                dirty = true;
                armBackpressureTimeout();
                return;
              }
              if (pollTimer !== undefined) {
                clearTimeout(pollTimer);
                pollTimer = undefined;
              }
              void drainPending();
            });

            heartbeatTimer = setInterval(() => {
              if (isBackpressured()) {
                pausedForBackpressure = true;
                armBackpressureTimeout();
                return;
              }
              enqueueFrame(": keepalive\n\n");
            }, heartbeatIntervalMs);

            if (!closed && !streamSignal.aborted) {
              if (isBackpressured()) {
                pausedForBackpressure = true;
                if (open.mode === "resume") {
                  dirty = true;
                }
                armBackpressureTimeout();
              } else if (open.mode === "resume") {
                void drainPending();
              } else {
                schedulePollTimer();
              }
            }
          },

          pull() {
            if (closed || streamSignal.aborted) {
              return;
            }
            if (!isBackpressured()) {
              clearBackpressureTimeout();
              if (pausedForBackpressure) {
                pausedForBackpressure = false;
                void drainPendingFn?.();
              } else {
                schedulePollFn?.();
              }
            }
          },

          cancel() {
            closed = true;
            if (pollTimer !== undefined) {
              clearTimeout(pollTimer);
              pollTimer = undefined;
            }
            if (heartbeatTimer !== undefined) {
              clearInterval(heartbeatTimer);
              heartbeatTimer = undefined;
            }
            clearBackpressureTimeout();
            unsubscribeHub?.();
            unsubscribeHub = undefined;
            if (onAbort) {
              streamSignal.removeEventListener("abort", onAbort);
              onAbort = undefined;
            }
          },
        },
        {
          highWaterMark: maxBufferedBytes,
          size(chunk) {
            return chunk.byteLength;
          },
        },
      );

      return new Response(stream, {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-store, no-transform",
          "X-Accel-Buffering": "no",
        },
      });
    },
  );
}
