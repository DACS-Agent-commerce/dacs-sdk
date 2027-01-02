import assert from 'node:assert/strict';
import { ageLimits, BASE_REQUIREMENT, contentHash, DEFAULT_AGES, requiredStanding, requirementHash } from '@kynesyslabs/dacs';
import { admitParticipant, expectParticipant, stillAdmitted } from '@kynesyslabs/dacs/ingress/v1';
import { TESTNET_PROFILE_TP1 } from '@kynesyslabs/dacs/wire';
import { LOCAL } from '../fixtures/tp1-authority-reader.mjs';
import { advanceStart } from '../../../../dist/substrate/evidence/start.js';
import { bindIssuanceLane } from '../../src/dacs/purchase-issuance.mjs';
import { bindBuyerPayments } from '../../src/dacs/wallet-release-reader.mjs';
import { createOwnListStore, OWN_LIST_TABLE } from '../../src/host/own-list-store.mjs';
import { bindHostStop, hostStopSourceOf } from '../../src/host-stop.mjs';
import { registerPlanFlightReader, unpaidProofOf } from '../../src/dacs/protocol-purchases.mjs';
import * as client from '../../src/index.mjs';

// Supply the two-sided host reads around the retained world's real challenge, approval,
// handoff and guard. No seller calls, proof of payment or release are supplied here.
export function twoSidedHost(w, results, { walletReader = false } = {}) {
  const { db, accountId, ops, coordinates, verifier, chain } = w;
  const store = client.createSqlitePurchaseStore(), now = () => w.clock;
  db.exec(OWN_LIST_TABLE);
  const list = createOwnListStore({ db, accountId });
  list.add(w.seller.claim, now());
  const entries = () => list.read(accountId), pin = entries()[0].pin;
  const seller = row => ({ jobId: row.terms.protocol.jobId, party: row.terms.seller.claim, role: 'seller' });
  const unused = () => assert.fail('unexpected vet or closing action');
  const checks = {
    provenUnpaid: unpaidProofOf(w.protocol),
    admission: row => ({ status: stillAdmitted(row.state.protocol.versionAdmission, entries(), pin, seller(row)).ok ? 'ok' : 'ended' }),
    requiredCredentials: (row, time) => requiredStanding(row.terms.protocol.requirement, null, time),
    finalResultFrom: 'not-active',
    proofStart() {
      const checkpoint = { height: 6, hash: 'c'.repeat(64) };
      return advanceStart({ chain: { genesisHash: chain.pinnedIdentity }, checkpoint }, [{ number: 6, hash: checkpoint.hash }]);
    },
    provePayment: () => ({ state: 'not-checked', reason: 'evidence-unavailable' }),
    ...results, walletFactsSync: unused, closeUnpaid: unused, closingText: unused,
  };
  const stopped = hostStopSourceOf(w.protocol);
  let clock;
  const protocol = bindHostStop({ ...w.protocol, vetStep: unused, usePaymentClock(fn) { clock = fn; },
    refreshCredentials: (row, { signal }) => !signal.aborted && checks.requiredCredentials(row, clock()) === 'current',
    twoSidedStep: (row, save, { signal }) => store.transaction(db, () => {
      signal.throwIfAborted();
      assert.equal(checks.provenUnpaid(row), true);
      assert.equal(checks.admission(row).status, 'ok');
      assert.equal(checks.requiredCredentials(row, clock()), 'current');
      return save();
    }),
  }, stopped);
  registerPlanFlightReader(protocol, w.protocol);
  let purchaseChecks = checks;
  if (walletReader) {
    bindIssuanceLane(protocol, w.native.source, db, false, true);
    const node = async (message, data, signal) => {
      const reply = await w.native.source.readRpc('/', { method: 'nodeCall', params: [{ message, data }] }, { signal });
      return reply?.result === 200 ? reply.response : null;
    };
    purchaseChecks = bindBuyerPayments(chain, checks, node, accountId, { chainIdentity: chain.pinnedIdentity, network: chain.network });
  }
  const origin = 'https://portal.example.invalid', purpose = 'approve-purchase';
  w.service = client.createPurchaseService({ db, ops, coordinates, verifier, chain, store, now, stopped, protocol, purchaseChecks,
    admission: { binding: w.binding, currentLocal: () => ({ ...LOCAL }) },
    accounts: client.createLocalPurchaseAccount({ db, store, wallet: w.wallet.address, now }),
    challenges: client.createPurchaseChallenges({ db, store, origin, purpose, ttlMs: 300_000, now }),
    purposes: { APPROVE_PURCHASE: purpose }, config: { demAmountEncoding: 'os-string', publicOrigin: origin },
    paymentInclusionMarginMs: 180_000, feeCeilingOs: client.PAID_WRITE_FEE_CEILING_OS });
  return row => {
    const party = seller(row), expected = expectParticipant(entries(), pin, party);
    const admitted = admitParticipant(expected.value, party, now());
    assert.equal(admitted.ok, true);
    Object.assign(row.terms.protocol, { partyCheck: 'two-sided', requirement: BASE_REQUIREMENT,
      requirementHash: requirementHash(BASE_REQUIREMENT), credentialLimits: ageLimits(DEFAULT_AGES) });
    Object.assign(row.state.protocol, { versionAdmission: admitted.value, recipeSnapshotHash: null, session: 'settle-pending', attempts: [] });
  };
}

export function prepareRetainedOrders(w, twoSided = true, results) {
  const prepare = twoSided && twoSidedHost(w, results);
  // Complete the seeded order before approval so the signed challenge, approval,
  // handoff commitment and guard all refer to the same stored terms.
  const seed = w.seedCommitted;
  w.seedCommitted = async (...args) => {
    const purchase = await seed(...args);
    const row = w.ops.get(w.accountId, purchase.operationId);
    row.terms.protocol.wireProfile.modules = TESTNET_PROFILE_TP1.tuple;
    row.terms.protocol.wireProfile.recordWrites = 'before-agreement/v1';
    if (twoSided) prepare(row);
    w.db.prepare('UPDATE operations SET terms = ?, terms_hash = ?, state = ? WHERE id = ?')
      .run(JSON.stringify(row.terms), contentHash(row.terms), JSON.stringify(row.state), row.id);
    return purchase;
  };
}
