import type {
  NoteSummaryDto,
  ProjectOverviewDto,
  ProjectOverviewResourceInput,
} from "@prood/contracts";
import {
  isSafeExternalHttpUrl,
  MAX_OVERVIEW_RESOURCES,
  type NoteId,
  type ProjectId,
} from "@prood/domain";
import { el } from "../dom.js";
import { type OverviewEditor, type Translate, makeItemId, toResourceInputs } from "./shared.js";
import type { ResourcesDraft } from "./drafts.js";

export function renderResourcesCard(
  ov: ProjectOverviewDto,
  t: Translate,
  draft: ResourcesDraft,
  { saving, render, saveOverviewContent }: OverviewEditor,
  opts: {
    onOpenNote: (id: NoteId, projectId: ProjectId | null) => void;
    noteSearchQuery: string;
    availableNotes: readonly NoteSummaryDto[];
    searchNotes: (query: string) => void;
  },
): HTMLElement {
  const { noteSearchQuery, availableNotes, searchNotes } = opts;
  const card = el("section", {
    cls: "prood-overview-card",
    attrs: { "data-overview-section": "resources" },
  });
  card.append(
    el("h2", {
      cls: "prood-overview-card-title",
      text: t("overview.resourcesTitle"),
    }),
  );

  if (ov.resources.length === 0) {
    card.append(
      el("p", {
        cls: "prood-overview-muted",
        text: t("overview.resourcesEmpty"),
      }),
    );
  } else {
    const list = el("ul", {
      cls: "prood-overview-list",
      attrs: { "data-overview-resources-list": true },
    });
    for (const res of ov.resources) {
      const main = el("div", { cls: "prood-overview-row-main" });
      if (res.kind === "link" && res.url && isSafeExternalHttpUrl(res.url)) {
        main.append(
          el("a", {
            cls: "prood-overview-external-link",
            text: res.title,
            attrs: {
              href: res.url,
              target: "_blank",
              rel: "noopener noreferrer",
              "data-overview-resource-link": res.id,
            },
          }),
          el("span", {
            cls: "prood-overview-muted",
            text: t("overview.linkKindExternal"),
          }),
        );
      } else if (res.kind === "note" && res.noteId) {
        const nid = res.noteId;
        const npid = res.noteProjectId ?? null;
        main.append(
          el("button", {
            type: "button",
            cls: "prood-overview-link-btn",
            text: res.title,
            attrs: { "data-overview-resource-note": nid },
            on: { click: () => opts.onOpenNote(nid, npid) },
          }),
          el("span", {
            cls: "prood-overview-muted",
            text: t("overview.linkKindNote"),
          }),
        );
      }
      const row = el(
        "li",
        {
          cls: "prood-overview-row",
          attrs: { "data-overview-resource-id": res.id },
        },
        main,
      );
      if (ov.canManage) {
        row.append(
          el("button", {
            type: "button",
            cls: "prood-btn-secondary prood-btn-compact",
            text: t("overview.remove"),
            disabled: saving,
            on: {
              click: () => {
                const next = toResourceInputs(ov).filter(
                  (r) => r.id !== res.id,
                );
                void saveOverviewContent({ resources: next });
              },
            },
          }),
        );
      }
      list.append(row);
    }
    card.append(list);
  }

  if (ov.canManage && ov.resources.length < MAX_OVERVIEW_RESOURCES) {
    const titleInput = el("input", {
      type: "text",
      cls: "prood-input",
      val: draft.linkTitle,
      placeholder: t("overview.linkTitlePlaceholder"),
      attrs: { "data-overview-link-title": true },
      on: { input: () => { draft.linkTitle = titleInput.value; } },
    });
    const urlInput = el("input", {
      type: "url",
      cls: "prood-input",
      val: draft.linkUrl,
      placeholder: t("overview.linkUrlPlaceholder"),
      attrs: { "data-overview-link-url": true },
      on: { input: () => { draft.linkUrl = urlInput.value; draft.linkError = ""; } },
    });
    card.append(
      el(
        "div",
        { cls: "prood-overview-form-row" },
        titleInput,
        urlInput,
        el("button", {
          type: "button",
          cls: "prood-btn-secondary prood-btn-compact",
          text: t("overview.add"),
          disabled: saving,
          attrs: { "data-overview-link-add": true },
          on: {
            click: () => {
              const submittedTitle = draft.linkTitle;
              const submittedUrl = draft.linkUrl;
              const title = submittedTitle.trim();
              const url = submittedUrl.trim();
              if (!title || !isSafeExternalHttpUrl(url)) {
                draft.linkError = t("overview.linkInvalidUrl");
                render();
                return;
              }
              const next: ProjectOverviewResourceInput[] = [
                ...toResourceInputs(ov),
                {
                  id: makeItemId("res"),
                  kind: "link",
                  title,
                  url,
                  description: "",
                },
              ];
              void saveOverviewContent({ resources: next }, () => {
                if (draft.linkTitle === submittedTitle) draft.linkTitle = "";
                if (draft.linkUrl === submittedUrl) draft.linkUrl = "";
                draft.linkError = "";
              });
            },
          },
        }),
      ),
    );
    if (draft.linkError) {
      card.append(
        el("span", {
          cls: "prood-overview-muted",
          attrs: { role: "alert" },
          text: draft.linkError,
        }),
      );
    }

    const linkedNoteIds = new Set(
      ov.resources
        .filter((r) => r.kind === "note" && r.noteId)
        .map((r) => r.noteId!),
    );
    const linkableNotes = availableNotes.filter(
      (n) => !linkedNoteIds.has(n.id),
    );
    const noteSearchInput = el("input", {
      type: "search",
      cls: "prood-input",
      val: noteSearchQuery,
      placeholder: t("overview.noteSearchPlaceholder"),
      attrs: {
        "data-overview-note-search": true,
        "aria-label": t("overview.noteSearchPlaceholder"),
      },
      on: {
        input: () => searchNotes(noteSearchInput.value),
      },
    });
    card.append(
      el("div", { cls: "prood-overview-form-row" }, noteSearchInput),
    );
    if (linkableNotes.length > 0) {
      const noteSelect = el(
        "select",
        {
          cls: "prood-select",
          attrs: { "data-overview-note-picker": true },
          on: { change: () => { draft.selectedNoteId = noteSelect.value; } },
        },
        el("option", {
          val: "",
          selected: draft.selectedNoteId === "",
          text: t("overview.notePickerPlaceholder"),
        }),
        ...linkableNotes.map((n) =>
          el("option", {
            val: n.id,
            selected: draft.selectedNoteId === n.id,
            text: n.title,
          }),
        ),
      );
      card.append(
        el(
          "div",
          { cls: "prood-overview-form-row" },
          noteSelect,
          el("button", {
            type: "button",
            cls: "prood-btn-secondary prood-btn-compact",
            text: t("overview.linkNoteButton"),
            disabled: saving,
            attrs: { "data-overview-note-add": true },
            on: {
              click: () => {
                const submittedNoteId = draft.selectedNoteId;
                const chosen = linkableNotes.find(
                  (n) => n.id === submittedNoteId,
                );
                if (!chosen) return;
                const next: ProjectOverviewResourceInput[] = [
                  ...toResourceInputs(ov),
                  {
                    id: makeItemId("res"),
                    kind: "note",
                    title: chosen.title,
                    noteId: chosen.id,
                    description: "",
                  },
                ];
                void saveOverviewContent({ resources: next }, () => {
                  if (draft.selectedNoteId === submittedNoteId) draft.selectedNoteId = "";
                });
              },
            },
          }),
        ),
      );
    }
  }

  if (ov.recentNotes.length > 0) {
    card.append(
      el("h3", {
        cls: "prood-overview-subgroup-title",
        text: t("overview.recentNotesTitle"),
      }),
      el(
        "ul",
        {
          cls: "prood-overview-list",
          attrs: { "data-overview-recent-notes": true },
        },
        ...ov.recentNotes.slice(0, 5).map((note) =>
          el(
            "li",
            { cls: "prood-overview-row" },
            el("button", {
              type: "button",
              cls: "prood-overview-link-btn",
              text: note.title,
              on: {
                click: () => opts.onOpenNote(note.id, note.projectId),
              },
            }),
          ),
        ),
      ),
    );
  }
  return card;
}
