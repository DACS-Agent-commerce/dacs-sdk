import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalize, contentHash, logicalToStorageProgramName, sha256Hex, signedBytes } from '@kynesyslabs/dacs';
import { verifyComponent } from '../src/dacs/listing.mjs';
import { verifyFixtureRecord } from '../src/dacs/fixture-anchors.mjs';
import { BARE_HASH_DOMAIN } from '../src/dacs/signature-domain.mjs';
import { verifyTransactionSignature } from '../src/dacs/transaction-signature.mjs';
import { buildStorageProgramCreatePayload, deriveStorageAddress } from '../src/dacs/wallet-transactions.mjs';
import { JOBS } from './helpers/bilateral-vet-fixture.mjs';
import { NOW, seller } from './helpers/protocol-fixture.mjs';
import { agentFixture, firstPayment } from './helpers/seller-agent-isolated-fixture.mjs';

const worker = fileURLToPath(new URL('./helpers/payment-signing-worker.mjs', import.meta.url));

async function replay() {
  const root = mkdtempSync(join(tmpdir(), 'evidence-'));
  const directory = join(root, 'seller'), file = join(root, 'state.json');
  try {
    mkdirSync(directory, { mode: 0o700 });
    const f = await agentFixture({ directory }), jobId = JOBS[0];
    try {
      assert.equal((await f.agent.commit({ jobId })).status, 'committed');
      const payment = { jobId, txHash: firstPayment, payerPayingKey: f.buyer.claim };
      writeFileSync(file, JSON.stringify({ payment, rows: [...f.anchors.rows], writes: [], messages: [], octets: [], steps: [] }));
    } finally { f.close(); }
    const steps = ['payment saved', 'signature saved', 'signature saved', 'record saved', 'signature saved', 'record saved',
      'signature saved', 'signature saved', 'record saved', 'answer saved'];
    let state;
    for (const step of [...steps, 'replayed']) {
      const child = spawnSync(process.execPath, [...process.execArgv, worker, root, file], { encoding: 'utf8' });
      assert.equal(child.signal, step === 'replayed' ? null : 'SIGKILL', child.stderr);
      state = JSON.parse(readFileSync(file, 'utf8'));
      if (step === 'replayed') assert.equal(child.status, 0, child.stderr);
      else assert.equal(state.steps.at(-1), step);
    }
    assert.deepEqual(state.steps, steps);
    return { ...state, rows: new Map(state.rows) };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

const { rows, messages, octets, writes, answer, replay: repeated } = await replay();

test('stays the same: the signer receives the exact evidence and write bytes across restarts', () => {
  const expected = [];
  for (const address of [answer.evidenceAddress, answer.deliverableAddress, answer.deliveryEvidenceAddress]) {
    const scope = { ...rows.get(address).artifact };
    delete scope.signature;
    delete scope.signatures;
    const hash = sha256Hex(canonicalize(scope));
    if (address !== answer.deliverableAddress) expected.push('dacs-evidence:v1:' + hash);
    expected.push('dacs-chatgpt-plugin/fixture-sr2-write/v1:' + address + ':' + hash);
  }
  assert.deepEqual(octets, expected.map(message => [...Buffer.from(message, 'utf8')]));
});

test('stays the same: the seller signs payment and delivery evidence for a delivered order', () => {
  assert.equal(answer.status, 'delivered');
  for (const address of [answer.evidenceAddress, answer.deliveryEvidenceAddress]) {
    const { artifact } = rows.get(address);
    const bytes = signedBytes('dacs-evidence:v1:', contentHash(artifact));
    assert.equal(verifyComponent({ signedBytes: bytes, signature: artifact.signature }), true);
    assert.ok(messages.includes(Buffer.from(bytes).toString()));
  }
});

test('stays the same: each of the three record writes carries a seller authorization', () => {
  assert.deepEqual(writes, [answer.evidenceAddress, answer.deliverableAddress, answer.deliveryEvidenceAddress]);
  for (const logicalAddress of writes) {
    assert.equal(verifyFixtureRecord(rows.get(logicalAddress), { logicalAddress, expectedWriter: seller.claim }), 'valid');
  }
});

test('stays the same: restarting at each saved step returns the same delivery without another signature', () => {
  assert.deepEqual(repeated, answer);
  assert.equal(new Set(messages).size, messages.length);
  assert.equal(messages.filter(message => message.startsWith('dacs-evidence:v1:')).length, 2);
});

test('stays the same: the evidence storage transaction verifies over its transaction hash', () => {
  const logicalAddress = answer.evidenceAddress, programName = logicalToStorageProgramName(logicalAddress);
  const storageAddress = deriveStorageAddress(seller.address, programName, 1);
  const tx = buildStorageProgramCreatePayload({ from: seller.address, storageAddress, programName, logicalAddress,
    signedListing: rows.get(logicalAddress).artifact, nonce: 1, timestamp: NOW });
  const hash = sha256Hex(JSON.stringify(tx.content));
  const signature = '0x' + Buffer.from(seller.signBytes(Buffer.from(hash))).toString('hex');
  assert.equal(verifyTransactionSignature({ address: seller.address, hash, signature, domain: BARE_HASH_DOMAIN }), true);
});

test('stays the same: only the two evidence signatures use a record domain after payment', () => {
  const evidence = address => 'dacs-evidence:v1:' + contentHash(rows.get(address).artifact);
  const write = address => 'dacs-chatgpt-plugin/fixture-sr2-write/v1:' + address + ':' + contentHash(rows.get(address).artifact);
  assert.deepEqual(messages, [evidence(writes[0]), write(writes[0]), write(writes[1]), evidence(writes[2]), write(writes[2])]);
});
