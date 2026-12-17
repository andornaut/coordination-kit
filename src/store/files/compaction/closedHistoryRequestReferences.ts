/** The same tokens used for canonical references, including evidence and namespaced IDs. */
export function* messageReferenceTokens(field: string): Iterable<string> {
  yield field;
  for (const token of field.matchAll(/[A-Za-z0-9][A-Za-z0-9._:-]*/g)) {
    const ref = token[0].replace(/[.:]+$/, "");
    for (let start = 0; start < ref.length;) {
      const part = ref.slice(start);
      yield part;
      if (part.endsWith(".json")) {
        yield part.slice(0, -5);
      }
      const separator = ref.indexOf(":", start);
      if (separator === -1) {
        break;
      }
      start = separator + 1;
    }
  }
}
