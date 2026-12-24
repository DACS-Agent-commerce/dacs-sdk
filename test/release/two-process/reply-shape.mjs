// Describes a node answer by its members in order and their types, so the fixture node's answers can be compared with recorded ones.
const typesOf = value => Object.entries(value).map(([name, member]) => name + ":" + (member === null ? "null" : Array.isArray(member) ? "array" : typeof member)).join();

/** Returns the shape of a `/storage-program/<address>` body. */
export const storageShape = body => typesOf(body);

/** Returns the shape of a `getTxByHash` answer: its members, its content's, its fee's, and whether each state edit names its hash. */
export function transactionShape(answer) {
  const { content, hash, attrs } = answer, { transaction_fee: fee, gcr_edits: edits } = content;
  return { members: typesOf(answer), content: typesOf(content), fee: typesOf(fee), referenceBlock: typeof attrs.reference_block,
    ownHashInEdits: edits.length > 0 && edits.every(edit => edit.txhash === hash) };
}
