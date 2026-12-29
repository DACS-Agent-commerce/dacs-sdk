import test from 'node:test';
import assert from 'node:assert/strict';
import { savedPurchase } from './helpers/issuance-handoff-world.mjs';
import { OperationError } from '../src/client-errors.mjs';

const unsent = 'proven-unsent';
const listing = { reason: 'listing_recheck_unavailable' };
const replaceData = (w, seq, data) => w.edit('UPDATE operation_events SET data = ? WHERE seq = ?', JSON.stringify(data), seq);
const replaceProtocol = (w, patch) => {
  const state = w.current().state;
  Object.assign(state.protocol, patch);
  w.edit('UPDATE operations SET state = ?', JSON.stringify(state));
};

test('a guard that runs out of time after armPayment leaves only its own prepared key readable', async t => {
  const w = await savedPurchase(t);
  await w.approve();
  const expires = Date.parse(w.operation.expiresAt);
  await assert.rejects(w.prepareGuard(() => { w.now = expires - 60000; }), { code: 'payment_time_too_short' });
  assert.equal(w.events().at(-1).type, 'payment_handoff');
  const key = w.key(), row = w.rows.get(key);
  assert.deepEqual(row, { operationId: w.current().id, createHash: w.proof.agreementCreate.txHash,
    nonce: w.coords().expectedNonce, requestHash: w.coords().payloadHash, stage: 'prepared' });
  await w.check(unsent, false);
  w.now = expires + 1;
  await w.check(unsent, false);
  w.now = undefined;
  for (const other of [{ stage: 'key-called' }, { ...row, stage: 'key-called' }, { ...row, stage: 'key-closed',
    code: 'payment_refused_before_signature', causeCode: 'declined' }, { ...row, operationId: 'other' },
    { ...row, requestHash: '0'.repeat(64) }, { ...row, nonce: row.nonce + 1 }, { ...row, createHash: '0'.repeat(64) },
    { ...row, extra: true }]) {
    w.rows.set(key, other);
    await w.check(null);
  }
  w.rows.delete(key);
  w.rows.set(key + '-other', row);
  await w.check(null);
  w.rows.set(key, row);
  await w.check(null);
  w.rows.delete(key + '-other');
  await w.check(unsent);
  const { journal } = w.config.dacsProtocol.nativeAgreementPayment, get = journal.get;
  journal.get = name => name === key ? undefined : get(name);
  await w.check(null);
  journal.get = get;
  w.rows.delete(key);
  journal.get = name => name === key ? row : get(name);
  await w.check(null);
});

test('stopping after the prepared write saves no guard and does not permit a second delivery', async t => {
  const w = await savedPurchase(t);
  await w.approve();
  await assert.rejects(w.prepareGuard(() => { w.stop = true; }), { code: 'writes_stopped' });
  w.stop = false;
  assert.equal(w.rows.get(w.key()).stage, 'prepared');
  await w.check(unsent);
  assert.equal((await w.handoff()).payload, null);
  assert.equal((await w.report('declined')).verification.outcome, 'no_transaction_reported');
  await w.check(unsent);
  replaceProtocol(w, { nativePaymentRequestHash: w.coords().payloadHash });
  await w.check(null);
});

for (const mismatch of ['missing lookup', 'request-taken lookup', 'unexpected lookup', 'missing scan row']) {
  test('a stopped report stays held on a locked payment key disagreement: ' + mismatch, async t => {
    const w = await savedPurchase(t);
    await w.approve();
    await assert.rejects(w.prepareGuard(() => { w.stop = true; }), { code: 'writes_stopped' });
    w.stop = false;
    w.record('wallet_error', { message: 'declined', code: 'declined' });
    const key = w.key(), prepared = w.rows.get(key);
    const { stage, ...own } = prepared;
    assert.equal(stage, 'prepared');
    if (mismatch === 'unexpected lookup') w.rows.delete(key);
    await w.check(unsent);

    const { journal } = w.config.dacsProtocol.nativeAgreementPayment;
    const { get, entries, withWalletLock } = journal;
    let disagreements = 0;
    journal.withWalletLock = (name, work) => withWalletLock(name, async () => {
      if (name !== w.nativeKey) return work();
      if (mismatch === 'missing scan row') {
        journal.entries = async () => {
          journal.entries = entries; // The final snapshot still agrees.
          disagreements++;
          return (await entries()).filter(([k]) => k !== key);
        };
      } else {
        journal.get = async k => {
          if (k !== key) return get(k);
          disagreements++;
          if (mismatch === 'missing lookup') return undefined;
          if (mismatch === 'unexpected lookup') return prepared;
          return { ...own, call: { stage: 'request-taken', requestId: 'test', requestHash: own.requestHash, nonce: own.nonce } };
        };
      }
      try { return await work(); } finally { journal.get = get; journal.entries = entries; }
    });
    await w.check(null);
    assert.equal(disagreements, 4); // Issuance and payment checks, before and after reopen.
  });
}

// Under the payer lock the journal is listed three times: for the transfer rows, the dispatch history and the final snapshot.
async function checkEveryLockedScan(w, change) {
  const { journal } = w.config.dacsProtocol.nativeAgreementPayment;
  const { entries, withWalletLock } = journal;
  for (const scan of ['transfer rows', 'dispatch history', 'final snapshot']) {
    let changed = 0;
    journal.withWalletLock = (name, work) => withWalletLock(name, async () => {
      if (name !== w.nativeKey) return work();
      let left = ['transfer rows', 'dispatch history', 'final snapshot'].indexOf(scan);
      journal.entries = async () => {
        const rows = await entries();
        if (left-- !== 0) return rows;
        changed++;
        return change(rows);
      };
      try { return await work(); } finally { journal.entries = entries; }
    });
    try { await w.check(null); } finally { journal.withWalletLock = withWalletLock; }
    assert.ok(changed >= 2, scan); // The issuance check runs before and after reopen. A guarded payment stops before the lock.
  }
}

for (const mismatch of ['omits the key', 'shows another uncalled key', 'adds an absent key', 'adds a second key of this purchase']) {
  test('a stopped report stays held when any one locked scan ' + mismatch, async t => {
    const w = await savedPurchase(t);
    await w.approve();
    await assert.rejects(w.prepareGuard(() => { w.stop = true; }), { code: 'writes_stopped' });
    w.stop = false;
    w.record('wallet_error', { message: 'declined', code: 'declined' });
    const key = w.key(), prepared = w.rows.get(key), { stage, ...own } = prepared;
    assert.equal(stage, 'prepared');
    if (mismatch === 'adds an absent key') w.rows.delete(key);
    await w.check(unsent);
    const taken = { ...own, call: { stage: 'request-taken', requestId: 'test', requestHash: own.requestHash, nonce: own.nonce } };
    await checkEveryLockedScan(w, rows => {
      if (mismatch === 'omits the key') return rows.filter(([k]) => k !== key);
      if (mismatch === 'shows another uncalled key') return rows.map(([k, row]) => [k, k === key ? taken : row]);
      return [...rows, [mismatch === 'adds an absent key' ? key : key + '-other', prepared]];
    });
    await w.check(unsent);
  });
}

test('a completed guarded refusal stays held when any one locked scan omits its closed key', async t => {
  const w = await savedPurchase(t);
  await w.approve();
  await w.prepareGuard();
  const code = 'payment_refused_before_signature', key = w.key();
  w.rows.set(key, { ...w.rows.get(key), stage: 'key-closed', code, causeCode: 'sdk_error' });
  w.record('wallet_error', { message: 'declined', code });
  assert.equal((await w.report(code)).verification.outcome, 'no_transaction_reported');
  await w.check(unsent, false);
  await checkEveryLockedScan(w, rows => rows.filter(([k]) => k !== key));
  await w.check(unsent, false);
});

test('an ordinary handoff has no answer when only its dispatch history scan omits the prepared key', async t => {
  const w = await savedPurchase(t);
  await w.approve();
  await assert.rejects(w.prepareGuard(() => { w.stop = true; }), { code: 'writes_stopped' });
  w.stop = false;
  await w.check(unsent);
  const { journal } = w.config.dacsProtocol.nativeAgreementPayment, { entries, get } = journal, key = w.key();
  // The first lookup of the key separates the first scan from the transfer rows (1) and the dispatch history (2).
  let scans = -1, changed = 0;
  journal.get = async name => { if (name === key) scans = 0; return get(name); };
  journal.entries = async () => {
    const rows = await entries();
    if (scans < 0 || ++scans !== 2) return rows;
    scans = -1;
    changed++;
    return rows.filter(([k]) => k !== key);
  };
  try { await w.check(null); } finally { Object.assign(journal, { entries, get }); }
  assert.equal(changed, 4); // Issuance and payment checks, before and after reopen.
});

test('restoring buyer access after a saved refusal permits readback without handing out a payment', async t => {
  const reason = 'buyer_access_closed';
  const w = await savedPurchase(t, { recheckCommitment: async () => {
    w.denied = true;
    throw new OperationError(reason, 'buyer access closed during the recheck');
  } });
  await w.approve(true);
  const answer = await w.handoff();
  assert.equal(answer.refused, reason);
  assert.equal(answer.payload, null);
  const [recheck, refusal] = w.events().slice(-2);
  assert.equal(recheck.type, 'commitment_recheck_refused');
  assert.deepEqual(recheck.data, { stage: 'handoff', reason });
  const { type, data, seq } = refusal;
  assert.equal(type, 'handoff_refused');
  assert.deepEqual(data, { reason });
  await w.check(null);
  w.denied = false;
  await w.check('never-issued');
  assert.equal(w.current().status, 'approved');
  assert.equal(w.coords(), null);
  assert.equal(w.events().some(e => e.type === 'payment_handoff'), false);
  replaceData(w, seq, { reason, gate: 'post-sign' });
  await w.check(null);
});

test('a refused listing check followed by one complete handoff is readable', async t => {
  const w = await savedPurchase(t);
  assert.equal((await w.approve(true)).refused, listing.reason);
  await w.check('never-issued');
  assert.ok((await w.handoff()).payload);
  assert.deepEqual(w.events().slice(-3).map(e => e.type), ['approved', 'handoff_refused', 'payment_handoff']);
  await w.check(unsent);
  const refusal = w.events().at(-2);
  for (const [type, data] of [['handoff_readback_only', { reason: 'native payment delivery already issued', payloadHash: w.coords().payloadHash }],
    ['handoff_not_issued', {}], ['handoff_refused_extra', listing]]) {
    w.edit('UPDATE operation_events SET type = ?, data = ? WHERE seq = ?', type, JSON.stringify(data), refusal.seq);
    await w.check(null);
  }
  w.edit('UPDATE operation_events SET type = ? WHERE seq = ?', 'handoff_refused', refusal.seq);
  replaceData(w, refusal.seq, {});
  await w.check(null);
  replaceData(w, refusal.seq, listing);
  w.record('handoff_refused', listing);
  await w.check(null);
});

async function checkWalletProof(w, status) {
  for (const relay of ['signed', undefined]) {
    w.relay = relay;
    await w.check(null);
  }
  w.relay = 'unsigned';
  await w.check(status);
  // An unsigned answer outside the payer lane cannot override a signed one inside.
  const { journal } = w.config.dacsProtocol.nativeAgreementPayment;
  const lock = journal.withWalletLock;
  journal.withWalletLock = (key, work) => lock(key, async () => {
    if (key !== w.nativeKey) return work();
    w.relay = 'signed';
    try { return await work(); } finally { w.relay = 'unsigned'; }
  });
  try { await w.check(null); } finally { journal.withWalletLock = lock; }
}

for (const code of ['declined', undefined]) {
  test('a stopped wallet report ' + (code ? 'with a code' : 'without a code') + ' still needs fresh wallet proof', async t => {
    const w = await savedPurchase(t);
    await w.approve();
    const result = await w.report(code);
    assert.equal(result.verification.outcome, 'no_transaction_reported');
    const [error, proof] = w.events().slice(-2);
    assert.deepEqual([error.type, proof.type], ['wallet_error', 'handoff_not_issued']);
    await w.check(unsent);
    w.relay = 'signed';
    await w.check(null);
    w.relay = 'unsigned';
    w.node.nonce++;
    await w.check(null);
    w.node.nonce--;
    w.rows.set(w.key(), { stage: 'key-called' });
    await w.check(null);
    w.rows.delete(w.key());
    replaceData(w, proof.seq, { code: 'other' });
    await w.check(null);
    replaceData(w, proof.seq, { ...proof.data, gate: 'post-sign' });
    await w.check(null);
    replaceData(w, proof.seq, proof.data);
    replaceData(w, error.seq, { ...error.data, hashNamed: false });
    await w.check(null);
    replaceData(w, error.seq, error.data);
    w.edit('DELETE FROM operation_events WHERE seq = ?', proof.seq);
    await checkWalletProof(w, unsent);
    for (const bad of [{ hashNamed: true }, { txHash: 'a'.repeat(64) }, { txHash: '' }, { message: 'x'.repeat(201) },
      { message: 0 }, { code: 'BAD' }, { gate: 'post-sign' }]) {
      replaceData(w, error.seq, { ...error.data, ...bad });
      await w.check(null);
    }
    w.edit('UPDATE operation_events SET type = ?, data = ? WHERE seq = ?', proof.type, JSON.stringify(proof.data), error.seq);
    await w.check(null);
  });
}

test('a report retried after a busy journal can leave two errors and one lookup', async t => {
  const w = await savedPurchase(t);
  await w.approve();
  w.record('wallet_error', { message: 'declined', code: 'declined' });
  assert.equal((await w.report('declined')).verification.outcome, 'no_transaction_reported');
  assert.deepEqual(w.events().slice(-3).map(e => e.type), ['wallet_error', 'wallet_error', 'handoff_not_issued']);
  await checkWalletProof(w, unsent);
  w.node.nonce++;
  await w.check(null);
  w.node.nonce--;
  w.record('wallet_unknown', {});
  await w.check(null);
});

for (const second of ['declined', undefined]) {
  test('overlapping reports with ' + (second ? 'identical codes' : 'one omitted code') + ' can finish separately', async t => {
    const w = await savedPurchase(t);
    await w.approve();
    w.record('wallet_error', { message: 'first', code: 'declined' });
    w.record('wallet_error', { message: 'second', ...(second ? { code: second } : {}) });
    w.record('handoff_not_issued', { code: 'declined' });
    w.record('handoff_not_issued', second ? { code: second } : {});
    await checkWalletProof(w, unsent);
    const { seq } = w.events().at(-1);
    replaceData(w, seq, { code: 'other' });
    await w.check(null);
    replaceData(w, seq, second ? { code: second } : {});
    w.record('handoff_not_issued', { code: 'declined' });
    await w.check(null);
  });
}

test('an error while awaiting approval cannot explain a later handoff lookup', async t => {
  const w = await savedPurchase(t);
  assert.equal((await w.report('declined')).verification, null);
  assert.equal(w.events().at(-1).type, 'wallet_error');
  await checkWalletProof(w, 'never-issued');
  await w.approve();
  await checkWalletProof(w, unsent);
  w.record('handoff_not_issued', { code: 'declined' });
  await w.check(null);
});

test('repeated handoff returns no payload and records exactly the saved hash and readback reason', async t => {
  const w = await savedPurchase(t);
  await w.approve();
  for (let i = 0; i < 2; i++) {
    const again = await w.handoff();
    assert.equal(again.payload, null);
    assert.equal(again.refused, 'native_payment_already_issued');
  }
  const { seq, type, data } = w.events().at(-1);
  assert.equal(type, 'handoff_readback_only');
  assert.equal(data.payloadHash, w.coords().payloadHash);
  await w.check(unsent);
  for (const bad of [{}, { ...data, payloadHash: 'f'.repeat(64) }, { ...data, reason: 'unknown' }, { ...data, nonceFence: 1 }]) {
    replaceData(w, seq, bad);
    await w.check(null);
  }
  replaceData(w, seq, data);
  w.record('handoff_readback_only_extra', data);
  await w.check(null);
});

test('a refusal needs an approved buyer, the exact pre-handoff data and no wallet evidence', async t => {
  const w = await savedPurchase(t);
  await w.approve(true);
  const { seq } = w.events().at(-1);
  const cancelled = { reason: 'payment_terms_cancelled', expectedNonce: w.proof.agreementCreate.nonce + 1 };
  for (const bad of [{}, { reason: 'unknown' }, { reason: 'payment_terms_cancelled', gate: 'post-sign', payloadHash: '0'.repeat(64) },
    { reason: 'payment_terms_cancelled' }, { ...cancelled, expectedNonce: -1 }, { ...listing, gate: null },
    { ...listing, nonceFence: 1 }, { ...listing, createHash: w.proof.agreementCreate.txHash }, { ...listing, payloadHash: 'a'.repeat(64) }]) {
    replaceData(w, seq, bad);
    await w.check(null);
  }
  for (const data of [listing, cancelled, { reason: 'buyer_access_closed' },
    { reason: 'seller_receipt_reservation_insufficient' }, { reason: 'network_identity_unverified' }]) {
    replaceData(w, seq, data);
    await w.check('never-issued');
  }
  replaceData(w, seq, listing);
  const approved = w.events().at(-2);
  w.edit('UPDATE operation_events SET type = ?, data = ? WHERE seq = ?', 'handoff_refused', JSON.stringify(listing), approved.seq);
  w.edit('UPDATE operation_events SET type = ?, data = ? WHERE seq = ?', 'approved', JSON.stringify(approved.data), seq);
  await w.check(null);
  w.edit('UPDATE operation_events SET type = ?, data = ? WHERE seq = ?', 'approved', JSON.stringify(approved.data), approved.seq);
  w.edit('UPDATE operation_events SET type = ?, data = ? WHERE seq = ?', 'commitment_recheck_refused',
    JSON.stringify({ stage: 'handoff', reason: 'commitment_unverified' }), seq);
  w.record('handoff_refused', { reason: 'commitment_unverified' });
  await w.check('never-issued');
  replaceData(w, seq + 1, { reason: 'agreement_unverified' });
  await w.check(null);
  w.edit('UPDATE operation_events SET type = ?, data = ? WHERE seq = ?', 'wallet_error', '{"message":"error"}', seq);
  replaceData(w, seq + 1, listing);
  await checkWalletProof(w, 'never-issued');
  w.edit('UPDATE operation_events SET type = ?, data = ? WHERE seq = ?', 'handoff_refused', JSON.stringify(listing), seq);
  replaceProtocol(w, { nativePaymentLaneIssued: false });
  await w.check(null);
});

test('a refusal cannot precede approval or belong to an earlier purchase stage', async t => {
  const w = await savedPurchase(t);
  w.record('handoff_refused', listing);
  await w.check(null);
  const state = w.current().state;
  delete state.protocol.commitment;
  delete state.protocol.sellerReceipt;
  state.protocol.stage = 'agreement-anchored';
  w.edit('UPDATE operations SET status = ?, state = ?', 'agreement_pending', JSON.stringify(state));
  w.edit('DELETE FROM operation_events WHERE type = ?', 'protocol_commitment');
  w.edit('UPDATE operation_events SET seq = seq - 1 WHERE type = ?', 'handoff_refused');
  await w.check(null);
});

test('the session can end between arming and saving a guard', async t => {
  const w = await savedPurchase(t, { session: true });
  await w.approve();
  await assert.rejects(w.prepareGuard(() => { w.now = Date.parse(w.operation.expiresAt); }), { code: 'session_key_expired' });
  assert.equal(w.rows.get(w.key()).stage, 'prepared');
  await w.check(unsent, false);
});

test('interruption after the prepared write and changed approved values on retry save no guard', async t => {
  const w = await savedPurchase(t, { session: true });
  await w.approve();
  const stopped = Error('interrupted after write');
  await assert.rejects(w.prepareGuard(() => { throw stopped; }), stopped);
  const { sessionBegin } = w.current().state.protocol;
  sessionBegin.approvalSnapshot.bindingDigest = 'f'.repeat(64);
  replaceProtocol(w, { sessionBegin });
  await assert.rejects(w.prepareGuard(), { code: 'approval_scope_changed' });
  assert.equal(w.events().at(-1).type, 'payment_handoff');
  assert.equal(w.rows.get(w.key()).stage, 'prepared');
  await w.check(unsent);
});

for (const when of ['after', 'before']) {
  test('a refusal interrupted ' + when + ' the guard needs a completed retry and the exact closed key to prove non-issuance', async t => {
    const w = await savedPurchase(t);
    await w.approve();
    const code = 'payment_refused_before_signature', error = { message: 'declined', code };
    if (when === 'before') w.record('wallet_error', error);
    await w.prepareGuard();
    const key = w.key(), prepared = w.rows.get(key);
    const closed = { ...prepared, stage: 'key-closed', code, causeCode: 'sdk_error' };
    w.rows.set(key, closed);
    if (when === 'after') w.record('wallet_error', error);
    await w.check(null);
    assert.equal((await w.report(code)).verification.outcome, 'no_transaction_reported');
    const [retry, result] = w.events().slice(-2);
    assert.deepEqual([retry.type, retry.data, result.type, result.data], ['wallet_error', error, 'handoff_not_issued', { code }]);
    await w.check(unsent, false);

    w.rows.delete(key);
    await w.check(null);
    for (const row of [prepared, { ...closed, requestHash: '0'.repeat(64) }, { ...closed, code: 'declined' }]) {
      w.rows.set(key, row);
      await w.check(null);
    }
    w.rows.set(key, closed);
    w.relay = 'signed';
    await w.check(null);
    w.relay = 'unsigned';
    w.node.nonce++;
    await w.check(null);
    w.node.nonce--;
    replaceData(w, result.seq, { code: 'declined' });
    await w.check(null);
    replaceData(w, retry.seq, { ...error, code: 'declined' });
    await w.check(null);
    replaceData(w, retry.seq, error);
    replaceData(w, result.seq, { code });
    await w.check(unsent, false);
    w.record('wallet_error', error); // An older result cannot complete a later report.
    await w.check(null);
  });
}

test('a refusal after the wallet guard contradicts even the retained closed-key proof', async t => {
  const w = await savedPurchase(t);
  await w.approve();
  await w.prepareGuard();
  const code = 'payment_refused_before_signature';
  w.rows.set(w.key(), { ...w.rows.get(w.key()), stage: 'key-closed', code, causeCode: 'TEST-declined' });
  assert.equal((await w.report(code)).verification.outcome, 'no_transaction_reported');
  await w.check(unsent, false);
  w.record('handoff_refused', { reason: 'payment_terms_cancelled', gate: 'post-sign' });
  await w.check(null);
});
