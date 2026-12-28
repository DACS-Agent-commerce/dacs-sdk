// The client's offline demo transport writes the history under a seller job pass.
import { createWorld, NOW } from '../../../dacs-client/test/helpers/native-create-world.mjs';
import { releaseNetworkInfo } from '../../../dacs-client/test/helpers/network-info.mjs';
import { BOUND_PIN_VERSION } from '../../../dacs-client/test/helpers/transport-boundary.mjs';
import { setPurchaseAdmission } from '../../../dacs-client/test/helpers/effect-boundary-fixture.mjs';
import { passContext, runInPassContext } from '../../../dacs-client/src/wallet/pass-context.mjs';
import { createReopenGrants } from '../../../dacs-client/src/wallet/withheld-reopen-grants.mjs';
import { buildStorageProgramCreatePayload, deriveStorageAddress } from '../../../dacs-client/src/dacs/wallet-transactions.mjs';
import assert from 'node:assert/strict';
import { canonicalize, contentHash, logicalToStorageProgramName, sha256Hex } from '@kynesyslabs/dacs';
import { keepVetCleanupReads, vetCleanupReader } from '../../src/devnet-demo/vet-cleanup-read.mjs';

function journal() {
  const rows = new Map(), writes = [], locks = new Set();
  return { rows, writes, locks,
    get: async key => structuredClone(rows.get(key) ?? null),
    entries: async () => structuredClone([...rows]),
    put: async (key, value) => { rows.set(key, structuredClone(value)); writes.push(key); },
    withOwnedOrAcquiredLane(key, work) { return locks.has(key) ? work() : this.withWalletLock(key, work); },
    async withWalletLock(key, work) {
      assert.ok(!locks.has(key));
      locks.add(key);
      try { return await work(); } finally { locks.delete(key); }
    } };
}

async function recordPass(world, source, operationId, tx, stop) {
  let confirmed = false;
  source.appendUnderLock = async (lane, key, record) => {
    assert.ok(source.locks.has(lane));
    assert.ok(!source.rows.has(key));
    source.rows.set(key, structuredClone(record));
    if (stop === 'signed-held' && record.state === 'signed') setPurchaseAdmission('held');
    else if (record.state === stop && ['signed', 'confirm-started'].includes(stop)) throw new Error('TEST interrupted save');
  };
  const pass = passContext({ operationClass: 'job-create', operationId, currentAuthorization: () =>
    confirmed ? stop !== 'dispatch-withheld' : stop !== 'confirm-withheld' });
  await runInPassContext(pass, async () => {
    const lease = await world.lease();
    try {
      if (stop === 'signed' || stop === 'confirm-started') {
        await assert.rejects(world.confirm(tx), { code: 'eb_persist_failed' });
      } else if (stop === 'signed-held') {
        await assert.rejects(world.confirm(tx), { code: 'profile_not_admitted' });
      } else if (stop === 'confirm-withheld') {
        await assert.rejects(world.confirm(tx), { code: 'context_authorization_refused' });
      } else {
        const answer = await world.confirm(tx);
        confirmed = true;
        if (stop === 'dispatch-withheld') {
          await assert.rejects(world.broadcast(lease, answer, tx.hash), { code: 'context_authorization_refused' });
        }
      }
    } finally { await world.release(lease); }
  });
  assert.deepEqual(world.sent.broadcasts, []);
}

// A later pass over the same signed bytes: the wallet reopens its withheld CREATE, as a job continuation asks it to.
async function recordReopenedPass(world, source, grants, operationId, tx, stop) {
  source.appendUnderLock = async (lane, key, record) => {
    assert.ok(source.locks.has(lane));
    assert.ok(!source.rows.has(key));
    source.rows.set(key, structuredClone(record));
    if (record.state === stop && stop === 'confirm-started') throw new Error('TEST interrupted save');
  };
  const capability = grants.register({ operationId, lane: world.laneKey, hash: tx.hash, operationClass: 'job-create',
    currentAuthorization: () => stop !== 'confirm-withheld' });
  await assert.rejects(world.capability.reopenWithheldBroadcast({ capability, signRpc: async (message) => world.wallet.signText(message) }),
    { code: stop === 'confirm-started' ? 'eb_persist_failed' : 'context_authorization_refused' });
  assert.deepEqual(world.sent.broadcasts, []);
}

// The two journals of a Vet publication. The fixture authenticates only its own saved projection.
export async function withheldVet({ writer: hostWriter, logicalAddress = 'dacs2:composite:01J8N4YV7YVYQ4DB7M8TWWWWWW:seller',
  stop = 'confirm-withheld', repeat = false, supersedes } = {}) {
  const source = journal(), kept = journal(), wallet = 'demo/wallet/test';
  const grants = repeat ? createReopenGrants() : null;
  // A wallet reopens a CREATE only on a node that names its reference block rule.
  const world = createWorld({ journal: source, ...(grants ? { reopenGrants: { consume: grants.consume }, networkInfoAnswer: () => releaseNetworkInfo() } : {}), answer: message => message === 'confirmTx' && stop === 'confirm-unknown'
    ? { result: 200, response: { data: { valid: false } }, extra: null, require_reply: false } : undefined });
  const { address: owner, claim: writer } = world.wallet, jobId = logicalAddress.split(':')[2], artifactKind = 'CompositeVerificationRecord';
  const lane = world.laneKey, [network, chainIdentity] = JSON.parse(lane.slice('devnet/native-wallet/'.length));
  const pins = { network, chainIdentity, pinVersion: BOUND_PIN_VERSION };
  const key = 'demo/artifact/' + sha256Hex(canonicalize([network, chainIdentity, writer, logicalAddress]));
  const artifact = { recordVersion: '1', jobId, evaluatedParty: writer, bundleHash: 'a'.repeat(64), requirementHash: 'b'.repeat(64),
    freshness: [], supplementary: [], dealSpecific: [], overallDecision: 'pass', generatedAt: NOW,
    signature: { algorithm: 'ed25519', signer: writer, value: Buffer.alloc(64).toString('base64url') } };
  const input = { writer, logicalAddress, artifactKind, artifact };
  const profile = world.capability.profile('https://wallet.test');
  const { policy, authority } = profile.demoArtifactPublication;
  const artifactBinding = { version: '1', policy, authority, jobId, logicalAddress, writer, artifactKind };
  const programName = logicalToStorageProgramName(logicalAddress), storageAddress = deriveStorageAddress(owner, programName, 1, '');
  const tx = buildStorageProgramCreatePayload({ from: owner, storageAddress, programName, logicalAddress, signedListing: artifact, nonce: 1, timestamp: NOW });
  // Signed bytes name their reference block; a wallet reopens no others.
  Object.assign(tx.content, { network, chainIdentity, ...(repeat ? { reference_block: 0 } : {}) });
  Object.assign(tx.content.data[1].metadata, { artifactKind, artifactBinding, contentHash: contentHash(artifact), networkBinding: profile.transportBinding });
  const hash = sha256Hex(JSON.stringify(tx.content)), transfer = 'devnet/native-transfer/' + hash;
  tx.hash = hash;
  tx.signature = { type: 'ed25519', data: world.wallet.signHex(hash) };
  const operationId = supersedes ? 'demo/replacement/' + supersedes.hash : key;
  try {
    if (repeat) await recordPass(world, source, operationId, tx, 'confirm-withheld');
    if (repeat) await recordReopenedPass(world, source, grants, operationId, tx, stop);
    else await recordPass(world, source, operationId, tx, stop);
  } finally { setPurchaseAdmission('held'); }
  const history = () => [...source.rows].filter(([name]) => name.startsWith('eb/')).map(([, value]) => value);
  assert.equal(history().at(-1).state, stop);
  source.writes.length = 0;
  kept.rows.set(key, { input, inputHash: sha256Hex(canonicalize(input)), transaction: { content: structuredClone(tx.content) },
    stage: 'issued', ...(supersedes ? { supersedes } : {}) });
  const scope = { jobId, seller: writer, state: 'compensating', vetAddresses: { seller: logicalAddress, buyer: 'other' } };
  const released = new Set();
  const request = { hash, content: { logicalAddress } }, approvalHash = sha256Hex(canonicalize(request));
  // As on the durable journal, a second caller of the approval queue waits for its turn. The host reads both Vet addresses at once.
  let turn = Promise.resolve();
  const approvalQueue = work => {
    const next = turn.then(() => kept.withWalletLock('approvals', work));
    turn = next.catch(() => {});
    return next;
  };
  const publication = {
    async approvedCreateRequests({ writesTo, asked }) {
      return writesTo === logicalAddress && asked ? [{ request, approvalHash, approved: true }] : [];
    },
    pins, owner, claim: writer, journal: kept, source, keyFor: () => key,
    approvalQueue,
    underPublicationLocks: (address, work) => source.withWalletLock(lane, () => kept.withWalletLock(key, work)),
    retainedValidInVetMode: () => true,
    async authenticate(row, signed) {
      assert.deepEqual(signed, tx);
      assert.ok(source.locks.has(lane) && kept.locks.has(key));
      return { request, approvalHash };
    },
    async releaseRecordedUnsent(request) {
      assert.equal(request.hash, hash);
      assert.ok(source.rows.get(transfer)?.vetClose);
      released.add(hash);
    },
  };
  const register = (anchor = {}, fallback = async () => ({ status: 'indeterminate' }), unsignedProof = async () => null) => {
    keepVetCleanupReads(anchor, () => ({ writer: hostWriter ?? writer, readRetained: (_, input) => fallback(input),
      unsignedProof }), publication);
    return vetCleanupReader(anchor, () => scope);
  };
  const read = () => register().readRetained({ logicalAddress });
  return { register, read, history, sent: world.sent, kept, source, key, transfer, lane, hash, wallet, tx, released, scope, publication };
}
