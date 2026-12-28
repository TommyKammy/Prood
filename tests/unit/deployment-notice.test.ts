import { Window } from "happy-dom";
import { afterEach, expect, it, vi } from "vitest";
import { checkDeployment } from "../../apps/web/src/deployment-notice.js";
import { LazyModuleLoader } from "../../apps/web/src/workspace/runtime-context.js";
import { WorkspaceGenerationGuard } from "../../apps/web/src/workspace/generation-guard.js";

afterEach(() => vi.unstubAllGlobals());

it("keeps draft, selection and focus across a version mismatch and lazy load failure", async () => {
  const win = new Window();
  vi.stubGlobal("document", win.document);
  const doc = win.document;
  const entry = doc.createElement("script");
  entry.type = "application/json";
  entry.setAttribute("src", "/assets/shell-OLD.js");
  doc.head.append(entry);
  const draft = doc.createElement("textarea");
  doc.body.append(draft);
  draft.value = "未送信のコメント";
  draft.focus();
  draft.setSelectionRange(1, 3);
  const response = (version: string) => new Response(null, { headers: { "X-App-Version": version } });
  checkDeployment(response("/assets/shell-OLD.js"));
  const selector = "#prood-deployment-notice";
  expect(doc.querySelector(selector)).toBeNull();
  checkDeployment(response("/assets/shell-NEW.js"));
  expect(doc.querySelector(selector)?.textContent).toContain("update");
  const loader = new LazyModuleLoader(new WorkspaceGenerationGuard(), vi.fn());
  await expect(loader.load("missing", async () => { throw new Error("missing chunk"); })).rejects.toThrow("missing chunk");
  expect(doc.querySelectorAll(selector)).toHaveLength(1);
  expect(doc.querySelector(selector)?.textContent).toContain("failed");
  expect(doc.activeElement).toBe(draft);
  expect(draft.value).toBe("未送信のコメント");
  expect([draft.selectionStart, draft.selectionEnd]).toEqual([1, 3]);
  doc.querySelector(selector + " button")?.dispatchEvent(new win.Event("click"));
  expect(doc.querySelector(selector)).toBeNull();
  await win.happyDOM.close();
});
