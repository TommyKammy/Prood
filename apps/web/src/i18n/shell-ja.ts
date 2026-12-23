/**
 * Japanese catalog for the common application shell.
 *
 * Loaded on demand (`createShellI18n` dynamically imports `ja.js`) so the
 * English default critical path stays small.
 */
import type { ShellMessageKey } from "./shell-en.js";

export const shellJaMessages = {
  "app.name": "Prood",
  "nav.home": "ホーム",
  "nav.my-tasks": "自分のタスク",
  "nav.inbox": "受信トレイ",
  "nav.trash": "ゴミ箱",
  "nav.portfolios": "ポートフォリオ",
  "nav.list": "一覧",
  "nav.board": "ボード",
  "nav.overview": "概要",
  "nav.timeline": "タイムライン",
  "nav.calendar": "カレンダー",
  "nav.dashboard": "ダッシュボード",
  "nav.notes": "ノート",
  "nav.messages": "メッセージ",
  "nav.files": "ファイル",
  "nav.automation": "自動化",
  "nav.dev-flow": "開発フロー",
  "nav.search": "検索",
  "nav.settings": "設定",
  "nav.audit": "監査",
  "nav.searchShortcut": "⌘K",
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
  "theme.light": "ライト",
  "theme.dark": "ダーク",
  "theme.toggleToDark": "ダークテーマに切り替える",
  "theme.toggleToLight": "ライトテーマに切り替える",
  "locale.switchToJapanese": "日本語に切り替える",
  "locale.switchToEnglish": "英語に切り替える",
} satisfies Record<ShellMessageKey, string>;
