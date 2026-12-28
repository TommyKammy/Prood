// Outside prood-shell: rerendering the shell must not destroy the notice or edit buffers.
export function showDeploymentNotice(failed = true): void {
  if (typeof document === "undefined" || !document.body) return;
  const id = "prood-deployment-notice";
  const current = document.getElementById(id);
  if (current && (!failed || current.dataset.failed)) return;
  const notice = current ?? document.createElement("aside");
  notice.id = id;
  notice.setAttribute("role", "status");
  if (failed) notice.dataset.failed = "true";
  const ja = document.documentElement.lang.startsWith("ja");
  notice.textContent = ja
    ? (failed ? "画面の一部を読み込めませんでした。" : "新しい版があります。") +
      "入力内容を控えてから再読み込みしてください。"
    : (failed ? "Part of the page failed to load." : "An update is available.") +
      " Copy any unsaved work before reloading.";
  const close = document.createElement("button");
  close.type = "button";
  close.setAttribute("aria-label", ja ? "閉じる" : "Dismiss");
  close.textContent = "×";
  close.onclick = () => notice.remove();
  notice.append(close);
  if (!current) document.body.append(notice);
}

let dismissedVersion: string | undefined;
export function checkDeployment(response: Response): void {
  if (typeof document === "undefined") return;
  const version = response.headers?.get?.("X-App-Version");
  if (!version || version === dismissedVersion) return;
  const shell = document.querySelector('script[src^="/assets/shell-"]');
  if (shell && shell.getAttribute("src") !== version) {
    dismissedVersion = version;
    showDeploymentNotice(false);
  }
}
