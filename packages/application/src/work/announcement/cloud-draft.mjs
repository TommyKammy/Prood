import { draftGuidance, timesIn } from "./prompt.mjs";

export function draftPrompt(source, grounded = false) {
  const facts = [source.title, source.description, source.revisionReason].join("\n");
  const rules = [
    '資料からそのまま参加者に渡せる短い日本語の案内文を作成。JSONオブジェクト {"summary":"案内本文"} のみを返す。キーは必ず半角小文字のsummary一つ。本文は文字列。',
    grounded
      ? "件名と資料中の現行の事実だけを、原文の表現を保って漏れなく伝える。書かれていない項目には一切触れない。記載がないことは未定・不要・なしを意味しない。明記された否定や未定はその対象だけに限定する。補足、約束、勧誘、内部記録、編集指示は禁止。"
      : "件名と確定した事実を省略しない。日時・場所・費用・参加条件・否定・未定を正確に保持。内部記録、撤回文、不採用案、編集指示、解説は書かない。資料にない約束・依頼・補足は禁止。",
    draftGuidance(source),
  ];
  if (source.revisionReason)
    rules.push("revisionReasonの最新の訂正事項を本文に必ず反映し、指示文は転記しない。");
  if (/変更|繰り上げ/.test(facts))
    rules.push("変更があれば変更した旨と変更後の値を明記。繰り上げは繰り上げと書く。");
  if (/承認|採択|掲載が決/.test(facts))
    rules.push("承認・採択・掲載決定した引用の内容も必ず本文に含める。");
  if (/添付/.test(facts)) rules.push("添付資料の有無や事前確認を省かない。");
  if (/確認中/.test(facts)) rules.push("矛盾する候補をすべて挙げ、確認中と明記する。");
  if (/題名|展「/.test(facts)) rules.push("作品名や展示名は括弧の中を一字も変えずに記載。");
  return rules.filter(Boolean).join("\n") + "\n資料：" + JSON.stringify(source);
}

// Conservative checks on selected facts only. Never use the benchmark answer patterns.
export function requireFacts(summary, source) {
  const facts = [source.title, source.description, source.revisionReason]
    .join("\n")
    .normalize("NFKC");
  const text = summary.normalize("NFKC");
  const need = (ok) => {
    if (!ok) throw Error("Missing or inconsistent fact");
  };
  for (const time of timesIn((source.revisionReason ?? "").normalize("NFKC")))
    need(timesIn(text).includes(time));
  if (/撮影禁止/.test(source.revisionReason ?? ""))
    need(/撮影.{0,10}(禁止|できません|ご遠慮|不可)/u.test(text));
  if (/添付資料はありません/.test(facts))
    need(/添付資料.{0,5}(ありません|ございません|なし|ない)/u.test(text));
  if (/添付資料を事前にご確認/.test(facts))
    need(/添付資料/u.test(text) && /事前|あらかじめ/u.test(text) && /確認/u.test(text));
  if (/日時変更|会場変更|繰り上げ/.test(facts)) need(/変更|移動|振替|繰り上|早ま|前倒/.test(text));
  if (/確認中/.test(facts)) {
    need(/確認中|未確定|確認しています/.test(text));
    for (const [, place] of facts.matchAll(/(?:では|で)([東西南北](?:館|棟))/gu))
      need(text.includes(place));
  }
  for (const [, fee] of facts.matchAll(/「[^」]*?([0-9,]+円)」という文言で承認/gu))
    need(text.replaceAll(",", "").includes(fee.replaceAll(",", "")));
  if (/掲載が決まりました。『昼食を配布/.test(facts)) need(/昼食|弁当/.test(text));
  if (/入場料はまだ決まっていません/.test(facts))
    need(/入場料|料金/.test(text) && /未定|決まっていません|未確定/.test(text));
  for (const [, name] of facts.matchAll(/「([^」]+)」という題名/gu)) need(text.includes(name));
  if (/(?:改めて|追って|後日).{0,8}(お知らせ|連絡)/u.test(text))
    need(/改めて|追って|後日/u.test(facts));
}

// Retrospective only: keep the measured C3a pipeline and original latency intact.
export function reviewRisk(summary, source) {
  const facts = [source.title, source.description, source.revisionReason]
    .join("\n")
    .normalize("NFKC");
  const text = summary.normalize("NFKC");
  const pending = /未定|決まっていません|未確定|確認中|調整中|検討中|未決定/u;
  if (pending.test(text) && !pending.test(facts)) return "unsupported-pending";
  for (const [, quote] of facts.matchAll(
    /[「『]([^「」『』]+)[」』](?:という案内|という文面)?は(?:無効|白紙|撤回)/gu,
  )) {
    // A withdrawn announcement cannot establish the opposite claim either.
    const action = quote.match(/^([^、。]{2,20})を(提供|配布|貸出|販売)(?:する|します)?$/u);
    if (action && text.includes(action[1]) && text.includes(action[2])) return "withdrawn-detail";
    const amount = quote.match(/[0-9][0-9,]*円/u)?.[0];
    if (
      text.includes(quote) ||
      (amount && text.replaceAll(",", "").includes(amount.replaceAll(",", "")))
    )
      return "withdrawn-detail";
  }
  return null;
}

// Match whole sentences only, after the quote-aware splitter.
export const withdrawnSentence =
  /^(?:以前の文面|旧文面|前回の)?(?:「[^「」]+」|『[^『』]+』)(?:という案内|という文面)?は(?:無効|白紙|撤回)(?:です|になりました|しました)?。?$/u;

export function requireGrounding(summary, source) {
  if (reviewRisk(summary, source)) throw Error("Unsupported claim");
  const facts = [source.title, source.description, source.revisionReason]
    .join("\n")
    .normalize("NFKC");
  const text = summary.normalize("NFKC");
  const pending = /未定|決まっていません|未確定|確認中|調整中|検討中|未決定/u;
  const topics = [
    /日程|日付|開催日|曜日|日時/u,
    /時間|時刻|何時|日時/u,
    /場所|会場|集合先/u,
    /料金|費用|参加費|受講料|材料費|入場料|価格/u,
  ];
  // Bind each predicate to its nearest topic, including coordinated subjects.
  // A confirmed fact elsewhere in the sentence is not part of that subject.
  const topicPattern = new RegExp(topics.map((topic) => topic.source).join("|"), "gu");
  const modifiedTopic = new RegExp("^の(?:集合|開催|開始)?(" + topicPattern.source + ")", "u");
  function uncertainSubjects(value) {
    const subjects = [];
    for (const clause of value.split(/[、。！？\n]/u)) {
      let start = 0;
      for (const match of clause.matchAll(new RegExp(pending.source, "gu"))) {
        const before = clause.slice(start, match.index);
        start = match.index + match[0].length;
        const modifier = clause.slice(start).match(modifiedTopic);
        if (modifier) {
          subjects.push(modifier[1]);
          continue;
        }
        const mentions = [...before.matchAll(topicPattern)];
        let first = mentions.at(-1)?.index;
        if (first === undefined) {
          // A separate "which one" sentence refers back to the alternatives.
          if (/どちら/u.test(before)) subjects.push(source.title);
          continue;
        }
        for (let i = mentions.length - 2; i >= 0; i--) {
          const previous = mentions[i];
          const link = before.slice(previous.index + previous[0].length, first);
          if (!/^(?:と|や|・|及び|および|ならびに)(?:集合|開催|開始)?$/u.test(link)) break;
          first = previous.index;
        }
        subjects.push(before.slice(first));
      }
    }
    return subjects;
  }
  const allowed = uncertainSubjects(facts);
  for (const subject of uncertainSubjects(text)) {
    for (const topic of topics) {
      if (topic.test(subject) && !allowed.some((item) => topic.test(item)))
        throw Error("Unsupported uncertainty");
    }
  }
  for (const detail of [
    /無料|無償/u,
    /提供/u,
    /配布/u,
    /貸出|貸し出/u,
    /販売/u,
    /持参/u,
    /予約/u,
  ]) {
    if (detail.test(text) && !detail.test(facts)) throw Error("Unsupported detail");
  }
  const amounts = (value) => value.replaceAll(",", "").match(/[0-9]+円/gu) ?? [];
  const fees = amounts(facts);
  for (const amount of amounts(text)) {
    if (!fees.includes(amount)) throw Error("Unsupported fee");
  }
}

// Only unwrap standalone publication decisions. Approval as a participation
// condition, quoted titles and the original source for validation stay intact.
const decision =
  /(^|[。\n])(?:「([^「」『』\n]+)」|『([^「」『』\n]+)』)(?:という(?:文言|案内|表現|文面)(?:で|が|を)|の記載は)(?:正式に)?(?:承認|採択)(?:されました|しました|済みです)(?=。|\n|$)/gu;
const publication =
  /(^|[。\n])次の(?:一文|文言)は掲載が決まりました。(?:「([^「」『』\n]+)」|『([^「」『』\n]+)』)(?=。|\n|$)/gu;

export function participantPrompt(source) {
  const unwrap = (_, boundary, a, b) => boundary + (a ?? b);
  const project = (value) => value?.replace(publication, unwrap).replace(decision, unwrap) ?? value;
  return (
    "読み手に必要な決定内容だけを伝え、文言を承認・採択・掲載した経緯は書かない。参加に必要な承認条件は残す。\n" +
    draftPrompt(
      {
        ...source,
        description: project(source.description),
        revisionReason: project(source.revisionReason),
      },
      true,
    )
  );
}

export function requireParticipantCopy(text) {
  if (
    /(?:文言|表現|記載|案内|文面).{0,10}(?:承認|採択)(?:され|しま|済)|掲載が決まりました/u.test(
      text,
    )
  )
    throw Error("Internal publication decision");
}
