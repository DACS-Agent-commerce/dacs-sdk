// Each case changes only the balance proof of a native send. Apply before signing.
export const unprovedNativeSends = [
  ['no edits', content => { delete content.gcr_edits; }],
  ['empty edits', content => { content.gcr_edits = []; }],
  ['another payee', content => { content.gcr_edits[1].account = '0x' + '99'.repeat(32); }],
  ['another amount', content => {
    const amount = String(BigInt(content.amount) + 1n);
    content.gcr_edits[0].amount = amount;
    content.gcr_edits[1].amount = amount;
  }],
  ['no credit', content => { content.gcr_edits.splice(1, 1); }],
  ['no debit', content => { content.gcr_edits.shift(); }],
];
