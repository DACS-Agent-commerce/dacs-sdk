import { twoSidedProfile } from './two-sided-order.mjs';
import assert from 'node:assert/strict';
import { contentHash, DACS_STANDARD_PIN } from '@kynesyslabs/dacs';
import { PHASE1_MODULE_VERSIONS, PHASE1_PROFILE_REVISION } from '@kynesyslabs/dacs/ingress/v1';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { createTwoSidedVet, joinTwoSidedVet } from '../../src/dacs/two-sided-vet.mjs';
import { createOwnListStore } from '../../src/host/own-list-store.mjs';
import { createSqlitePurchaseStore } from '../../src/seams/purchase-store-not-wired.mjs';
import { accountId, buyer, now } from './unpaid-world.mjs';

const seller = 'did:demos:agent:' + '4'.repeat(64);
const job = '01M5YKPJG0248H248H248H248H', second = '01M5YKPJG0248H248H248H248J';
const { chainIdentity, pinVersion } = TP1_APPROVED_IDENTITY_RECORD;
const pin = { base: DACS_STANDARD_PIN, revision: PHASE1_PROFILE_REVISION, modules: PHASE1_MODULE_VERSIONS };
const profile = twoSidedProfile({ chainIdentity, pinVersion });
const requirement = { required: [], optional: [] };
const unused = () => assert.fail('preparation and session checks may not sign records, write or send');

async function join(w, { binding = { profile }, releaseProfiles = [profile], account = accountId, listOwner = { accountId: account }, start = true } = {}) {
  const list = createOwnListStore({ db: w.db, accountId: account });
  const vet = createTwoSidedVet({ ...listOwner, ownList: list, currentProfile: profile, releaseProfiles,
    clock: () => ({ now: now(), uncertainty: 0 }), registry: unused, credentials: { read: unused },
    requirementFor: () => ({ ok: true, value: requirement }), write: unused,
    signatures: { verify: unused, resolvePublicKey: unused }, replies: unused, records: { fetch: unused } });
  const joined = joinTwoSidedVet(vet, { ...w, binding, store: createSqlitePurchaseStore(), freeEndedPlans: () => [] });
  if (start) await joined.usePaymentClock(now);
  async function prepare(jobId, wallet = buyer, listing) {
    const prepared = await joined.prepareTerms(account, seller);
    const terms = { ...(listing && { listing }), buyer: { wallet, accountId: account }, seller: { claim: seller },
      protocol: { ...prepared.terms, jobId, wireProfile: binding.profile } };
    return w.transaction(w.db, () => w.ops.createIdempotent({
      accountId: account, kind: 'purchase', status: 'agreement_pending', idempotencyKey: jobId, request: { jobId },
      terms, termsHash: contentHash(terms), jobId, expiresAt: new Date(now() + 3600000).toISOString(),
      state: { protocol: { ...prepared.forJob(jobId), session: 'vet-pending', paymentRequest: 'no payment request yet',
        listing: { buyerRequirement: requirement, seller: { identity: { presentedBy: seller } } } } },
    }).operation);
  }
  return { list, joined, prepare };
}

export { job, second, seller, profile, pin, join };
