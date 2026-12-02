/**
 * Japanese catalog for the common application shell.
 *
 * Loaded on demand (`createShellI18n` dynamically imports `ja.js`) so the
 * English default critical path stays small.
 */
export const shellJaMessages = {
  "app.name": "Prood",
  "nav.list": "一覧",
  "nav.board": "ボード",
  "nav.timeline": "タイムライン",
  "nav.calendar": "カレンダー",
  "nav.dashboard": "ダッシュボード",
  "nav.notes": "ノート",
  "nav.search": "検索",
  "nav.settings": "設定",
  "nav.audit": "監査",
  "nav.searchShortcut": "⌘K",
  "action.createTask": "タスクを作成",
  "auth.loading": "セッションを読み込み中...",
  "auth.signOutButton": "サインアウト",
  "auth.signingOut": "サインアウト中...",
  "auth.signOutFailed": "サインアウトできませんでした。もう一度お試しください。",
  "auth.serverError": "サーバーエラーが発生しました。しばらくしてからもう一度お試しください。",
  "auth.networkError":
    "ネットワークエラーが発生しました。入力内容は保持されています。もう一度お試しください。",
  "auth.workspaceItem": "{name} ({slug}) — {role}",
  "auth.signedInAs": "{name} ({email}) としてサインイン中",
  "role.admin": "管理者",
  "role.member": "メンバー",
  "role.viewer": "閲覧者",
  "error.generic": "問題が発生しました。もう一度お試しください。",
  "error.unauthorized": "認証が必要です。サインインしてください。",
  "error.forbidden": "この操作を行う権限がありません。",
  "aria.mainNavigation": "メインナビゲーション",
  "aria.taskList": "タスク一覧",
  "aria.workspaceSelect": "ワークスペースを選択",
  "aria.projectList": "プロジェクト",
  "task.count.one": "{count} 件のタスク",
  "task.count.other": "{count} 件のタスク",
  "theme.light": "ライト",
  "theme.dark": "ダーク",
  "theme.toggleToDark": "ダークテーマに切り替える",
  "theme.toggleToLight": "ライトテーマに切り替える",
} as const;
