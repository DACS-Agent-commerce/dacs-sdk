/** A two-sided start refused before the shop opens. `message` is one plain sentence for the operator, made only of this package's own words. */
export class TwoSidedStartError extends TypeError {
  constructor(part, code, sentence) {
    super(sentence);
    this.code = code;
    this.part = part;
  }
}
