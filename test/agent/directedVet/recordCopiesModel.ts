/**
 * A small model of which copies of the other party's record are saved, and of what its direction then answers. It
 * counts and compares names only: it knows no signature, no text and no row.
 */
export interface ModelCopy {
  /** Names the whole text, its signature included. */
  readonly id: string;
  /** Infinity for a copy that cannot be written down. */
  readonly bytes: number;
  /** Names what the evaluator signed for this job and this party. Null when it did not. */
  readonly content: string | null;
}

/** What works at this moment. */
export interface ModelMoment {
  readonly keyReadable: boolean;
  readonly copyIsSaved: boolean;
  readonly listIsSaved: boolean;
}

export const MOST_UNPROVEN = 16;
export const MOST_BYTES = 1_048_576;
const MOST_PROVEN = 2;

export class CopiesModel {
  proven: readonly ModelCopy[] = [];
  unproven: readonly ModelCopy[] = [];
  pending = new Set<string>();
  leftOut = false;
  unchecked = false;
  receipts = new Map<string, number>();

  observe(content: string, from: "chain" | "evaluator", bytes: number): void {
    if (from === "evaluator" || bytes > 129_988 || this.receipts.has(content)) return;
    if (this.proven.some((copy) => copy.content === content && !this.pending.has(copy.id))) {
      this.receipts.set(content, bytes);
    }
  }

  batch(chain: ModelCopy | null, sent: readonly ModelCopy[], moment: ModelMoment) {
    const considered = sent.slice(0, 16);
    if (chain) considered.unshift(chain);
    const handedIn = considered.map((copy) => ({ copy, kept: this.arrives(copy, moment) }));
    if (sent.length > 16 && this.proven.length < MOST_PROVEN) {
      this.unchecked = true;
      this.leftOut = true;
    }
    return this.answers(handedIn, moment);
  }

  get waitedFor(): string[] {
    return this.proven.filter(({ id }) => this.pending.has(id)).map(({ content }) => content!);
  }

  /** Whether the copy is saved after it arrived. */
  arrives(copy: ModelCopy, moment: ModelMoment): boolean {
    const genuine = isGenuine(copy, moment);
    const known = this.proven.find(({ id, content }) => id === copy.id || (genuine && content === copy.content));
    const unproven = this.unproven.some(({ id }) => id === copy.id);
    const written = !this.pending.has(copy.id);
    if (known && !this.pending.has(known.id)) return true;
    if (unproven && written && !genuine) return true;
    if (!moment.listIsSaved || (known && known.id !== copy.id)) return false;
    if (!known && genuine) {
      if (this.proven.length >= MOST_PROVEN) return false;
      this.proven = [...this.proven, copy];
      if (this.proven.length === MOST_PROVEN) this.unchecked = false;
      this.unproven = this.unproven.filter(({ id }) => id !== copy.id);
      if (unproven && written) return true;
    } else if (!known && !unproven) {
      const bytes = this.unproven.reduce((sum, kept) => sum + kept.bytes, copy.bytes);
      if (this.unproven.length >= MOST_UNPROVEN || bytes > MOST_BYTES) {
        this.leftOut = true;
        return false;
      }
      this.unproven = [...this.unproven, copy];
    }
    if (moment.copyIsSaved) this.pending.delete(copy.id);
    else {
      this.pending.add(copy.id);
      if (!genuine) this.leftOut = true;
    }
    return moment.copyIsSaved;
  }

  /** The ids of the copies that the direction hands on, or the one word that it answers instead. */
  answers(
    handedIn: readonly { readonly copy: ModelCopy; readonly kept: boolean }[],
    moment: ModelMoment,
  ): readonly string[] | "absent" | "unavailable" {
    const notKept = handedIn.filter(({ kept }) => !kept).map(({ copy }) => copy);
    const kept = [...this.proven, ...this.unproven].filter(({ id }) => !this.pending.has(id));
    const all = [...kept, ...notKept.filter((copy) => isGenuine(copy, moment))];
    const seen = new Set(all.filter((copy) => isGenuine(copy, moment)).map(({ content }) => content));
    const known = [...this.proven.map(({ content }) => content), ...this.waitedFor];
    if (this.unchecked && seen.size < 2) return "unavailable";
    if (known.some((content) => !seen.has(content))) return "unavailable";
    if (seen.size === 0 && (this.leftOut || this.pending.size > 0 || notKept.length > 0)) return "unavailable";
    return all.length === 0 ? "absent" : all.map(({ id }) => id);
  }
}

/** A copy above the limit is not looked at, whoever signed it. */
function isGenuine(copy: ModelCopy, moment: ModelMoment): boolean {
  return moment.keyReadable && copy.content !== null && copy.bytes <= MOST_BYTES;
}
