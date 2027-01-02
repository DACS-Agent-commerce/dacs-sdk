import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { entropyToMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { bindTp1Profile, TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { nodeHistoryPage, nodeStorageAnswer, nodeTransactionAnswer } from '../../../../test/helpers/node-transaction-answer.mjs';
import { createAuthorityFixture } from '../fixtures/tp1-authority-reader.mjs';
import { installPurchaseAdmissionHook, loadAdmissionDouble } from './purchase-admission-hook.mjs';
import { recordingApproval } from './payment-evidence-approval-double.mjs';
installPurchaseAdmissionHook();
export const { setPurchaseAdmission } = await loadAdmissionDouble();
export const api = await import('../../src/wallet/node-wallet-session.mjs');
const { openDurableWalletJournal } = await import('../../src/wallet/durable-journal.mjs');
const { buildNativeTransferPayload } = await import('../../src/dacs/wallet-transactions.mjs');
export const T0 = 1793102400000;
/** The stop check and fee ceiling every session construction needs. */
export const finalization = Object.freeze({ stopped: () => false, feeCeilingOs: '50000000000' });
export const mnemonicBytes = () => new TextEncoder().encode(entropyToMnemonic(new Uint8Array(32).fill(3), wordlist));
export const ok = response => ({ result: 200, response, require_reply: false, extra: null });
/** The scripted node's getNetworkInfo answer, with `forks` over its own fork rows. */
export function networkInfo({ version, room10, reportedHeight }, forks = {}) {
  // The reviewed 1.0.0-rc.35 names its commit and has these forks active from block 0 (test/rig/node-replies-b4f11ef.json).
  const active = { activated: true, activationHeight: 0 }, reviewed = version === '1.0.0-rc.35';
  const rows = { osDenomination: { activated: true }, signatureDomain: { activated: false }, ...(room10 === null ? {} : { referenceBlockRoom10: { activated: room10, ...(reviewed && room10 && { activationHeight: 0 }) } }),
    ...(reviewed && { nonceEnforcement: active, nonceIntegrity: active, l2psSettlement: active, l2psGate: { activated: false, activationHeight: null } }), ...forks };
  return ok({ forks: Object.fromEntries(Object.entries(rows).map(([name, row]) => [name, { ...row, currentHeight: reportedHeight }])), chainId: 1, nodeVersion: { version, ...(reviewed && { commit: '6efbaae1d337adc89009955b59585dc25bee568a', dirty: false }) } });
}
/** One answer of the public testnet node to each of the exact-name search and a block read, recorded once and kept as is. */
export const recordedReads = JSON.parse(readFileSync(new URL('./tp1-node-recorded-reads.json', import.meta.url), 'utf8'));
/**
 * `head` answers getLastBlockNumber and `reportedHeight` is the height beside each fork, always apart from it; `afterHeadRead(count)` runs after each head
 * answer is made. `version` is the node's version, and `room10` lists its referenceBlockRoom10 fork with that state (null: not listed).
 * `node.blockAt` is the time, in milliseconds, that its blocks show; `T0` until a test sets it. With `own` (see own-network.mjs) that network's node answers for its chain.
 */
export function scriptedNode(own = null) {
  // Tests copy this function's text into a child program, so it uses nothing but the answers imported above and Node itself. The hash
  // below is that of `testBlockHash` in node-transaction-answer.mjs.
  const { createHash } = process.getBuiltinModule('node:crypto');
  const blockHash = number => (Number(number) === 1 ? 'b'.repeat(64) : createHash('sha256').update(`TEST-block:${number}`).digest('hex'));
  // `blockHash(number)` is the hash of a block above zero. Each has its own and names the one before it, as every node does. A world with blocks
  // of its own replaces it. `blockOf(tx)` is the block an applied transaction is included in. A world whose payments have blocks of their own replaces it.
  const node = { calls: [], broadcasts: [], confirms: [], applied: new Map(), mode: 'accept', nonce: 0, intercept: null, blockOf: () => 1, blockHash,
    head: 1, headReads: 0, reportedHeight: 7, afterHeadRead: null, version: '0.9.8', room10: null };
  // The recorded answers, with only the world's own values put in: its block number, hash, chain identity, clock and applied
  // transactions, and for the name page one recorded row per applied storage CREATE of that name.
  const recordedAnswer = message => JSON.parse(recordedReads.reads.find(read => read.message === message).rawAnswer);
  const recordedBlock = number => {
    const answer = recordedAnswer('getBlockByNumber');
    Object.assign(answer.response, { number, hash: node.blockHash(number) });
    Object.assign(answer.response.content, { timestamp: Math.floor((node.blockAt ?? T0) / 1000), previousHash: Number(number) === 1 ? TP1_APPROVED_IDENTITY_RECORD.chainIdentity : node.blockHash(number - 1), ordered_transactions: [...node.applied.keys()] });
    return answer;
  };
  const recordedNamePage = ({ query, options } = {}) => {
    // Only the exact-name search the production reader sends was recorded; nothing is guessed for any other search.
    if (typeof query !== 'string' || options?.exactMatch !== true || !Number.isSafeInteger(options.limit) || options.limit < 1
      || !Number.isSafeInteger(options.offset) || options.offset < 0) throw new Error('TEST-unscripted-node-read:searchStoragePrograms');
    const answer = recordedAnswer('searchStoragePrograms'), [row] = answer.response;
    answer.response = [...node.applied.values()]
      .filter(tx => tx.content.data?.[0] === 'storageProgram' && tx.content.data[1]?.operation === 'CREATE_STORAGE_PROGRAM' && tx.content.data[1].programName === query)
      .slice(options.offset, options.offset + options.limit).map(tx => ({ ...row, programName: query, storageAddress: tx.content.to }));
    return answer;
  };
  const applied = tx => nodeTransactionAnswer(tx, { blockNumber: node.blockOf(tx) });
  const storageHistory = address => [...node.applied.values()].filter(tx => tx.content.from === address && tx.content.type === 'storageProgram').reverse().map(applied);
  node.fetch = async (url, init) => {
    const body = init.body === undefined ? null : JSON.parse(init.body), call = body?.params[0];
    const row = { url: String(url), body, headers: { ...init.headers }, redirect: init.redirect };
    node.calls.push(row);
    const intercepted = await node.intercept?.(row);
    if (intercepted) return intercepted;
    if (own?.answers(call?.message)) return fetch(url, init);
    let answer;
    if (body === null) {
      // The storage program read: the program an applied storage CREATE made, or a 404.
      const address = new URL(url).pathname.split('/storage-program/')[1];
      const created = [...node.applied.values()].find(tx => tx.content.to === address && tx.content.data?.[0] === 'storageProgram');
      if (!created) return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } });
      answer = nodeStorageAnswer(created);
    } else if (body.method === 'nodeCall') {
      const { message, data } = call;
      if (message === 'getBlockByNumber') answer = data.blockNumber === 0
        ? ok({ number: 0, status: 'confirmed', hash: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, content: {} }) : recordedBlock(data.blockNumber);
      else if (message === 'searchStoragePrograms') answer = recordedNamePage(data ?? {});
      else if (message === 'getAddressNonce') answer = ok(node.nonce);
      else if (message === 'getNetworkParameters') answer = ok({ networkFee: 1, rpcFee: 0, additionalFee: 0 });
      else if (message === 'getLastBlockNumber') { answer = ok(node.head); node.afterHeadRead?.(++node.headReads); }
      else if (message === 'getNetworkInfo') answer = networkInfo(node);
      else if (message === 'getTransactionStatus') answer = ok(node.applied.has(data.hash) ? { state: 'included', blockNumber: node.blockOf(node.applied.get(data.hash)) } : { state: 'unknown' });
      else if (message === 'getTxByHash') answer = node.applied.has(data.hash) ? ok(applied(node.applied.get(data.hash))) : { result: 400, response: 'error', require_reply: false, extra: null };
      else if (message === 'getTransactionHistory') answer = ok(nodeHistoryPage(storageHistory(data.address), data));
      else throw new Error('TEST-unscripted-node-read:' + message);
    } else if (call.extra === 'confirmTx') {
      node.confirms.push(structuredClone(call.data));
      if (node.mode === 'confirm-lost') throw new Error('TEST-confirm-lost');
      answer = ok({ data: { valid: node.mode !== 'confirm-refuse', message: 'TEST-insufficient-balance', gas_operation: null, reference_block: call.data.content.reference_block, transaction: call.data } });
    } else {
      assert.equal(call.extra, 'broadcastTx');
      const tx = call.data.response.data.transaction;
      node.broadcasts.push(structuredClone(tx));
      if (node.mode === '503') return new Response('TEST-unavailable', { status: 503 });
      if (['auth-refuse','auth-stale'].includes(node.mode)) answer = { result: 401, response: node.mode==='auth-stale'?'wallet_auth_stale':'wallet_auth_replayed' };
      else if (node.mode === 'refuse') answer = { result: 400, response: 'TEST-refused' };
      else {
        node.applied.set(tx.hash, structuredClone(tx)); node.nonce = tx.content.nonce;
        if (node.mode === 'drop') throw new Error('TEST-acknowledgement-lost');
        answer = { result: 200, response: null, require_reply: false, extra: { confirmationBlock: 2, lastBlockNumber: 1, published: true, hash: tx.hash, disposition: 'mempool' } };
      }
    }
    return new Response(JSON.stringify(answer), { headers: { 'content-type': 'application/json' } });
  };
  return node;
}
/** With `own` (see own-network.mjs) the session is bound to that network's node; call it under that network. */
export async function world(t, { own = null, held = false, journalWrap = x => x, ownerWrap = x => x, createSession = api.createNodeWalletSession, sessionOptions = {}, sessionOptionsFor = async () => ({}) } = {}) {
  setPurchaseAdmission(held ? 'held' : 'testnet-tp1');
  const dir = mkdtempSync(join(tmpdir(), 'node-wallet-session-')), path = join(dir, 'journal.sqlite');
  const node = scriptedNode(own), authority = createAuthorityFixture(), key = mnemonicBytes();
  const network = own ? { endpoint: own.endpoint, chainIdentity: own.rig.chain.genesisHash } : { endpoint: 'https://rpc.example.invalid/' };
  let journal, session, sourceJournal;
  const owners = [], sessions = [];
  const clock = { now: () => T0 };
  async function start() {
    journal = openDurableWalletJournal({ path, mode: journal ? 'open' : 'create' });
    const owner = ownerWrap(api.createNodeTransportOwner({ ...network, transportAuthority: 'vector-authority', fetchImpl: node.fetch }));
    owners.push(owner);
    const binding = await bindTp1Profile({ record: own?.rig.record ?? TP1_APPROVED_IDENTITY_RECORD, local: owner.currentLocal(), readAuthority: own?.authority ?? authority.read });
    const admission = { binding, currentLocal: owner.currentLocal };
    // A seller composition requires the host's proof that it owns the state directory and its payment-evidence approval ledger.
    const sellerInputs = createSession === api.createNodeSellerComposition
      ? { stateOwnership: { directory: dir, held: () => true }, paymentEvidenceApproval: recordingApproval() } : {};
    sourceJournal = journalWrap(journal);
    session = await createSession({ admission, owner, journal: sourceJournal, key: mnemonicBytes(), approve: async () => true, clock, ...finalization, ...sellerInputs, ...sessionOptions, ...await sessionOptionsFor(admission) });
    sessions.push(session);
    return { owner, admission };
  }
  const initial = await start();
  t.after(async () => { setPurchaseAdmission('held'); for (const s of sessions) await s.close(); for (const o of owners) await o.close(); journal.close(); rmSync(dir, { recursive: true, force: true }); });
  const address = session.wallet.getPublicAccount().address;
  const request = { method: 'sendTransaction', params: [buildNativeTransferPayload({ from: address, to: '0x' + '2'.repeat(64), amountOs: '2500000000', nonce: 1, timestamp: T0, encoding: 'os-string' })] };
  return { ...initial, path, node, authority, key, clock, request, get session() { return session; },
    send: () => session.wallet.request(request), journal: () => journal,
    lane: async () => (await journal.entries()).find(([k]) => k.startsWith('devnet/native-wallet/'))?.[1],
    restart: async () => { await session.close(); journal.close(); return start(); } };
}
// With `complete`, the Agreement also carries the members the bridge's own planning requires.
export async function agreementRequest(w, { complete = false, jobId = '01M5YKPJG0248H248H248H248H', deadline = T0 + 60_000 } = {}) {
  const { canonicalize, sha256Hex } = await import('@kynesyslabs/dacs');
  const { createPrivateKey, createPublicKey, sign } = await import('node:crypto');
  const { deriveStorageAddress } = await import('../../src/dacs/wallet-transactions.mjs');
  const privateKey = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420','hex'), Buffer.alloc(32,2)]), format:'der', type:'pkcs8' });
  const seller = 'did:demos:agent:' + Buffer.from(createPublicKey(privateKey).export({format:'jwk'}).x,'base64url').toString('hex');
  const address = w.session.wallet.getPublicAccount().address, owner = 'did:demos:agent:' + address.slice(2);
  const logicalAddress = 'dacs3:agreement:' + jobId;
  const scope = { payeeBoundAgreementVersion:'1', derivedFromPattern:'fixed-price', jobId,
    parties:[{role:'buyer',primaryClaim:owner},{role:'seller',primaryClaim:seller}],
    terms:{price:{currency:'DEM',amount:'1'},rail:{railId:'demos-native:DEM',railVersion:1},payoutBindings:[{payeeAddress:'0x'+seller.slice('did:demos:agent:'.length),phaseIndex:2,railId:'demos-native:DEM'}]} };
  if (complete) {
    scope.listingRef = { listingId: 'TEST-listing', version: 1, contentHash: 'c'.repeat(64) };
    scope.generatedAt = T0;
    Object.assign(scope.terms, { deliverable: { deliverableType: 'storage-program', hash: 'd'.repeat(64) }, deadline });
    for (const party of scope.parties) Object.assign(party, { bundleHash: 'e'.repeat(64), vetRecordRef: { anchor: { kind: 'https', locator: 'https://example.invalid/vet' }, contentHash: 'f'.repeat(64) } });
  }
  const contentHash = sha256Hex(canonicalize(scope)), message = 'dacs-payee-bound-agreement:v1:' + contentHash;
  const signed = await w.session.wallet.request({method:'sign',params:[message]});
  assert.equal(signed.success,true,JSON.stringify(signed));
  const artifact = {...scope,signatures:[{party:owner,algorithm:'ed25519',value:Buffer.from(signed.data.signature,'hex').toString('base64url')},{party:seller,algorithm:'ed25519',value:sign(null,Buffer.from(message),privateKey).toString('base64url')}]};
  const envelopeHash=sha256Hex(canonicalize(artifact)), networkBinding=w.session.wallet.getWriteProfile().transportBinding;
  const nonce=w.node.nonce+1, programName=logicalAddress.replace(/:/g,'%3A'), storageAddress=deriveStorageAddress(address,programName,nonce,'');
  const op={operation:'CREATE_STORAGE_PROGRAM',programName,storageAddress,salt:'',encoding:'json',storageLocation:'onchain',acl:{mode:'public'},data:artifact,metadata:{logicalAddress,contentHash,envelopeHash,artifactKind:'Agreement',networkBinding}};
  const transaction={content:{type:'storageProgram',from:address,to:storageAddress,amount:0,data:['storageProgram',op],nonce,timestamp:T0,transaction_fee:{network_fee:0,rpc_fee:0,additional_fee:0,rpc_address:null},network:networkBinding.network,chainIdentity:networkBinding.chainIdentity},signature:null,hash:'',status:'',blockNumber:null};
  return {method:'sendTransaction',params:[{kind:'devnet-agreement-storage-create',profile:'devnet-agreement',network:networkBinding.network,owner,artifactKind:'Agreement',jobId,logicalAddress,contentHash,envelopeHash,transaction}]};
}
