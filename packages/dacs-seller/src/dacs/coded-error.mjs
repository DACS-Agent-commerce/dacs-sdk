/**
 * Makes an Error whose message is `code: detail`, with that `code`, the own properties of `fields`, and `cause` when one is passed.
 * It returns the error and throws nothing.
 */
export const codedError = (code, detail, { cause, ...fields } = {}) => Object.assign(
  new Error(`${code}: ${detail}`, cause === undefined ? undefined : { cause }), { code, ...fields });
