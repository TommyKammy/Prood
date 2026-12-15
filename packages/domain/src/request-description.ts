export const REQUEST_DESCRIPTION_LIMIT = 8000;

// The stored task includes the labels and separators from the selected branch.
export function requestDescription(description: string, questions: readonly {label:string}[], answers: readonly string[]) {
  const lines = questions.flatMap((q,i) => {
    const value = answers[i]?.trim();
    return value ? [q.label + ": " + value] : [];
  });
  return [description,lines.join("\n")].filter(Boolean).join("\n\n");
}
