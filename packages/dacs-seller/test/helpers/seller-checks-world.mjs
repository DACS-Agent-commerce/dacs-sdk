import { join } from 'node:path';
import Database from 'better-sqlite3';
import { trustFrom } from '@kynesyslabs/dacs/evidence';
import { advanceStart } from '../../../../dist/substrate/evidence/start.js';
import { createContextWorkRegistry } from '../../src/dacs/context-work-registry.mjs';
import { createOwnListStore } from '../../src/dacs/own-list-store.mjs';
import { bindSellerProvider, wireTwoSidedHost } from '../../src/dacs/two-sided-host.mjs';

export const jobId = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
export const seller = 'did:demos:agent:' + 'a'.repeat(64);
export const account = 'b'.repeat(64);
export const buyer = 'did:demos:agent:' + account;
export const txHash = 'c'.repeat(64);
export const genesisHash = 'd'.repeat(64);
export const time = 1_800_000_000_000;
export const day = 86_400_000;
export const block = height => ({ height, hash: height.toString(16).padStart(64, '0') });
export function savedBlock(height) {
  const refresh = height - height % 720;
  return advanceStart({ chain: { genesisHash }, checkpoint: block(0) },
    [...new Set([0, refresh, height])].map(number => ({ number, hash: block(number).hash })));
}
export const link = (recordedAt, username = 'one.example') => ({ username, sourceTransaction: { txHash, blockNumber: 5 }, recordedAt });
export const record = domain => ({ result: 200, response: { web2: { domain } } });
export const metadata = { context: 'web2.domain', hostname: 'one.example', account, proofUrl: 'https://one.example/.well-known/demos-cci.txt',
  sourceTransaction: { txHash, blockNumber: 5 }, recordedAt: time - day };
export const pass = { checkedBy: seller, claim: 'domain:one.example', method: 'demos-gcr-domain', recipeVersion: 1, recipeSource: 'in-code',
  account, data: metadata, verifiedAt: metadata.recordedAt, fetchedAt: time, validUntil: time + day, readFor: jobId, result: null };

export function world(dataDirectory, overrides = {}, parties = { seller, buyer }) {
  const { seller, buyer } = parties;
  const db = new Database(join(dataDirectory, 'transport.sqlite'));
  const work = createContextWorkRegistry(), stop = new AbortController(), context = {}, log = [];
  const state = { now: time, record: record([]), status: 'running', facts: { commitment: 'none', payment: 'none', attempt: 'none' } };
  const admission = { admissionRecord: () => ({ seller, buyer, state: state.status }), credentialRead: () => state.read };
  const store = { readSavedRequest: () => ({ saved: {}, admission: state.admission }), purchaseProfile: () => overrides.profile ?? {},
    jobSlotReleased: () => state.released === true };
  const parts = {
    createSellerDirectedVet: ports => ports,
    createSellerReplies: () => ({ counterparty: {}, handler: () => {} }),
    createUnpaidReservation: () => ({ facts: () => state.facts }),
    createCheckEnd: () => (...args) => { state.ended = args; },
    createSellerVetRowState: () => () => 'unknown',
    recoverSellerVetAtStartup: async () => ({ finished: Promise.resolve([]) }),
    signing: { shardSize: 4, commitLock: true, widePoolFrom: null }, stored: async () => false,
    trustFrom,
    provePayment: async () => ({ state: 'not-checked' }),
    requiredStanding: () => 'current',
    catchUp: async () => {},
    ...overrides.parts,
  };
  bindSellerProvider(context, { chain: { genesisHash }, chosen: ['domain:one.example', 'domain:two.example', 'domain:three.example', 'domain:four.example'],
    readIdentity: async () => state.record, nodeSource: {}, recordProof: { finalResultFrom: 'not-active' },
    provider: { bindCounterparty(inputs) { state.provider = inputs; } }, ...overrides.provider });
  const wire = wireTwoSidedHost({ context, db, store, dataDirectory, seller, listing: overrides.listing ?? {}, profile: overrides.profile ?? {}, admission: () => admission, agent: {},
    stopped: () => false, signal: stop.signal, now: () => state.now, track: work.track, log: text => log.push(text) }, parts);
  const ownList = createOwnListStore({ db });
  const route = wire.bind();
  const addBuyer = () => {
    ownList.add(buyer, time);
    state.admission = wire.buyerAdmission.admitted(jobId, buyer, time);
  };
  return { db, wire, ownList, addBuyer, route, state, log, work, stop, async close() {
    stop.abort();
    work.stop();
    await work.drain();
    db.close();
  } };
}

export function readDomain(credentials, data = metadata) {
  return credentials.read({ jobId: '01ARZ3NDEKTSV4RRFFQ69G5FAW', signedBy: account, requiredDomainMethod: null,
    earlier: null, evaluatedAt: time, acceptInCode: true, limits: { domain: 90 * 86_400, lei: 90 * 86_400 },
    bundle: { bundleVersion: '1', presentedBy: buyer, presentedAt: time, sessionNonce: 'nonce-1',
      claims: [{ ref: buyer }, { ref: 'domain:one.example', metadata: { demosGcrDomain: data } }],
      presentation: { kind: 'siwd', message: 'presentation', signature: 'sig', address: buyer } } });
}
