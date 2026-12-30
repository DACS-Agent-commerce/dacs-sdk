import { join } from 'node:path';
import { canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { openDurableWalletJournal } from '../../src/wallet/durable-journal.mjs';
import { createDevnetAgreementTransport } from '../../src/wallet/devnet-native-transport.mjs';
import { createDemosSr2Adapter } from '../../src/dacs/demos-sr2-adapter.mjs';
import { createAgreementCreateClaim } from '../../src/dacs/agreement-create-claim.mjs';
import { fixedPriceAgreementLogicalAddress } from '../../src/dacs/purchase-protocol.mjs';
import { claimForAddress } from '../../src/signatures.mjs';
import { IDENTITY, scriptedNode } from './agreement-create-node.mjs';
import { readOnlyBoundary } from './read-only-boundary.mjs';
import { transaction } from './composed-purchase-store.mjs';
import { world } from './restart-world.mjs';

const jobId = '01M5YKPJG0248H248H248H248H', network = 'testnet', endpoint = 'https://rpc.invalid/';
const logicalAddress = fixedPriceAgreementLogicalAddress(jobId);
const pins = { network, endpoint, chainIdentity: IDENTITY, pinVersion: 'TEST-pin', transportAuthority: 'TEST-owner' };
const context = { network, endpoint, transportAuthority: pins.transportAuthority, connectionId: 'TEST-connection' };
const nextProgress = row => ({ revision: row.state.protocol.revision + 1, progressGeneration: row.state.protocol.revision + 1 });

export function openIntent(dir, mode = 'open', options = {}) {
  const identity = { self: { ns: '1', boot: 'bt1', start: String(process.pid), pids: 'proc' }, now: Date.now,
    runningStart(pid) {
      try { process.kill(pid, 0); return String(pid); }
      catch (error) { if (error.code === 'ESRCH') return null; throw error; }
    } };
  const journal = openDurableWalletJournal({ path: join(dir, 'journal.sqlite'), mode, identity });
  const w = world(join(dir, 'purchase.sqlite'), { journal, jobId, unknown: true, ...options });
  const row = request => w.ops.get(request.accountId, request.operationId);
  function save() {
    const request = w.seed(), current = row(request), { buyer, seller, listing, rail } = current.terms;
    const writer = claimForAddress(buyer.wallet);
    const artifact = { jobId, listingRef: listing, parties: [{ role: 'buyer', primaryClaim: writer }, { role: 'seller', primaryClaim: seller.claim }],
      terms: { payoutBindings: [{ payeeAddress: seller.payee, railId: rail }], price: { currency: 'DEM', amount: '1' } } };
    const agreementHash = contentHash(artifact);
    const walletAnchor = { logicalAddress, artifact, writer, artifactKind: 'Agreement', jobId, receiptContentHash: agreementHash };
    const planned = { ...current.state.protocol.planned, anchorAddress: logicalAddress, plan: { agreementHash } };
    const protocol = { ...current.state.protocol, planned, walletAnchor, ...nextProgress(current) };
    w.ops.transition(current.id, current.status, current.status, { state: { protocol }, event: 'protocol_wallet_anchor_intent', data: { logicalAddress, agreementHash } });
    return request;
  }
  return { ...w, journal, row, save, close() { journal.close(); w.close(); } };
}

// Prepare the adapter's unsigned payload. Stop at issuance, before a wallet is asked.
export async function prepare(w, row, fetchImpl = scriptedNode().fetch) {
  const { db, ops, journal } = w, intent = row.state.protocol.walletAnchor;
  const sourceCapability = createDevnetAgreementTransport({ boundary: readOnlyBoundary, expected: pins, journal, now: Date.now,
    fetchImpl, transportOwner: { getContext: () => ({ ...context }),
      acquireConnectionFence: async () => ({ context: { ...context }, release() {} }) } });
  const prefix = 'sr2/adapter/';
  const adapter = createDemosSr2Adapter({ rpcUrl: endpoint, sourceCapability, journal: {
    get: id => journal.get(prefix + id), put: value => journal.put(prefix + value.planId, value),
    records: async () => (await journal.entries()).filter(([name]) => name.startsWith(prefix)).map(([, value]) => value),
    withWalletLock: journal.withWalletLock,
  } });
  const plan = await adapter.planWrite(intent);
  const target = { planId: plan.planId, network, walletAddress: row.terms.buyer.wallet };
  const { claim } = createAgreementCreateClaim({ db, ops, transaction, pins, now: Date.now, isStopped: () => false, nextProgress,
    sameProgress: (a, b) => a.status === b.status && a.state.protocol.revision === b.state.protocol.revision });
  const scope = { jobId, writer: intent.writer, logicalAddress, agreementHash: intent.receiptContentHash,
    envelopeHash: sha256Hex(canonicalize(intent.artifact)), network, chainIdentity: IDENTITY };
  return async afterClaim => adapter.takeStorageAnchorHandoff(target, handoff => {
    claim(row, { ...handoff, scope, requestHash: sha256Hex(canonicalize(handoff)) });
    afterClaim?.();
  });
}
