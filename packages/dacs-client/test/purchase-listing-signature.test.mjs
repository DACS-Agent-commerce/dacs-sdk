import { buyer as fixtureBuyer } from '../../dacs-seller/test/helpers/protocol-fixture.mjs';
const buyer = { ...fixtureBuyer, signHex: message => '0x' + fixtureBuyer.signBytes(Buffer.from(message)).toString('hex') };
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createEphemeralWallet } from './fixtures/wallet.mjs';

const childPath = new URL('./helpers/listing-recheck-child.mjs', import.meta.url);
const values = [1, 0, 63, 64, 65, 66].map((size) => Buffer.alloc(size).toString('base64url'));
values.push('!' + Buffer.alloc(64).toString('base64url').slice(1));

async function restart(input) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const child = fork(childPath, [], { env, execArgv: [] });
  let result;
  child.once('message', (message) => { result = message; });
  child.send(input);
  const [code, signal] = await once(child, 'exit');
  assert.deepEqual([code, signal], [null, 'SIGKILL']);
  assert.ok(result);
  return result;
}

for (const before of [true, false]) {
  test(`a damaged Listing signature ${before ? 'before' : 'after'} approval holds the purchase across restarts`, async (t) => {
    const directory = mkdtempSync(join(tmpdir(), 'listing-recheck-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const existing = { directory, wallet: { address: buyer.address, claim: buyer.claim } };
    const saved = await restart({ existing });
    const run = (step, options) => restart({ existing, saved, step, ...options });
    const signApproval = async () => {
      const { challengeId, message } = await run('ask');
      return { challengeId, signature: buyer.signHex(message) };
    };
    let approval = before ? null : await signApproval();
    const step = before ? 'ask' : 'handoff';
    for (const value of values) {
      await run(step, { value, approval });
      approval = null;
      await run(step, { value });
    }
    if (before) await run('approve', { approval: await signApproval() });
    await run('handoff');
    await run('readback');
  });
}

function damagedSigners(goodSigner) {
  const prefix = 'did:demos:agent:';
  const body = goodSigner.slice(prefix.length);
  const letter = body.search(/[a-f]/);
  assert.ok(letter >= 0);
  const upper = prefix + body.slice(0, letter) + body[letter].toUpperCase() + body.slice(letter + 1);
  return [
    [goodSigner + '0', 'rejected at step 9: signer-not-in-identity'],
    [goodSigner + 'zz', 'rejected at step 9: signer-not-in-identity'],
    [upper, 'rejected at step 9: signer-not-in-identity'],
    [goodSigner + '?a=b', 'rejected at step 9: signer-control-invalid'],
  ];
}

for (const before of [true, false]) {
  test(`a damaged Listing signer ${before ? 'before' : 'after'} approval holds the purchase across restarts`, async (t) => {
    const directory = mkdtempSync(join(tmpdir(), 'listing-signer-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const existing = { directory, wallet: { address: buyer.address, claim: buyer.claim } };
    const saved = await restart({ existing });
    const run = (step, options) => restart({ existing, saved, step, ...options });
    const signApproval = async () => {
      const { challengeId, message } = await run('ask');
      return { challengeId, signature: buyer.signHex(message) };
    };
    let approval = before ? null : await signApproval();
    const step = before ? 'ask' : 'handoff';
    for (const [signer, expectDetail] of damagedSigners(saved.listing.signature.signer)) {
      await run(step, { signer, expectDetail, approval });
      approval = null;
      await run(step, { signer, expectDetail });
    }
    if (before) await run('approve', { approval: await signApproval() });
    await run('handoff');
    await run('readback');
  });
}

for (const before of [true, false]) {
  for (const [name, changeOf] of [
    ['other content hash', () => ({ changed: true })],
    ['other content hash with a damaged signer', (signer) => ({ changed: true, signer: signer + '0' })],
    ['changed owner', () => ({ otherOwner: createEphemeralWallet().address })],
    ['changed owner with a damaged signer', (signer) => ({ otherOwner: createEphemeralWallet().address, signer: signer + '0' })],
  ]) {
    test(`${name} ${before ? 'before' : 'after'} approval still ends the unpaid purchase`, async (t) => {
      const directory = mkdtempSync(join(tmpdir(), 'listing-end-'));
      t.after(() => rmSync(directory, { recursive: true, force: true }));
      const existing = { directory, wallet: { address: buyer.address, claim: buyer.claim } };
      const saved = await restart({ existing });
      const run = (step, options) => restart({ existing, saved, step, ...options });
      const approval = before ? null : await run('ask').then(({ challengeId, message }) => ({ challengeId, signature: buyer.signHex(message) }));
      await run(before ? 'ask' : 'handoff', { ...changeOf(saved.listing.signature.signer), approval });
    });
  }
}
