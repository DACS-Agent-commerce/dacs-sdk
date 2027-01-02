import assert from 'node:assert/strict';

// Each row closes one program after a saved step and starts it again over the same files. One walk takes one group
// through a whole purchase of its own; a row counts only when that purchase has ended as checked.
export const groups = [
  ['prepared', 'consent', 'begin request', 'session claim', 'identity', 'delegation'],
  ['session capability', 'context request', 'vet request', 'vet result', 'checks'],
  ['channel', 'buyer offer', 'seller answer', 'agreed price'],
  ['agreement approval', 'signed agreement', 'commitment'],
  ['payment quote', 'payment sent', 'delivery', 'readback'],
];
// The same moments with the program killed instead of closed. After "payment signed" nobody sends that payment any more, so
// this one ends with the held payment and has a purchase of its own.
export const kills = [
  ['buyer', ['agreement yes', 'payment yes', 'payment sent', 'seller saw the payment']],
  ['buyer', ['payment signed']],
  ['seller', ['payment sent', 'seller saw the payment']],
];
export const sides = ['buyer', 'seller'];
export const pairs = ['two buyers', 'one wallet'];

/**
 * `walk(rows)` returns why a walk is red, or undefined. A red walk is repeated in halves until each red row stands alone, so
 * it hides no other row. If both halves are green, only the rows together are red and each of them says so.
 */
export async function judgeRows(rows, walk) {
  const refusal = await walk(rows);
  if (!refusal || rows.length === 1) return rows.map(row => [row, refusal]);
  const middle = Math.ceil(rows.length / 2);
  const parts = [...await judgeRows(rows.slice(0, middle), walk), ...await judgeRows(rows.slice(middle), walk)];
  return parts.some(([, red]) => red) ? parts : rows.map(row => [row, 'only together: ' + refusal]);
}

// Compare the full history with the person's approvals, including writes
// outside the window when the test was waiting for a particular transaction.
export function checkPurchaseHistory(approved, transactions) {
  const transfers = [], deliveries = [];
  for (const { hash, content } of transactions) {
    if (content.type === 'native') transfers.push([hash, content.from, content.to, content.amount]);
    if (content.type === 'storageProgram' && content.data[1].metadata?.artifactKind === 'Deliverable') {
      deliveries.push([hash, content.data[1].data.jobId]);
    }
  }
  for (const field of ['jobId', 'txHash', 'delivery']) {
    assert.equal(new Set(approved.map(row => row[field])).size, approved.length, field);
  }
  assert.deepEqual(transfers.sort(), approved.map(row => [row.txHash, row.payer, row.payee, row.amountOs]).sort());
  assert.deepEqual(deliveries.sort(), approved.map(row => [row.delivery, row.jobId]).sort());
}
