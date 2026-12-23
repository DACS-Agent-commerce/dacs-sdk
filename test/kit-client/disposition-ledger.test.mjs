// The shared installed node's one ledger over HTTPS, read back after a reopen, and the counts and CREATE-to-approval pairing a
// purchase's disposition is checked with. No seller host or buyer world runs here: two run-time signers write through the node.
import test from 'node:test';
import assert from 'node:assert/strict';
import { X509Certificate, createPublicKey } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { connect } from 'node:tls';
import { dirname, isAbsolute, join } from 'node:path';
import { canonicalize, contentHash, fixedPriceAgreementLogicalAddress, logicalToStorageProgramName, sha256Hex } from '@kynesyslabs/dacs';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { buildNativeTransferPayload } from '../../packages/dacs-client/src/dacs/wallet-transactions.mjs';
import { signedTransaction } from '../../packages/dacs-client/test/helpers/seller-facade-confirm.mjs';
import { appendApprovalLedgerLine } from '../../packages/dacs-seller/src/devnet-demo/approval-ledger-append.mjs';
import { parsePolicyLedger } from '../../packages/dacs-seller/src/devnet-demo/operator-approval.mjs';
import { deriveWalletIdentity, generateWalletMnemonic } from '../../packages/dacs-seller/src/cli/node-identity.mjs';
import { logicalListingAddress } from '../../packages/dacs-seller/src/dacs/listing.mjs';
import { buildStorageProgramCreatePayload, deriveStorageAddress } from '../../packages/dacs-seller/src/dacs/wallet-transactions.mjs';
import { startSharedInstalledPurchaseNode } from '../../packages/dacs-seller/test/helpers/cli-https-fixture-node.mjs';
import { privateDataDirectory, T0 } from '../../packages/dacs-seller/test/helpers/seller-node-wallet-world.mjs';
import { mnemonicSigner } from '../../packages/dacs-seller/test/helpers/seller-wallet-session-world.mjs';
import { dispositionCounts, pairCreatesWithApprovals } from './disposition-counts.mjs';

const APPROVED_CHAIN = TP1_APPROVED_IDENTITY_RECORD.chainIdentity;
const SIGN_FORMAT = 'dacs-node2-seller-policy-sign-authorization/v1', EVIDENCE_FORMAT = 'dacs-node2-operator-approval-evidence/v1';
const SELLER_CREATE_ACTION = 'immutable DACS storage anchor CREATE';
const KINDS = Object.freeze({ buyer: 'TEST-buyer-record', sellerA: 'TEST-seller-evidence-a', sellerB: 'TEST-seller-evidence-b' });
const MALFORMED_LEDGER = { message: 'seller approval evidence is malformed' };

// The parsed JSON answer to one request to `url` over HTTPS trusting `ca`: a POST of `body`, or a GET without one.
function httpsJson(url, { body, ca } = {}) {
  return new Promise((resolve, reject) => {
    const request = httpsRequest(url, { method: body === undefined ? 'GET' : 'POST', ca, headers: { 'content-type': 'application/json' } }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (error) { reject(error); } });
    });
    request.on('error', reject);
    request.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

const nodeCall = (node, message, data) => httpsJson(node.rpcUrl, { ca: node.ca, body: { method: 'nodeCall', params: [{ message, data }] } });
const nonceBody = (address) => ({ method: 'nodeCall', params: [{ message: 'getAddressNonce', data: { address } }] });
const nonceOf = async (node, address) => (await httpsJson(node.rpcUrl, { ca: node.ca, body: nonceBody(address) })).response;
const lanes = async (node, ...signers) => Promise.all(signers.map((signer) => nonceOf(node, signer.address)));

// Sends `signed` as the client does: confirmTx, then broadcastTx of the confirmation. Resolves the broadcast answer.
async function write(node, signed) {
  const execute = (data, extra) => httpsJson(node.rpcUrl, { ca: node.ca, body: { method: 'execute', params: [{ message: '', data, extra }] } });
  const confirmed = await execute(signed, 'confirmTx');
  assert.equal(confirmed.result, 200);
  assert.equal(confirmed.response.data.valid, true);
  return execute(confirmed, 'broadcastTx');
}

// A run-time test signer: its address and signer. The mnemonic and the derived private key are not kept.
async function signerLane() {
  const mnemonic = await generateWalletMnemonic();
  const identity = await deriveWalletIdentity(mnemonic);
  const { address } = identity;
  identity.privateKey.fill(0);
  return { address, signer: await mnemonicSigner(mnemonic) };
}

// `lane`'s signed storage CREATE at `nonce` of a small artifact of `artifactKind`, on the approved chain. `artifact` and
// `logicalAddress` replace the small artifact and its address.
function storageCreate(lane, nonce, artifactKind, { artifact = { TEST: artifactKind, nonce }, logicalAddress = `dacs3:TEST:${artifactKind}:${nonce}` } = {}) {
  const programName = logicalToStorageProgramName(logicalAddress);
  const payload = buildStorageProgramCreatePayload({ from: lane.address, storageAddress: deriveStorageAddress(lane.address, programName, nonce), programName, logicalAddress,
    signedListing: artifact, nonce, timestamp: T0 });
  Object.assign(payload.content, { from_ed25519_address: lane.address, chainIdentity: APPROVED_CHAIN });
  Object.assign(payload.content.data[1].metadata, { artifactKind, contentHash: contentHash(artifact), envelopeHash: sha256Hex(canonicalize(artifact)),
    networkBinding: { chainIdentity: APPROVED_CHAIN } });
  return signedTransaction(lane.signer, payload);
}

// The buyer's signed native payment of 1 DEM to the seller at `nonce`, on the approved chain.
function nativePayment(buyer, seller, nonce) {
  const payload = buildNativeTransferPayload({ from: buyer.address, to: seller.address, amountOs: '1000000000', nonce, timestamp: T0, encoding: 'os-string' });
  Object.assign(payload.content, { from_ed25519_address: buyer.address, chainIdentity: APPROVED_CHAIN });
  return signedTransaction(buyer.signer, payload);
}

// Starts the shared installed node on `stateFile` in `directory` and closes it when the test ends.
async function startLedger(t, directory, stateFile = join(directory, 'ledger.json')) {
  const node = await startSharedInstalledPurchaseNode({ directory, stateFile, genesisHash: APPROVED_CHAIN });
  t.after(() => node.close());
  return { node, stateFile };
}

// A node holding the four writes in order: buyer CREATE, seller CREATE, buyer payment, seller CREATE.
async function fourWrites(t) {
  const directory = privateDataDirectory(t), { node, stateFile } = await startLedger(t, directory);
  const buyer = await signerLane(), seller = await signerLane();
  const writes = [storageCreate(buyer, 1, KINDS.buyer), storageCreate(seller, 1, KINDS.sellerA), nativePayment(buyer, seller, 2), storageCreate(seller, 2, KINDS.sellerB)];
  return { directory, stateFile, node, buyer, seller, writes };
}

// Asserts the status, transaction and (for a CREATE) storage-program reads of each of `writes` answer it, over HTTPS.
async function assertReadBack(node, writes, asSigned = false) {
  for (const signed of writes) {
    assert.equal((await nodeCall(node, 'getTransactionStatus', { hash: signed.hash })).response.state, 'included');
    const read = (await nodeCall(node, 'getTxByHash', { hash: signed.hash })).response;
    assert.deepEqual({ hash: read.hash, from: read.content.from, nonce: read.content.nonce, type: read.content.type },
      { hash: signed.hash, from: signed.content.from, nonce: asSigned ? signed.content.nonce : String(signed.content.nonce), type: signed.content.type });
    if (signed.content.type !== 'storageProgram') continue;
    const program = await httpsJson(`${node.rpcUrl}storage-program/${signed.content.to}`, { ca: node.ca });
    assert.deepEqual({ owner: program.owner, storageAddress: program.storageAddress, data: program.data },
      { owner: signed.content.from, storageAddress: signed.content.to, data: signed.content.data[1].data });
  }
}

// The seller's sign-authorization line for `create` and its linked approved confirmation, with the request in the shape the seller
// writes: its own action text and its `JSON.stringify` bytes, whose key order is not the canonical one. `kind` replaces the
// request's artifact kind and `action` its action text.
function approvalLines(create, index, { kind = create.artifactKind, action = SELLER_CREATE_ACTION } = {}) {
  const reservationId = `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`;
  const storageAddress = deriveStorageAddress(create.from, logicalToStorageProgramName(create.logicalAddress), create.nonce);
  const requestBytes = JSON.stringify({ method: 'signTransaction', address: create.from, purpose: 'storage-create', content: { kind: 'TEST-seller-write',
    action, artifactKind: kind, jobId: 'TEST-job', wallet: create.from, logicalAddress: create.logicalAddress, storageAddress,
    nonce: create.nonce, debit: { totalOs: '4' } } });
  const approvalHash = sha256Hex(requestBytes);
  return [{ format: SIGN_FORMAT, reservationId, approvalHash, requestBytes, totalOs: '4', recordedAt: 100 + index },
    { format: EVIDENCE_FORMAT, decision: 'approved', approvalMode: 'policy', reservationId, confirmation: true, approvalHash, requestBytes, totalOs: '4', recordedAt: 101 + index }];
}

const ledgerRows = (lines) => parsePolicyLedger(lines.map((line) => JSON.stringify(line)).join('\n')).rows;

// The two seller CREATEs of a four-write node, and their approvals written to a private ledger through the seller's own append.
async function approvedSellerWrites(t) {
  const world = await fourWrites(t);
  for (const signed of world.writes) assert.equal((await write(world.node, signed)).result, 200);
  const sellerCreates = world.node.snapshot().creates.filter((create) => create.from === world.seller.address);
  const lines = sellerCreates.flatMap((create, index) => approvalLines(create, index));
  const ledgerPath = join(world.directory, 'TEST-seller-ledger', 'approvals.jsonl');
  for (const line of lines) appendApprovalLedgerLine(ledgerPath, line);
  return { ...world, sellerCreates, lines, ledgerPath };
}

test('the shared installed node gives each signer its own next nonce and keeps one ordered ledger across a reopen', async (t) => {
  const { directory, stateFile, node, buyer, seller, writes } = await fourWrites(t);
  await assert.rejects(httpsJson(node.rpcUrl, { body: nonceBody(buyer.address) }), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }, 'a client without the node CA is refused');
  assert.deepEqual(node.snapshot().hashes, []);
  const lanesAfter = [[1, 0], [1, 1], [2, 1], [2, 2]];
  for (const [index, signed] of writes.entries()) {
    assert.equal((await write(node, signed)).result, 200, `write ${index + 1} is accepted`);
    if (index === 0) {
      assert.deepEqual(node.snapshot().hashes, [signed.hash], 'the first write is the only entry');
      const read = (await nodeCall(node, 'getTxByHash', { hash: signed.hash })).response;
      assert.deepEqual({ from: read.content.from, nonce: read.content.nonce }, { from: buyer.address, nonce: '1' });
    }
    assert.deepEqual(await lanes(node, buyer, seller), lanesAfter[index], `after write ${index + 1} each signer reads its own nonce`);
  }
  const hashes = writes.map((signed) => signed.hash);
  assert.deepEqual(node.snapshot().hashes, hashes, 'one ledger in write order');
  assert.deepEqual(node.snapshot().creates.map((create) => create.artifactKind), [KINDS.buyer, KINDS.sellerA, KINDS.sellerB]);
  await assertReadBack(node, writes);
  const payment = (await nodeCall(node, 'getTxByHash', { hash: writes[2].hash })).response;
  assert.deepEqual({ type: payment.content.type, from: payment.content.from, nonce: payment.content.nonce }, { type: 'native', from: buyer.address, nonce: '2' });

  const resent = await write(node, writes[2]);
  assert.equal(resent.result, 400, 'a copy with the buyer\'s used nonce is refused');
  assert.deepEqual(await lanes(node, buyer, seller), [2, 2], 'and advances no lane');
  assert.deepEqual(node.snapshot().hashes, hashes);

  await node.close();
  const { node: reopened } = await startLedger(t, directory, stateFile);
  assert.deepEqual(await lanes(reopened, buyer, seller), [2, 2], 'the nonces survive the reopen');
  assert.deepEqual(reopened.snapshot().hashes, hashes, 'and the ordered ledger');
  await assertReadBack(reopened, writes);
});

test('a held signed CREATE is accepted, persisted and read back like a broadcast one', async (t) => {
  const directory = privateDataDirectory(t), { node, stateFile } = await startLedger(t, directory);
  const seller = await signerLane(), other = await signerLane(), held = storageCreate(seller, 1, 'TEST-held-create');
  assert.deepEqual(await node.holdSignedCreate({ signedTransaction: held }), { hash: held.hash });
  const expectCreate = { hash: held.hash, from: seller.address, nonce: 1, artifactKind: 'TEST-held-create', logicalAddress: held.content.data[1].metadata.logicalAddress };
  const assertHeld = async (reading) => {
    assert.equal(await nonceOf(reading, seller.address), 1);
    assert.deepEqual(reading.snapshot().creates, [expectCreate]);
    // Only the original holder serves the signed transaction verbatim. Reopening restores the normal node answer.
    await assertReadBack(reading, [held], reading === node);
  };
  await assertHeld(node);
  assert.equal(node.chainWrites(), 0, 'a held CREATE is not a chain write');

  const reused = storageCreate(seller, 1, 'TEST-held-create-again');
  await assert.rejects(node.holdSignedCreate({ signedTransaction: reused }), { message: 'TEST-held-create-refused:TEST-nonce-not-next' });
  const forged = signedTransaction(other.signer, { ...storageCreate(seller, 2, 'TEST-held-create-forged'), hash: '', signature: null });
  await assert.rejects(node.holdSignedCreate({ signedTransaction: forged }), { message: 'TEST-held-create-mismatch:signature' });
  await assertHeld(node);

  await node.close();
  const { node: reopened } = await startLedger(t, directory, stateFile);
  await assertHeld(reopened);
});

test('a held Listing, Agreement or transfer follows the ledger\'s next-nonce rule, and the held Listing is setup, not a purchase write', async (t) => {
  const directory = privateDataDirectory(t), { node, stateFile } = await startLedger(t, directory);
  const seller = await signerLane(), buyer = await signerLane();
  const listing = { listingId: 'TEST-listing', listingVersion: 1, seller: { identity: { presentedBy: `did:demos:agent:${seller.address.slice(2)}` } } };
  const listingCreate = (nonce) => storageCreate(seller, nonce, 'Listing', { artifact: listing, logicalAddress: logicalListingAddress(listing) });
  const refused = (label) => ({ message: `TEST-held-${label}-refused:TEST-nonce-not-next` });

  assert.throws(() => node.holdListing({ listing, signedTransaction: listingCreate(5) }), refused('listing'));
  assert.deepEqual(await lanes(node, seller), [0], 'a refused Listing advances no lane');
  assert.deepEqual(node.snapshot().hashes, []);

  const held = listingCreate(1);
  node.holdListing({ listing, signedTransaction: held });
  assert.deepEqual(await lanes(node, seller), [1], 'the held Listing advances its signer\'s lane like a broadcast CREATE');
  assert.deepEqual(node.snapshot(), { hashes: [], creates: [], payments: [] }, 'and is setup, not a purchase write');
  assert.throws(() => node.holdListing({ listing, signedTransaction: listingCreate(1) }), refused('listing'), 'a used nonce is refused');

  const agreement = { TEST: 'agreement', jobId: '01ARZ3NDEKTSV4RRFFQ69G5FAV', parties: [{ role: 'buyer', primaryClaim: `did:demos:agent:${buyer.address.slice(2)}` }] };
  const agreementCreate = (nonce) => storageCreate(buyer, nonce, 'Agreement', { artifact: agreement, logicalAddress: fixedPriceAgreementLogicalAddress(agreement.jobId) });
  assert.throws(() => node.holdAgreement({ agreement, signedTransaction: agreementCreate(3) }), refused('agreement'));
  const heldAgreement = agreementCreate(1);
  const heldAgreementBlock = node.holdAgreement({ agreement, signedTransaction: heldAgreement }).blockNumber;
  assert.equal(heldAgreementBlock, 2, 'the held Listing is the ledger\'s first block, so the Agreement is its second');
  assert.equal((await nodeCall(node, 'getTxByHash', { hash: heldAgreement.hash })).response.blockNumber, heldAgreementBlock, 'the held block is the block it reads in');

  assert.throws(() => node.holdTransfer({ signedTransaction: nativePayment(buyer, seller, 4) }), refused('transfer'));
  const transfer = nativePayment(buyer, seller, 2), { blockNumber } = node.holdTransfer({ signedTransaction: transfer });
  assert.equal((await nodeCall(node, 'getTxByHash', { hash: transfer.hash })).response.blockNumber, blockNumber, 'the held block is the block it reads in');
  assert.deepEqual(node.snapshot().payments, [transfer.hash]);
  assert.deepEqual(await lanes(node, buyer), [2]);

  await node.close();
  const { node: reopened } = await startLedger(t, directory, stateFile);
  assert.deepEqual(await lanes(reopened, seller, buyer), [1, 2], 'held writes survive a reopen');
  assert.deepEqual(reopened.snapshot().hashes, [heldAgreement.hash, transfer.hash], 'with the Listing still setup');
  await assertReadBack(reopened, [held, heldAgreement, transfer]);
});

test('the purchase node returns the TLS leaf it serves', async (t) => {
  const directory = privateDataDirectory(t), { node } = await startLedger(t, directory);
  for (const file of [node.certFile, node.keyFile]) assert.ok(isAbsolute(file) && dirname(file) === directory, `${file} is in the test directory`);
  assert.equal(statSync(node.keyFile).mode & 0o777, 0o600, 'the key is private');
  const served = await new Promise((resolve, reject) => {
    const socket = connect({ host: '127.0.0.1', port: Number(new URL(node.rpcUrl).port), ca: node.ca }, () => { resolve(socket.getPeerCertificate().raw); socket.end(); });
    socket.on('error', reject);
  });
  const certificate = new X509Certificate(readFileSync(node.certFile));
  assert.deepEqual(certificate.raw, served, 'the certificate file is the leaf the node serves');
  const spki = (key) => key.export({ format: 'der', type: 'spki' });
  assert.deepEqual(spki(createPublicKey(readFileSync(node.keyFile))), spki(certificate.publicKey), 'the key file is that leaf\'s key');
});

test('deleting a sign line or its confirmation\'s reservation link fails the CREATE and approval pairing', async (t) => {
  const { directory, sellerCreates, lines, ledgerPath } = await approvedSellerWrites(t);
  assert.deepEqual(sellerCreates.map((create) => create.artifactKind), [KINDS.sellerA, KINDS.sellerB]);
  assert.equal(statSync(join(directory, 'TEST-seller-ledger')).mode & 0o777, 0o700);
  assert.equal(statSync(ledgerPath).mode & 0o777, 0o600);
  const [{ requestBytes }] = lines;
  assert.equal(JSON.parse(requestBytes).content.action, SELLER_CREATE_ACTION);
  assert.notEqual(requestBytes, canonicalize(JSON.parse(requestBytes)), 'the sign line holds the seller\'s own request bytes, not canonical ones');
  const control = pairCreatesWithApprovals(sellerCreates, parsePolicyLedger(readFileSync(ledgerPath, 'utf8')).rows);
  assert.equal(control.pairs.length, 2, 'control: each seller CREATE pairs with its approval');
  assert.deepEqual([control.unpairedCreates, control.unpairedApprovals], [[], []]);
  assert.deepEqual(control.pairs.map(({ create, approval }) => [create.hash, approval.reservationId]), sellerCreates.map((create, index) => [create.hash, lines[2 * index].reservationId]));

  const [first, second] = sellerCreates, [signA, confirmA, signB, confirmB] = lines;
  const changedCreate = pairCreatesWithApprovals([{ ...first, nonce: first.nonce + 10 }, second], ledgerRows(lines));
  assert.equal(changedCreate.pairs.length, 1);
  assert.deepEqual(changedCreate.unpairedCreates.map((create) => create.hash), [first.hash], 'a CREATE of another identity is unpaired');
  assert.deepEqual(changedCreate.unpairedApprovals.map((row) => row.reservationId), [signA.reservationId], 'and its approval is orphaned');

  const noSign = pairCreatesWithApprovals(sellerCreates, ledgerRows([confirmA, signB, confirmB]));
  assert.deepEqual(noSign.unpairedCreates.map((create) => create.hash), [first.hash], 'a CREATE without its sign line is unpaired');
  assert.equal(noSign.unpairedApprovals.length, 1, 'and the confirmation alone decides nothing');

  const { reservationId, ...unlinkedConfirmation } = confirmA;
  assert.equal(reservationId, signA.reservationId);
  const noLink = pairCreatesWithApprovals(sellerCreates, ledgerRows([signA, unlinkedConfirmation, signB, confirmB]));
  assert.deepEqual(noLink.unpairedCreates.map((create) => create.hash), [first.hash], 'a sign line without its linked confirmation pairs nothing');
  assert.equal(noLink.unpairedApprovals.length, 2, 'the sign line and the unlinked confirmation are both left over');

  const swapped = pairCreatesWithApprovals(sellerCreates, ledgerRows([...approvalLines(first, 0, { kind: second.artifactKind }), ...approvalLines(second, 1, { kind: first.artifactKind })]));
  assert.deepEqual([swapped.pairs.length, swapped.unpairedCreates.length, swapped.unpairedApprovals.length], [0, 2, 2], 'approvals naming the other CREATE\'s kind pair neither');

  const otherAction = pairCreatesWithApprovals(sellerCreates, ledgerRows([...approvalLines(first, 0, { action: 'native DEM transfer' }), ...approvalLines(second, 1)]));
  assert.deepEqual(otherAction.pairs.map(({ create }) => create.hash), [second.hash], 'an approval of another action pairs no CREATE even when its identity fields match');
  assert.deepEqual(otherAction.unpairedCreates.map((create) => create.hash), [first.hash]);
  assert.equal(otherAction.unpairedApprovals.length, 1, 'and it is left over as an unpaired approval');

  // A policy hold line opens an attempt that decides nothing, whether it is still open (the parser adds a row for it) or released.
  const attemptId = '00000000-0000-4000-8000-0000000000a1';
  const hold = { format: EVIDENCE_FORMAT, decision: 'rejected', approvalMode: 'policy', policyReason: 'write-fee-cap', attemptId,
    approvalHash: signA.approvalHash, requestBytes: signA.requestBytes, recordedAt: 99 };
  const release = { format: 'dacs-node2-seller-policy-attempt/v1', approvalHash: signA.approvalHash, outcome: 'released', recordedAt: 102, attemptId, reason: 'operator-released' };
  const openHold = ledgerRows([hold]);
  assert.equal(openHold.some((row) => row.openAttempt === true), true, 'the parser keeps an open hold as a held row');
  const alone = pairCreatesWithApprovals([], openHold);
  assert.deepEqual([alone.pairs, alone.unpairedCreates, alone.unpairedApprovals], [[], [], []], 'an open hold alone is no approval');
  const beside = pairCreatesWithApprovals(sellerCreates, ledgerRows([hold, ...lines]));
  assert.equal(beside.pairs.length, 2);
  assert.deepEqual([beside.unpairedCreates, beside.unpairedApprovals], [[], []], 'and beside paired approvals it leaves none over');
  const released = pairCreatesWithApprovals([], ledgerRows([hold, release]));
  assert.deepEqual([released.pairs, released.unpairedCreates, released.unpairedApprovals], [[], [], []], 'a released hold is no approval either');
});

test('dispositionCounts counts each source and only completed grants', async (t) => {
  const { directory, node, lines, ledgerPath } = await approvedSellerWrites(t);
  const eventsPath = join(directory, 'events.bin');
  const writeEvents = (path, kinds) => writeFileSync(path, Buffer.concat(kinds.map((kind, index) => {
    const body = Buffer.from(canonicalize({ seq: index + 1, kind, operationId: 'pur_TEST', requestHash: 'c'.repeat(64), approvalAttemptId: 'TEST-attempt', txHash: null }), 'utf8');
    const length = Buffer.alloc(4);
    length.writeUInt32BE(body.length);
    return Buffer.concat([length, body]);
  })), { mode: 0o600 });
  const writeLedger = (path, rows) => writeFileSync(path, rows.map((row) => `${JSON.stringify(row)}\n`).join(''), { mode: 0o600 });
  const counted = (changes = {}) => dispositionCounts({ node, sellerLedgerPath: ledgerPath, buyerEventsPath: eventsPath, ...changes });
  writeEvents(eventsPath, ['approval-attempt', 'approval-grant', 'send']);
  const control = { creates: 3, payments: 1, buyerSendTransactions: 1, nativePaymentApprovalAttempts: 1, nativePaymentApprovals: 1, sellerApprovals: 2, ledgerDecisions: 2 };
  assert.deepEqual(counted(), control);

  const { hashes, creates, payments } = node.snapshot(), lastCreate = creates.at(-1), payment = hashes[2];
  assert.deepEqual(payments, [payment], 'the ledger reports its one native transfer as the payment');
  const without = (hash) => ({ snapshot: () => ({ hashes: hashes.filter((value) => value !== hash), creates: creates.filter((create) => create.hash !== hash),
    payments: payments.filter((value) => value !== hash) }) });
  assert.deepEqual(counted({ node: { snapshot: () => ({ hashes: [...hashes, 'f'.repeat(64)], creates, payments }) } }), control,
    'an applied transaction that is neither a CREATE nor a native transfer is not a payment');
  assert.deepEqual(counted({ node: without(lastCreate.hash) }), { ...control, creates: 2 });
  assert.deepEqual(counted({ node: without(payment) }), { ...control, payments: 0 });
  const eventsWithout = (kinds, name) => { const path = join(directory, name); writeEvents(path, kinds); return { buyerEventsPath: path }; };
  assert.deepEqual(counted(eventsWithout(['approval-attempt', 'approval-grant'], 'no-send.bin')), { ...control, buyerSendTransactions: 0 });
  assert.deepEqual(counted(eventsWithout(['approval-grant', 'send'], 'no-attempt.bin')), { ...control, nativePaymentApprovalAttempts: 0 });
  assert.deepEqual(counted(eventsWithout(['approval-attempt'], 'cut.bin')), { ...control, nativePaymentApprovals: 0, buyerSendTransactions: 0 },
    'an attempt cut before the wallet returned counts no grant');
  assert.deepEqual(counted(eventsWithout(['approval-attempt', 'send'], 'no-grant.bin')), { ...control, nativePaymentApprovals: 0 }, 'a missing grant record is not a grant');

  const oneSign = join(directory, 'one-sign.jsonl'), duplicated = join(directory, 'duplicated.jsonl');
  writeLedger(oneSign, lines.slice(2));
  assert.deepEqual(counted({ sellerLedgerPath: oneSign }), { ...control, sellerApprovals: 1, ledgerDecisions: 1 });

  // The sign line is the decision: it counts once as soon as it is written, before its confirmation and whatever that decides.
  const [signA, confirmA, ...secondWrite] = lines, unconfirmed = join(directory, 'unconfirmed.jsonl'), refused = join(directory, 'refused.jsonl');
  writeLedger(unconfirmed, [signA, ...secondWrite]);
  assert.deepEqual(counted({ sellerLedgerPath: unconfirmed }), control, 'a sign line awaiting its confirmation is one approval and one decision');
  writeLedger(refused, [signA, { ...confirmA, decision: 'rejected' }, ...secondWrite]);
  assert.deepEqual(counted({ sellerLedgerPath: refused }), control, 'a sign line whose confirmation did not approve is still one decision');
  const hold = { format: EVIDENCE_FORMAT, decision: 'rejected', approvalMode: 'policy', policyReason: 'write-fee-cap', attemptId: '00000000-0000-4000-8000-0000000000a1',
    approvalHash: signA.approvalHash, requestBytes: signA.requestBytes, recordedAt: 99 }, held = join(directory, 'held.jsonl');
  writeLedger(held, [hold, ...lines]);
  assert.deepEqual(counted({ sellerLedgerPath: held }), control, 'an open policy hold is no decision');
  writeLedger(duplicated, [...lines, lines[0]]);
  assert.throws(() => counted({ sellerLedgerPath: duplicated }), MALFORMED_LEDGER, 'a repeated sign line is refused, not counted');
});
