// Inspect the fixed fictional inputs only. This does not invoke a model.
import { selectInput, SourceRejection } from "./prompt.mjs";
import { inputFor, suite } from "./quality.mjs";

const mode = process.argv[2] ?? "holdout";
if (mode !== "holdout" && mode !== "reviewed") throw Error("Unknown source suite");
for (const entry of suite(mode)) {
  const [name, , , , required, forbidden = []] = entry;
  let selected;
  try {
    selected = selectInput(inputFor(entry), mode === "reviewed");
  } catch (error) {
    if (!(error instanceof SourceRejection)) throw error;
    console.log(JSON.stringify({ name, rejected: error.message }));
    continue;
  }
  const text = Object.values(selected).join("\n").normalize("NFKC");
  const contains = (pattern) => new RegExp(pattern).test(text);
  console.log(
    JSON.stringify({
      name,
      missing: required.filter((pattern) => !contains(pattern)),
      retained: forbidden.filter(contains),
    }),
  );
}
