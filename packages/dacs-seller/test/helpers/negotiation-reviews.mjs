// The CLI reads real private talk files. Open questions use unsigned lifecycle fixtures.
import { readTalkSnapshot as snapshot } from '../../src/dacs/negotiation/store.mjs';

export const reviews = new Map();

export async function readTalkSnapshot(root, name, decisionId) {
  const saved = await snapshot(root, name, decisionId);
  if (saved && decisionId === undefined && reviews.has(saved.directory)) {
    saved.record = structuredClone(reviews.get(saved.directory));
  }
  return saved;
}
