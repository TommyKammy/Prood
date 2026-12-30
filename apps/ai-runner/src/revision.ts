// Narrow Japanese correction grammar for the announcement runner. No task
// text is written to the journal or included in the failure reason.
const fields =
  /(集合場所|集合先|会場|開催場所|参加費|入場料|材料費|料金|開催日時|日時|開催日|日付|開始時刻|集合時刻|開始時間|集合時間|時刻|時間)(?:を|は|:)(.+)$/u;
const time = /(午前|午後)?(\d{1,2})(?:時(?!間)(半|\d{1,2}分)?|:(\d{2}))/gu;
const date = /(?:\d{4}年)?\d{1,2}月\d{1,2}日|[月火水木金土日]曜(?:日)?/gu;
const fee = /\d+円|無料/gu;
const negative =
  /^(?:は誤り|ではございません|では有りません|に集合せず|で開催しな|に集合しな|で開催せず|では無く|ではな(?:く|い)|じゃなく|でなく|ではありません|以外|を除|に変更しない|に集合しない)/u;

function normalize(text: string) {
  return text
    .normalize("NFKC")
    .replace(/\s+/gu, "")
    .replace(/([月火水木金土日])曜日/gu, "$1曜")
    .replace(/(?<![\d,])\d{1,3}(?:,\d{3})+円/gu, (value) => value.replaceAll(",", ""))
    .replace(time, (raw, period, hour, minutes, clock) => {
      const h = Number(hour);
      const m = minutes === "半" ? 30 : Number(minutes?.slice(0, -1) ?? clock ?? 0);
      if (h > (period ? 12 : 23) || m > 59) return "無効な時刻";
      return (
        (period ? (h % 12) + (period === "午後" ? 12 : 0) : h) + ":" + String(m).padStart(2, "0")
      );
    });
}

function matchesValue(text: string, expected: string, pattern: RegExp) {
  const values = [...text.matchAll(pattern)];
  const target = expected.match(pattern);
  if (target?.length !== 1 || target[0] !== expected) return false;
  const positive = new Set<string>();
  for (const match of values) {
    const value = match[0];
    if (/^\d/u.test(value) && /[0-9.,]/u.test(text[match.index! - 1] ?? "")) return false;
    const tail = text.slice(match.index + value.length);
    if (
      (pattern === time && /^\d/u.test(tail)) ||
      /^(?:以上|以下|未満|程度|前後|かも|の予定はな)/u.test(tail)
    )
      return false;
    if (pattern === fee && /^(?:から|〜|~|より)/u.test(tail)) return false;
    if (negative.test(tail)) {
      if (target.includes(value)) return false;
    } else if (target.includes(value)) positive.add(value);
    else return false;
  }
  return target.every((value) => positive.has(value));
}

// Retain other unlabelled clauses so an unexplained second value is still
// rejected. Only ignore clauses explicitly assigned to a different field.
const labels =
  /^(集合場所|集合先|解散場所|会場|開催場所|参加費|入場料|材料費|料金|開始|終了|集合|受付|開場|解散)(?:時刻|時間)?(?:は|:|が)/u;
function group(field: string) {
  if (/^集合(?:場所|先)$/u.test(field)) return "集合場所";
  if (/会場|開催場所/u.test(field)) return "会場";
  if (/費|料/u.test(field)) return "料金";
  return field.replace(/時刻|時間/u, "");
}

function scoped(text: string, field: string) {
  const wanted = group(field);
  if (!wanted || /日/u.test(field)) return text;
  return text
    .split(/[。、\n]/u)
    .filter((clause) => {
      const label = clause.match(labels)?.[1];
      if (label === "集合" && wanted === "集合場所") return true;
      return !label || group(label) === wanted;
    })
    .join("。");
}

function placeMatches(text: string, expected: string, meeting: boolean, old?: string) {
  if (!expected || /または|もしくは|あるいは|未定|不明|[、・/]|か[^ら]|候補/u.test(expected))
    return false;
  const action = meeting ? /(?:に|へ|で)集合/u : /で(?:開催|実施)/u;
  const label = meeting ? /(?:集合場所|集合先)(?:は|:|が)/u : /(?:会場|開催場所)(?:は|:|が)/u;
  let found = false;
  for (const line of text.split("。")) {
    const parts = line.split(expected);
    if (parts.length === 1) {
      if ((action.test(line) || label.test(line)) && !/ではなく$|ではありません$/u.test(line))
        return false;
      continue;
    }
    for (let i = 1; i < parts.length; i++) {
      const prefix = parts[i - 1]!;
      const tail = parts[i]!;
      if (
        negative.test(tail) ||
        /^(?:に|へ|で)(?:集合|開催|実施)(?:しません|せず|できません|しない)/u.test(tail)
      )
        return false;
      if (
        /[か・/東西南北]$/u.test(prefix) ||
        action.test(prefix) ||
        /(?:解散|受付)場所は$/u.test(prefix)
      )
        return false;
      if (action.test(tail) && tail.split(action).length > 2) return false;
      if (
        (meeting ? /^(?:に|へ|で)集合/u : /^で(?:開催|実施)/u).test(tail) ||
        /^(?:です|となります|に変更|!|$)/u.test(tail)
      )
        found = true;
    }
  }
  if (
    old &&
    old !== expected &&
    text
      .replaceAll(expected, "□")
      .split(old)
      .slice(1)
      .some((tail) => !negative.test(tail))
  )
    return false;
  return found;
}

export function revisionVerified(
  summary: string,
  description: string | null,
  reason: string | null,
): boolean {
  if (!reason) return true;
  const normalized = normalize(summary);
  for (const clause of reason.normalize("NFKC").split(/[。!\n]/u)) {
    const instruction = normalize(clause);
    const match = instruction.match(fields);
    if (!match) {
      if (
        /(?:集合場所|会場|参加費|料金|開催日|開始時刻|集合時刻).{0,80}(?:訂正|修正|変更)/u.test(
          instruction,
        )
      )
        return false;
      continue;
    }
    const field = match[1]!;
    const text = scoped(normalized, field);
    const change = match[2]!.match(
      /^(.+?)(?:に|へ)(?:(?:訂正|変更|修正)(?:してください|して下さい|します|する)?|してください|して下さい)$/u,
    );
    if (!change && !/訂正|変更|修正|[にへ]して(?:ください|下さい)/u.test(instruction)) continue;
    if (
      !change ||
      /無効な時刻/u.test(instruction) ||
      /無効な時刻|未定|調整中|確認中|(?:訂正|修正|変更)して(?:ください|下さい)|または|もしくは|あるいは|かもしれ/u.test(
        text,
      )
    )
      return false;
    const parts = change[1]!.split("から");
    if (parts.length > 2 || parts.some((part) => !part)) return false;
    const expected = parts.at(-1)!;
    if (/場所|集合先|会場/u.test(field)) {
      if (
        !placeMatches(
          text,
          expected,
          /^集合/u.test(field),
          parts.length === 2
            ? parts[0]
            : scoped(normalize(description ?? ""), field).match(
                /^([^。]{1,40}?)(?:に集合|で開催|で実施)/u,
              )?.[1],
        )
      )
        return false;
    } else if (/費|料/u.test(field)) {
      if (!matchesValue(text, expected, fee)) return false;
    } else if (/日時/u.test(field)) {
      const [day, clock] = [expected.match(date)?.join(""), expected.match(time)?.[0]];
      if (
        !day ||
        !clock ||
        day + clock !== expected ||
        !matchesValue(text, day, date) ||
        !matchesValue(text, clock, time)
      )
        return false;
    } else if (!matchesValue(text, expected, /日/u.test(field) ? date : time)) return false;
  }
  return true;
}
