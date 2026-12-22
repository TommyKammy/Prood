import {
  isValidInboxCategoryFilter,
  TASK_DUE_QUICK_FILTERS,
  type InboxCategoryFilter,
} from "@prood/domain";
import type { InboxFilter, MyTasksState } from "../workbench-view.js";
import type { ShellView } from "../shell-views.js";

export type HomeFilter = "today" | "overdue" | "unread" | "approvals" | "completedWeek" | "saved";
const storageKey = (user: string, workspace: string) => "prood:my-tasks:" + user + ":" + workspace;
const params = ["myDue", "myCompletion", "myGroup", "mySort"] as const;

function parseState(query: URLSearchParams): MyTasksState {
  const completion = query.get("myCompletion");
  const group = query.get("myGroup");
  const sort = query.get("mySort");
  return {
    due: TASK_DUE_QUICK_FILTERS.find(value => value === query.get("myDue")) ?? "",
    completion: completion === "completed" || completion === "completedWeek" || completion === "all" ? completion : "incomplete",
    group: group === "personal" || group === "calendar" || group === "project" || group === "none" ? group : "due",
    sort: sort === "manual" || sort === "title" || sort === "priority" ? sort : "due",
  };
}

function writeState(query: URLSearchParams, state: MyTasksState) {
  query.set("myDue", state.due || "all");
  query.set("myCompletion", state.completion);
  query.set("myGroup", state.group);
  query.set("mySort", state.sort);
}

// Personal list filters and project filters have different defaults and lifetimes.
// Explicit routes (including Home shortcuts) never replace the saved preference.
export class PersonalViews {
  myTasks = parseState(new URLSearchParams());
  inbox: InboxFilter = "all";
  inboxCategory: InboxCategoryFilter = "all";
  private key = "";

  enter(user: string, workspace: string, query: URLSearchParams, shortcut?: HomeFilter) {
    this.key = storageKey(user, workspace);
    const inbox = query.get("inboxFilter");
    this.inbox = shortcut === "saved" ? "saved" : shortcut === "unread" ? "unread"
      : shortcut === "approvals" ? "approvals"
      : inbox === "saved" || inbox === "unread" || inbox === "approvals" || inbox === "archived" ? inbox : "all";
    const category = query.get("inboxCategory");
    this.inboxCategory = isValidInboxCategoryFilter(category) ? category : "all";
    if (params.some(name => query.has(name))) {
      this.myTasks = parseState(query);
      return;
    }
    let saved = "";
    try { saved = localStorage.getItem(this.key) ?? ""; } catch { /* Storage may be disabled. */ }
    this.myTasks = parseState(new URLSearchParams(saved));
    if (shortcut === "completedWeek") {
      this.myTasks = { due: "", group: "none", completion: shortcut, sort: "due" };
    } else if (shortcut === "today" || shortcut === "overdue") {
      this.myTasks = { ...this.myTasks, due: shortcut, group: "due", completion: "incomplete" };
    }
  }

  save(state: MyTasksState) {
    this.myTasks = state;
    const query = new URLSearchParams();
    writeState(query, state);
    try { localStorage.setItem(this.key, query.toString()); } catch { /* URL still persists the view. */ }
  }

  sync(view: ShellView, href: string) {
    if (view !== "my-tasks" && view !== "inbox" && !/[?&](?:myDue|myCompletion|myGroup|mySort|inboxFilter|inboxCategory)=/.test(href)) {
      return href;
    }
    const [path, search] = href.split("?");
    const query = new URLSearchParams(search);
    if (view === "my-tasks") writeState(query, this.myTasks);
    else for (const key of params) query.delete(key);
    if (view === "inbox" && this.inbox !== "all") query.set("inboxFilter", this.inbox);
    else query.delete("inboxFilter");
    if (view === "inbox" && this.inboxCategory !== "all") query.set("inboxCategory", this.inboxCategory);
    else query.delete("inboxCategory");
    return path + "?" + query.toString();
  }
}
