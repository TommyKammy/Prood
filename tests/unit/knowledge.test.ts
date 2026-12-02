import { describe, expect, it } from "vitest";
import { createDoc, docToJSON, type Doc } from "@nobita/core";
import {
  computeNewMediaRefs,
  extractNoteSearchText,
  parseAndNormalizeNoteDoc,
  sanitizeDocForViewer,
} from "@prood/feature-knowledge/server";
import {
  buildAttachmentProxyPath,
  RESTRICTED_PAGE_PLACEHOLDER,
  type AttachmentId,
} from "@prood/domain";
import { mapOutboxEventToRetraced } from "@prood/integration-retraced";
import type { OutboxEventRecord } from "@prood/application";

const ATT_IMG = "att_01j9z8y7x6w5v4t3s2r1q0p9n8" as AttachmentId;
const ATT_PDF = "att_01j9z8y7x6w5v4t3s2r1q0p9n9" as AttachmentId;
const IMG_PATH = buildAttachmentProxyPath(ATT_IMG);
const PDF_PATH = buildAttachmentProxyPath(ATT_PDF);

describe("PR 18 Knowledge doc-policy (ADR-0004 §3.1, §5.1, §5.2)", () => {
  it("enforces size limit, rejects all non-proxy media URLs with 422, and normalizes missing DatabaseFile.id", () => {
    // 1. Oversized document -> 413
    const huge = JSON.stringify(createDoc({ title: "Big", blocks: [{ id: "b1", type: "paragraph", text: [{ text: "x".repeat(4000) }], props: {}, children: [] }] }));
    const tooLarge = parseAndNormalizeNoteDoc(huge, { maxBytes: 1024 });
    expect(tooLarge.ok).toBe(false);
    if (!tooLarge.ok) {
      expect(tooLarge.status).toBe(413);
      expect(tooLarge.code).toBe("PAYLOAD_TOO_LARGE");
    }

    // 2. External image URL in image block -> 422
    const extImgDoc = JSON.stringify({
      version: 1,
      id: "doc_1",
      title: "External",
      blocks: [
        { id: "b_img", type: "image", text: [], props: { src: "https://evil.example/track.png" }, children: [] },
      ],
    });
    const extRes = parseAndNormalizeNoteDoc(extImgDoc);
    expect(extRes.ok).toBe(false);
    if (!extRes.ok) {
      expect(extRes.status).toBe(422);
      expect(extRes.code).toBe("INVALID_NOTE_MEDIA_REFERENCE");
    }

    // 3. data: URI in database image cell & external URL in people.avatarUrl -> 422
    const dbDataUri = JSON.stringify({
      version: 1,
      id: "doc_2",
      title: "DB Media",
      blocks: [
        {
          id: "b_db",
          type: "database",
          text: [],
          props: {
            database: {
              variant: "database",
              columns: [{ id: "c_img", name: "Cover", type: "image" }],
              rows: [{ id: "r1", cells: { c_img: { text: "data:image/png;base64,AAAA" } } }],
            },
          },
          children: [],
        },
      ],
    });
    const dbImgRes = parseAndNormalizeNoteDoc(dbDataUri);
    expect(dbImgRes.ok).toBe(false);
    if (!dbImgRes.ok) expect(dbImgRes.status).toBe(422);

    const dbAvatarExt = JSON.stringify({
      version: 1,
      id: "doc_3",
      title: "Avatar",
      blocks: [
        {
          id: "b_db",
          type: "database",
          text: [],
          props: {
            database: {
              variant: "database",
              columns: [{ id: "c_ppl", name: "Owner", type: "people" }],
              rows: [
                {
                  id: "r1",
                  cells: {
                    c_ppl: {
                      people: [{ id: "p1", label: "Alice", avatarUrl: "https://evil.example/a.png" }],
                    },
                  },
                },
              ],
            },
          },
          children: [],
        },
      ],
    });
    const avatarRes = parseAndNormalizeNoteDoc(dbAvatarExt);
    expect(avatarRes.ok).toBe(false);
    if (!avatarRes.ok) expect(avatarRes.status).toBe(422);

    // 4. Missing DatabaseFile.id is assigned a stable server ID and flagged forceValidate=true
    const missingIdDoc = JSON.stringify({
      version: 1,
      id: "doc_4",
      title: "Files",
      blocks: [
        {
          id: "b_db",
          type: "database",
          text: [],
          props: {
            database: {
              variant: "database",
              columns: [{ id: "c_files", name: "Files", type: "files" }],
              rows: [
                {
                  id: "r1",
                  cells: {
                    c_files: {
                      files: [{ name: "spec.pdf", url: PDF_PATH }],
                    },
                  },
                },
              ],
            },
          },
          children: [],
        },
      ],
    });
    const normalized = parseAndNormalizeNoteDoc(missingIdDoc, {
      generateFileId: () => "f_stable_001",
    });
    expect(normalized.ok).toBe(true);
    if (!normalized.ok) throw new Error("expected ok");
    expect(normalized.mediaRefs).toEqual([
      {
        slotKey: "db:b_db:row:r1:col:c_files:file:f_stable_001",
        usageKind: "file",
        attachmentId: ATT_PDF,
        rawUrl: PDF_PATH,
        forceValidate: true,
      },
    ]);
    expect(normalized.canonicalJson).toContain("f_stable_001");

    // 5. Differential tuple comparison: reusing PDF in image block or duplicating to new slot is flagged as new;
    //    unchanged tuple across body edit is NOT flagged.
    const nextWithImageReuse = computeNewMediaRefs(
      [
        {
          slotKey: "db:b_db:row:r1:col:c_files:file:f_stable_001",
          usageKind: "file",
          attachmentId: ATT_PDF,
          rawUrl: PDF_PATH,
          forceValidate: false,
        },
        {
          slotKey: "block:b_img2:image",
          usageKind: "image",
          attachmentId: ATT_PDF,
          rawUrl: PDF_PATH,
          forceValidate: false,
        },
      ],
      [
        {
          slotKey: "db:b_db:row:r1:col:c_files:file:f_stable_001",
          usageKind: "file",
          attachmentId: ATT_PDF,
          rawUrl: PDF_PATH,
          forceValidate: false,
        },
      ],
    );
    expect(nextWithImageReuse).toHaveLength(1);
    expect(nextWithImageReuse[0]!.slotKey).toBe("block:b_img2:image");
    expect(nextWithImageReuse[0]!.usageKind).toBe("image");
  });

  it("sanitizes all 6 page/relation locations (including regenerating TableCell/DatabaseCell text and row.page.content) and excludes page titles & cross-page relation labels from searchText", () => {
    const doc: Doc = {
      version: 1,
      id: "doc_sec",
      title: "Shared Meeting Note",
      blocks: [
        {
          id: "b_p",
          type: "paragraph",
          text: [
            { text: "See " },
            {
              text: "TOP_SECRET_TASK",
              marks: { page: { id: "tsk_secret", title: "TOP_SECRET_TASK" } },
            },
            { text: " and " },
            {
              text: "Public Old Title",
              marks: { page: { id: "not_public", title: "Public Old Title" } },
            },
          ],
          props: {},
          children: [],
        },
        {
          id: "b_page",
          type: "page",
          text: [],
          props: {
            pageId: "not_secret",
            pageTitle: "TOP_SECRET_PAGE_BLOCK",
            pageIcon: "🔒",
          },
          children: [],
        },
        {
          id: "b_tbl",
          type: "table",
          text: [],
          props: {
            table: {
              columns: [{ id: "tc1" }],
              rows: [
                {
                  id: "tr1",
                  cells: {
                    tc1: {
                      text: "Ref: TOP_SECRET_TABLE_CELL",
                      runs: [
                        { text: "Ref: " },
                        {
                          text: "TOP_SECRET_TABLE_CELL",
                          marks: { page: { id: "not_secret", title: "TOP_SECRET_TABLE_CELL" } },
                        },
                      ],
                    },
                  },
                },
              ],
            },
          },
          children: [],
        },
        {
          id: "b_db",
          type: "database",
          text: [],
          props: {
            database: {
              variant: "database",
              title: "Tracker",
              columns: [
                { id: "c_txt", name: "Notes", type: "text" },
                {
                  id: "c_rel_ext",
                  name: "CrossPageRel",
                  type: "relation",
                  relation: { databaseId: "db_ext", pageId: "not_secret" },
                },
                {
                  id: "c_rel_local",
                  name: "SamePageRel",
                  type: "relation",
                  relation: { databaseId: "db_local" },
                },
              ],
              rows: [
                {
                  id: "dr1",
                  cells: {
                    c_txt: {
                      text: "DB: TOP_SECRET_DB_CELL",
                      runs: [
                        { text: "DB: " },
                        {
                          text: "TOP_SECRET_DB_CELL",
                          marks: { page: { id: "tsk_secret", title: "TOP_SECRET_DB_CELL" } },
                        },
                      ],
                    },
                    c_rel_ext: {
                      relations: [{ rowId: "er1", label: "TOP_SECRET_REL_LABEL" }],
                    },
                    c_rel_local: {
                      relations: [{ rowId: "lr1", label: "Visible Local Label" }],
                    },
                  },
                  page: {
                    content: [
                      { text: "Detail prose " },
                      {
                        text: "TOP_SECRET_ROW_DETAIL",
                        marks: { page: { id: "not_secret", title: "TOP_SECRET_ROW_DETAIL" } },
                      },
                    ],
                  },
                },
              ],
            },
          },
          children: [],
        },
        {
          id: "b_img",
          type: "image",
          text: [],
          props: { src: IMG_PATH, caption: "Architecture diagram" },
          children: [],
        },
      ],
    };

    // 1. ADR-0004 §5.2: Shared searchText unconditionally excludes ALL page ref titles & cross-page relation labels
    const searchText = extractNoteSearchText(doc);
    expect(searchText).toContain("See");
    expect(searchText).toContain("Ref:");
    expect(searchText).toContain("Detail prose");
    expect(searchText).toContain("Visible Local Label");
    expect(searchText).toContain("Architecture diagram");
    expect(searchText).not.toContain("TOP_SECRET_TASK");
    expect(searchText).not.toContain("Public Old Title");
    expect(searchText).not.toContain("TOP_SECRET_PAGE_BLOCK");
    expect(searchText).not.toContain("TOP_SECRET_TABLE_CELL");
    expect(searchText).not.toContain("TOP_SECRET_DB_CELL");
    expect(searchText).not.toContain("TOP_SECRET_REL_LABEL");
    expect(searchText).not.toContain("TOP_SECRET_ROW_DETAIL");

    // 2. ADR-0004 §5.1: Sanitization for viewer who can ONLY read `not_public`
    const authorized = new Map([
      [
        "not_public",
        { id: "not_public", title: "Public Live Title", icon: "📘", kind: "note" as const },
      ],
    ]);
    const sanitized = sanitizeDocForViewer(doc, authorized);
    const rawJson = docToJSON(sanitized);

    // Zero leakage anywhere in the raw serialized JSON
    expect(rawJson).not.toContain("TOP_SECRET_TASK");
    expect(rawJson).not.toContain("TOP_SECRET_PAGE_BLOCK");
    expect(rawJson).not.toContain("TOP_SECRET_TABLE_CELL");
    expect(rawJson).not.toContain("TOP_SECRET_DB_CELL");
    expect(rawJson).not.toContain("TOP_SECRET_REL_LABEL");
    expect(rawJson).not.toContain("TOP_SECRET_ROW_DETAIL");
    expect(rawJson).not.toContain("Public Old Title");
    expect(rawJson).toContain("Public Live Title");

    // TableCell & DatabaseCell plain text MUST be regenerated from sanitized runs
    const tableBlock = sanitized.blocks.find((b) => b.id === "b_tbl")!;
    expect(tableBlock.props.table!.rows[0]!.cells.tc1!.text).toBe(
      `Ref: ${RESTRICTED_PAGE_PLACEHOLDER}`,
    );
    const dbBlock = sanitized.blocks.find((b) => b.id === "b_db")!;
    expect(dbBlock.props.database!.rows[0]!.cells.c_txt!.text).toBe(
      `DB: ${RESTRICTED_PAGE_PLACEHOLDER}`,
    );
    expect(dbBlock.props.database!.rows[0]!.cells.c_rel_ext!.relations![0]!.label).toBe(
      RESTRICTED_PAGE_PLACEHOLDER,
    );
    expect(dbBlock.props.database!.rows[0]!.page!.content[1]!.text).toBe(
      RESTRICTED_PAGE_PLACEHOLDER,
    );
    // Page block icon cleared on restricted
    const pageBlock = sanitized.blocks.find((b) => b.id === "b_page")!;
    expect(pageBlock.props.pageTitle).toBe(RESTRICTED_PAGE_PLACEHOLDER);
    expect(pageBlock.props.pageIcon).toBeUndefined();
  });

  it("maps note audit actions to deterministic Retraced CRUD classifications", () => {
    const base: OutboxEventRecord = {
      id: "out_01j9z8y7x6w5v4t3s2r1q0p9n8",
      eventId: "evt_01j9z8y7x6w5v4t3s2r1q0p9n8",
      schemaVersion: 1,
      workspaceId: "wks_01j9z8y7x6w5v4t3s2r1q0p9n8",
      projectId: "prj_01j9z8y7x6w5v4t3s2r1q0p9n8",
      eventType: "note.created",
      action: "note.create",
      outcome: "succeeded",
      actorUserId: "usr_01j9z8y7x6w5v4t3s2r1q0p9n8",
      actorType: "user",
      channel: "web",
      targetType: "note",
      targetId: "not_01j9z8y7x6w5v4t3s2r1q0p9n8",
      reasonCode: null,
      payload: {
        workspaceId: "wks_01j9z8y7x6w5v4t3s2r1q0p9n8",
        projectId: "prj_01j9z8y7x6w5v4t3s2r1q0p9n8",
      },
      occurredAt: "2026-12-02T00:00:00.000Z",
      deliveryStatus: "pending",
      attempts: 0,
      leaseOwner: null,
      leaseExpiresAt: null,
      nextAttemptAt: "2026-12-02T00:00:00.000Z",
      deliveredAt: null,
      lastError: null,
      createdAt: "2026-12-02T00:00:00.000Z",
    };

    expect(mapOutboxEventToRetraced(base).crud).toBe("c");
    expect(mapOutboxEventToRetraced({ ...base, eventType: "note.updated", action: "note.update" }).crud).toBe("u");
    expect(mapOutboxEventToRetraced({ ...base, eventType: "note.restored", action: "note.restore" }).crud).toBe("u");
    expect(mapOutboxEventToRetraced({ ...base, eventType: "note.deleted", action: "note.delete" }).crud).toBe("d");
  });
});
