// A triage queue for unlinked routes. It never updates the acceptance ledger.
const areas = [
  ["AI担当者", /\/workers?(?:\/|$|-inbox)/],
  ["AIゲートウェイ", /\/ai\//],
  ["業務アプリ連携", /\/integrations\/|\/business-apps/],
  ["初期化・公開情報", /\/(?:\.well-known\/|healthz$|auth\/profile$|bootstrap\/status$|replay-policy$)/],
  ["管理・メンバー", /\/(?:admin|audit|members|membership|invitations|lead)\b|_members?\b|_member_availability/],
  ["ポートフォリオ・負荷", /portfolio|investment|capacities|capacity|workload/],
  ["ノート・ファイル・検索", /notes?|attachments|\/files|pages\/suggest|search_workspace/],
  ["受信箱・通知・個人設定", /inbox|notifications|\/me\b|\/home$|my_profile|my-tasks/],
  ["開発フロー・自動化", /github|triage|schedules|\/rules\/|cycles?|cycle$/],
  ["プロジェクト・計画", /dashboard|overview|planning|messages|project[-_]template|_project(?:s|_section[s]?|_views)?$|\/views$/],
  ["タスク・申請・ごみ箱", /tasks?|custom[-_]fields?|dependencies|requests|templates|trash/],
];

export function reviewQueue(operations) {
  const seen = new Set();
  return operations.map(row => {
    const { key, category, group, boundary } = row;
    if (seen.has(key)) throw Error("Duplicate operation: " + key);
    seen.add(key);
    const area = areas.find(([, pattern]) => pattern.test(key))?.[0];
    if (!area || !/^(http|mcp)-(read|write)$/.test(category))
      throw Error("Review classification: " + key);
    let next;
    if (area === "初期化・公開情報") next = "公開仕様";
    else if (group === "unobserved" || group === "oneDatabase") next = "観測確認";
    else if (group === "noPairedSuccess") next = "成功例";
    else if (row.sameCase403?.length || row.sameCase404?.length) next = "同一試験";
    else if (["success403Compared", "success403", "success404"].includes(group)) next = "試験間照合";
    else if (group === "successWithoutPaired403Or404") next = "拒否条件";
    else throw Error("Unknown observation: " + group);
    return { key, category, area, boundary, group, next };
  });
}

// A passing test file alone does not show that the named case exercised this operation.
export function linkedCalls(contracts) {
  const byKey = new Map(contracts.map(([key, file, title, , options]) => [key, [
    [file, title.replace("%s", options?.parameter ?? "%s")],
    ...(options?.also ?? []).map(name => [options.alsoFile ?? file, name]),
  ]]));
  const observations = new Map();
  function add(key, status, db, file, fullTitle) {
    const matches = byKey.get(key)?.some(([testFile, prefix]) =>
      file === "tests/" + testFile + ".test.ts" && fullTitle.split(" > ").at(-1).startsWith(prefix));
    if (!matches) return;
    if (!observations.has(key)) observations.set(key, { sqlite: new Set(), postgres: new Set() });
    observations.get(key)[db].add(status);
  }
  function results() {
    return [...byKey.keys()].map(key => {
      const pair = observations.get(key);
      const sqlite = [...(pair?.sqlite ?? [])].sort();
      const postgres = [...(pair?.postgres ?? [])].sort();
      const success = [sqlite, postgres].every(codes => codes.some(code => code >= 200 && code < 300));
      const common = sqlite.filter(code => code >= 400 && postgres.includes(code));
      return { key, success, common, sqlite, postgres };
    });
  }
  return { add, results };
}
