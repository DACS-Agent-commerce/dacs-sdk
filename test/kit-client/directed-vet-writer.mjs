import './directed-vet-fixture.mjs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { appendFileSync, readFileSync } from 'node:fs';
import { world } from './directed-vet-world.mjs';
const { contentHash } = await import('@kynesyslabs/dacs');

const [path, step] = process.argv.slice(2);
const stop = () => process.kill(process.pid, 'SIGKILL');
let pause = step === 'race';
const w = await world(path, null, { clear: true }, {
  async verify() {
    if (pause) {
      pause = false;
      process.send('ready');
      await once(process, 'message');
    }
    return true;
  },
  sent({ logicalAddress, record }) {
    const receipt = {
      receiptVersion: '1', substrate: 'demos', finalityProfile: 'test', logicalAddress, writer: record.signature.signer,
      nativeAddress: 'stor-' + '0'.repeat(40), contentHash: contentHash(record), state: 'finalized',
      transactionRef: { kind: 'transaction-hash', value: 'a'.repeat(64) }, observationDisposition: 'established',
      observedAt: 1, blockRef: { id: 'block' }, evidence: { kind: 'local-only', value: 'b'.repeat(64) },
    };
    appendFileSync(path + '.ledger', JSON.stringify(receipt) + '\n');
    if (step === 'sent') stop();
  },
  async receiptOf() {
    if (step === 'race') return null;
    const line = readFileSync(path + '.ledger', 'utf8').split('\n')[0];
    return line ? { from: 'chain', receipt: JSON.parse(line) } : null;
  },
});

const exec = w.db.exec.bind(w.db);
w.db.exec = sql => {
  exec(sql);
  if (sql !== 'COMMIT') return;
  const saved = w.db.prepare('SELECT value FROM directed_vet_rows').get();
  if (!saved) return;
  const row = JSON.parse(saved.value);
  const reviewed = JSON.parse(w.db.prepare('SELECT state FROM operations').get().state).protocol.vet;
  const stage = reviewed ? 'review' : row.receipt ? 'receipt' : row.writing ? 'claim' : row.signature ? 'signature' : 'decision';
  if (stage === step) stop();
};

if (step !== 'restart' && step !== 'race') await assert.rejects(w.context(), { code: 'vet_signature_required' });
const initialLookups = w.state.lookups;
const result = await w.joined.signature(w.get(), new Uint8Array(64).fill(1));
assert.equal(result.message, null);
assert.equal(result.operation.status, 'agreement_pending');
assert.equal(w.state.reads, 0);
assert.equal(w.state.lookups, initialLookups + 1);
process.stdout.write(String(initialLookups));
w.db.close();
if (process.connected) process.disconnect();
