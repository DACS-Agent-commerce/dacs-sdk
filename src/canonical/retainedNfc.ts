// Canonical ordering for a pair of decomposed non-starters. Stable sorting
// keeps the input order when both have the same canonical combining class.
function order(a: string, b: string): number {
  if (a === b) return 0;
  if ((a + b).normalize("NFD") !== a + b) return 1;
  return (b + a).normalize("NFD") === b + a ? 0 : -1;
}

/**
 * NFC for retained text beyond the new-input limit. Decompose one scalar at
 * a time, sort each run, then compose unblocked pairs using the runtime's
 * Unicode tables. No normalization call takes an unbounded run of marks.
 */
export function retainedNfc(value: string): string {
  const result: string[] = [];
  const marks: string[] = [];
  let starter = -1;
  function compose(ch: string): boolean {
    if (starter < 0) return false;
    const pair = result[starter]! + ch;
    const composed = pair.normalize("NFC");
    if (composed === pair) return false;
    result[starter] = composed;
    return true;
  }
  function flush(): void {
    let previous: string | undefined;
    for (const mark of marks.sort(order)) {
      if ((previous === undefined || order(previous, mark) < 0) && compose(mark)) continue;
      result.push(mark);
      previous = mark;
    }
    marks.length = 0;
  }
  for (const scalar of value) {
    for (const ch of scalar.normalize("NFD")) {
      // Only a starter keeps classes 240 and 1 on opposite sides in NFD.
      const probe = "\u0345" + ch + "\u0334";
      if (probe.normalize("NFD") !== probe) {
        marks.push(ch);
        continue;
      }
      flush();
      // Adjacent starters can compose, including Hangul syllables.
      if (starter === result.length - 1 && compose(ch)) continue;
      starter = result.length;
      result.push(ch);
    }
  }
  flush();
  return result.join("");
}
