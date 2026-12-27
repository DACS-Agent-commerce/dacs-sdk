/** The characters `call` passes through `String.prototype.normalize`, which is put back afterwards. */
export function charactersNormalized(call: () => unknown): number {
  const count = countNormalized();
  try {
    call();
  } finally {
    count.stop();
  }
  return count.characters();
}

/** The same count for a `call` that answers a promise, until that promise settles. */
export async function charactersNormalizedUntilSettled(call: () => Promise<unknown>): Promise<number> {
  const count = countNormalized();
  try {
    await call();
  } finally {
    count.stop();
  }
  return count.characters();
}

function countNormalized(): { characters: () => number; stop: () => void } {
  const original = String.prototype.normalize;
  let characters = 0;
  String.prototype.normalize = function (this: string, form?: string): string {
    characters += this.length;
    return original.call(this, form);
  };
  return { characters: () => characters, stop: () => { String.prototype.normalize = original; } };
}

/** The length of every list `call` searches with `Array.prototype.includes`, which is put back afterwards. */
export function entriesSearched(call: () => unknown): number {
  const original = Array.prototype.includes;
  let entries = 0;
  Array.prototype.includes = function (this: unknown[], ...args: [unknown, number?]): boolean {
    entries += this.length;
    return original.apply(this, args);
  };
  try {
    call();
  } finally {
    Array.prototype.includes = original;
  }
  return entries;
}

/** `count` canonical ClaimReference parameters with distinct names in ascending order. */
export const ascendingParameters = (count: number): string =>
  Array.from({ length: count }, (_, index) => `p${String(index).padStart(5, "0")}=v`).join("&");
