import {
  canonicalize, commitRfqAgreement, contentHash, finalityCommitmentAddress,
  isCanonicalJobId, validateRfqAgreementBinding,
} from '@kynesyslabs/dacs';
import { classifyPurchase, parseRelay } from '@kynesyslabs/dacs/wire';
import { kitOperationAdmitted } from '../../kit-operation-guard.mjs';
import { agreementTerms, commitmentSession, commitmentVerifier } from '../purchase-protocol.mjs';
import { clockTime, time } from './clock.mjs';
import {
  buildFinalizedSession, buildRfqCommitmentResponse, checkCommitmentClock,
  checkCommitmentPublishGates, classifyCommitmentLookup, rfqSellerReceiptOf,
} from './commitment-checks.mjs';
import {
  checkSellerEnds, matchesPointer, proposalArrivalOf, validateCommitmentRequest,
} from './purchase-checks.mjs';

const refuse = (code, extra) => ({ ok: false, code, ...(extra ?? {}) });
const success = value => ({ ok: true, value });
const same = (left, right) => canonicalize(left) === canonicalize(right);
const isFn = values => values.every(value => typeof value === 'function');
const validTime = value => Number.isSafeInteger(value) && value >= 0;

async function readBool(fn, ...args) {
  try {
    const value = await fn(...args);
    return typeof value === 'boolean' ? value : null;
  } catch {
    return null;
  }
}

const COMMITMENT_INTENT_MARGIN_MS = 28 * 60_000;

function expectedFor(jobId, agreement, listingPin) {
  const buyer = agreement.parties.find(party => party.role === 'buyer')?.primaryClaim;
  const seller = agreement.parties.find(party => party.role === 'seller')?.primaryClaim;
  return {
    jobId,
    logicalAddress: finalityCommitmentAddress(jobId),
    agreementHash: contentHash(agreement),
    listingPin,
    parties: [buyer, seller],
    seller,
  };
}

function validIntentBase(existing, jobId, logicalAddress, agreementHash) {
  if (existing === undefined || existing === null) return true;
  if (typeof existing !== 'object' || Array.isArray(existing)) return false;
  return (existing.jobId === undefined || existing.jobId === jobId)
    && (existing.logicalAddress === undefined || existing.logicalAddress === logicalAddress)
    && (existing.agreementHash === undefined || existing.agreementHash === agreementHash);
}

function matchesFinalized(prior, finalized, logicalAddress) {
  if (!prior || !finalized || typeof prior !== 'object' || typeof finalized !== 'object') return false;
  if (prior.logicalAddress !== logicalAddress || finalized.logicalAddress !== logicalAddress) return false;
  if (prior.nativeAddress !== finalized.nativeAddress
      || prior.agreementHash !== finalized.agreementHash
      || prior.recordKind !== finalized.recordKind
      || prior.committedAt !== finalized.committedAt) return false;
  try {
    return Boolean(prior.record && finalized.record
      && contentHash(prior.record) === contentHash(finalized.record)
      && same(prior.anchorTxRef, finalized.anchorTxRef)
      && same(prior.anchorReceipt, finalized.anchorReceipt));
  } catch {
    return false;
  }
}

/**
 * Private seller RFQ commitment coordinator:
 * requires an adopted pointer and settled context, gates creation on clock >= generatedAt
 * (fixing createdAt once), checks finalityCommitmentAddress completeness and journal absence
 * before creating or resuming an unsigned intent, dispatches commitRfqAgreement with
 * validateRfqAgreementBinding, returns only commitment/receipt/sellerReceipt (omitting
 * anchorFeeCeilingOs), and sets session.agreement only at finalization. Never calls
 * talkAllowed after a commitment is finalized.
 */
export function createTalkCommitment(host = {}) {
  const {
    talk, lifecycle, directAgreement, agent, provider, signBytes, readListing,
    readEnds, readStop, readPurchaseStop, talkAllowed, readJournal, readPublishGates,
    approveWrite, readCeilings, readNonce, wall, elapsed, startWall,
    verifySignature = commitmentVerifier,
  } = host;
  if (!Number.isSafeInteger(startWall) || startWall < 0 || !isFn([
    talk?.withJob, talk?.load, talk?.compareAndSwap, lifecycle?.load, directAgreement,
    agent?.readAdoptedSession, agent?.saveFinalizedSession,
    provider?.readSource, provider?.verifyAnchorReceipt, provider?.submit,
    signBytes, readListing, readEnds, readStop, readPurchaseStop, talkAllowed,
    readJournal, readPublishGates, approveWrite, readCeilings, readNonce, wall, elapsed,
    verifySignature,
  ])) return refuse('runtime');

  const freshClock = row => clockTime(row.lastClock, wall(), startWall, elapsed());
  const readOnlyDirectHost = (row, postCommitment = false) => Object.freeze({
    role: 'seller',
    lifecycle: Object.freeze({ load: (...args) => lifecycle.load(...args) }),
    talk: Object.freeze({ load: (...args) => talk.load(...args), parseRelay, classifyPurchase }),
    nowMs: () => freshClock(row),
    talkAllowed: postCommitment ? () => false : id => talkAllowed(id) === true,
    ...(typeof host.verifyAgreementContribution === 'function'
      ? { verifyAgreementContribution: host.verifyAgreementContribution }
      : {}),
  });

  async function saveTalk(jobId, saved, patch, at = freshClock(saved)) {
    const next = {
      ...saved,
      ...patch,
      revision: time(saved.revision + 1),
      lastClock: Math.max(time(saved.lastClock), at),
    };
    const written = await talk.compareAndSwap('seller', jobId, saved.revision, next);
    return written.status === 'written' ? (written.record ?? next) : null;
  }

  async function loadPair(jobId) {
    const loaded = await talk.load('seller', jobId);
    if (loaded.status !== 'ok' || loaded.record?.storeVersion !== 1
        || loaded.record.role !== 'seller' || loaded.record.jobId !== jobId) return null;
    const life = await lifecycle.load('seller', jobId);
    if (life.status !== 'ok' || life.record?.storeVersion !== 2
        || life.record.role !== 'seller' || life.record.jobId !== jobId) return null;
    return { row: loaded.record, record: life.record };
  }

  async function readSource(logicalAddress) {
    let raw;
    try {
      raw = await provider.readSource(logicalAddress);
    } catch {
      return { disposition: 'indeterminate' };
    }
    if (!raw || typeof raw !== 'object') return { disposition: 'indeterminate' };
    if (raw.disposition !== 'present') return raw;
    try {
      return { disposition: 'present', anchored: structuredClone(raw.anchored) };
    } catch {
      return { disposition: 'indeterminate' };
    }
  }

  async function verifyPresent(anchored, { agreement, verifiedListing, rfqSession, sellerClaim, createdAt }) {
    try {
      const finalized = await commitRfqAgreement(
        {
          agreement,
          verifiedListing,
          session: commitmentSession(agreement),
          rfqSession,
          createdAt: validTime(createdAt) ? createdAt : agreement.generatedAt,
          commitmentSigner: {
            algorithm: 'ed25519',
            signer: sellerClaim,
            sign: async () => { throw new Error('unexpected sign during present verification'); },
          },
        },
        {
          resolve: async () => ({ disposition: 'present', anchored: structuredClone(anchored) }),
          verifyAnchorReceipt: async (copy) => provider.verifyAnchorReceipt(copy),
          submit: async () => { throw new Error('unexpected submit during present verification'); },
        },
        verifySignature,
      );
      validateRfqAgreementBinding({
        agreement,
        verifiedListing,
        committedAt: finalized.committedAt,
      });
      return success(finalized);
    } catch {
      return refuse('commitment');
    }
  }

  function checkWindow(jobId, row, record, agreement) {
    const ends = readEnds(jobId);
    const checked = checkSellerEnds(agreement, ends, row.B, record.session?.timeoutMs);
    if (!checked.ok) return checked;
    return freshClock(row) < Math.min(agreement.terms.deadline, ends.session, ends.delegation, ends.command)
      ? success(true) : refuse('late');
  }

  async function checkLivePreCommitment(jobId, row, record, agreement) {
    const stop = await readBool(readStop, jobId);
    const purchaseStop = await readBool(readPurchaseStop, jobId);
    if (stop === null || purchaseStop === null) return refuse('store');
    if (stop || purchaseStop) return refuse('stopped');
    if (talkAllowed(jobId) !== true) return refuse('denied');
    return checkWindow(jobId, row, record, agreement);
  }

  async function checkGates(jobId, agreement, agreementHash, sellerReceipt) {
    let gates;
    let principalOs;
    try {
      principalOs = agreementTerms(agreement).price.amountOs;
      gates = await readPublishGates(jobId, { agreement, agreementHash, sellerReceipt });
    } catch {
      return refuse('commitment');
    }
    return checkCommitmentPublishGates(gates, {
      principalOs,
      reservedMaximumOs: sellerReceipt.reservedMaximumOs,
    });
  }

  async function finalizeWith(jobId, row, record, session, agreement, verifiedListing, finalized, sellerReceipt, rfqSession) {
    try {
      validateRfqAgreementBinding({
        agreement,
        verifiedListing,
        committedAt: finalized.committedAt,
      });
    } catch {
      return refuse('commitment');
    }
    if (!validIntentBase(row.commitmentIntent, jobId, finalized.logicalAddress, finalized.agreementHash)) {
      return refuse('commitment');
    }
    const arrivedAt = proposalArrivalOf(row, record);
    if (!validTime(arrivedAt)) return refuse('missing');
    const nextSession = buildFinalizedSession({
      session,
      agreement,
      finalized,
      rfqSession,
      arrivedAt,
      listing: verifiedListing.listing,
    });
    if (!nextSession.ok) return nextSession;
    const savedSession = await agent.saveFinalizedSession(jobId, nextSession.value);
    if (savedSession?.ok !== true) return refuse(savedSession?.code ?? 'store');
    const nextIntent = {
      ...(row.commitmentIntent ?? {}),
      jobId,
      logicalAddress: finalized.logicalAddress,
      agreementHash: finalized.agreementHash,
      finalized: structuredClone(finalized),
    };
    if (!await saveTalk(jobId, row, { commitmentIntent: nextIntent })) return refuse('store');
    return buildRfqCommitmentResponse({
      commitment: finalized,
      receipt: finalized.anchorReceipt,
      sellerReceipt,
    });
  }

  async function commitTalk(jobId, request) {
    if (!kitOperationAdmitted()) return refuse('kit_operation_guard_off');
    if (!isCanonicalJobId(jobId)) return refuse('invalid');
    return talk.withJob(jobId, async () => {
      const pair = await loadPair(jobId);
      if (!pair) return refuse('store');
      let { row } = pair;
      const { record } = pair;
      const expectedReq = {
        boundHash: row.boundHash,
        sessionId: row.binding?.session?.id,
        generation: row.boundGeneration,
        contextScopeHash: row.binding?.contextScopeHash,
        scope: row.binding?.scope,
      };
      const reqCheck = validateCommitmentRequest(request, jobId, expectedReq);
      if (!reqCheck.ok) return reqCheck;
      if (!matchesPointer(row.purchase, jobId, request.agreementHash)) return refuse('missing');

      const session = await agent.readAdoptedSession(jobId);
      if (!session || session.agreementHash !== request.agreementHash) return refuse('missing');
      const resolved = await directAgreement(readOnlyDirectHost(row, session.commitment != null), jobId, 'resolve', { agreementHash: request.agreementHash });
      if (resolved?.ok !== true || resolved.value?.agreementHash !== request.agreementHash) {
        return refuse(resolved?.code ?? 'agreement');
      }
      const agreement = resolved.value.agreement;
      if (agreement?.derivedFromPattern !== 'rfq' || contentHash(agreement) !== request.agreementHash
          || !same(agreement, record.agreement?.finalized)) return refuse('agreement');

      const listingInfo = readListing(jobId);
      if (listingInfo?.disposition !== 'verified' || classifyPurchase(listingInfo).kind !== 'rfq') {
        return refuse('listing');
      }
      const verifiedListing = { disposition: 'verified', listing: listingInfo.listing, pin: listingInfo.pin };
      const sellerReceipt = rfqSellerReceiptOf(agreement, readCeilings(jobId));
      if (!sellerReceipt.ok) return sellerReceipt;
      const expected = expectedFor(jobId, agreement, listingInfo.pin);
      if (!expected.parties[0] || !expected.seller) return refuse('agreement');
      const rfqSession = resolved.value.rfqSession ?? record.session;
      const sellerClaim = expected.seller;

      // Post-commitment replay never calls talkAllowed.
      if (session.commitment) {
        const read = await readSource(expected.logicalAddress);
        if (read.disposition !== 'present') return refuse('commitment');
        const verified = await verifyPresent(read.anchored, {
          agreement, verifiedListing, rfqSession, sellerClaim, createdAt: row.commitmentIntent?.createdAt,
        });
        if (!verified.ok) return verified;
        if (!matchesFinalized(session.commitment, verified.value, expected.logicalAddress)) {
          return refuse('commitment');
        }
        if (row.commitmentIntent?.finalized) {
          if (!matchesFinalized(row.commitmentIntent.finalized, verified.value, expected.logicalAddress)) {
            return refuse('commitment');
          }
        } else {
          const existing = row.commitmentIntent;
          if (!validIntentBase(existing, jobId, verified.value.logicalAddress, verified.value.agreementHash)) {
            return refuse('commitment');
          }
          const repaired = {
            ...(existing ?? {}),
            jobId,
            logicalAddress: verified.value.logicalAddress,
            agreementHash: verified.value.agreementHash,
            finalized: structuredClone(verified.value),
          };
          if (!await saveTalk(jobId, row, { commitmentIntent: repaired })) return refuse('store');
        }
        return buildRfqCommitmentResponse({
          commitment: session.commitment,
          receipt: session.commitment.anchorReceipt,
          sellerReceipt: sellerReceipt.value,
        });
      }

      if (session.agreement != null) return refuse('changed');

      // Read back before live checks or clocks so already-finalized commitments recover
      // even after talkAllowed lapses, expiry or Stop.
      const read = await readSource(expected.logicalAddress);
      if (read.disposition === 'present') {
        const verified = await verifyPresent(read.anchored, {
          agreement, verifiedListing, rfqSession, sellerClaim, createdAt: row.commitmentIntent?.createdAt,
        });
        if (!verified.ok) return verified;
        if (row.commitmentIntent?.finalized
            && !matchesFinalized(row.commitmentIntent.finalized, verified.value, expected.logicalAddress)) {
          return refuse('commitment');
        }
        return finalizeWith(jobId, row, record, session, agreement, verifiedListing, verified.value, sellerReceipt.value, rfqSession);
      }

      let journal;
      if (read.disposition === 'absent') {
        try {
          journal = await readJournal({
            jobId,
            logicalAddress: expected.logicalAddress,
            nonce: readNonce(jobId),
          });
        } catch {
          return refuse('commitment');
        }
      }
      const lookup = classifyCommitmentLookup({
        read,
        journal,
        savedIntent: row.commitmentIntent,
        expected,
      });
      if (lookup.action === 'hold') return refuse('commitment');

      const liveCheck = await checkLivePreCommitment(jobId, row, record, agreement);
      if (!liveCheck.ok) return liveCheck;

      const clockCheck = checkCommitmentClock({
        nowMs: freshClock(row),
        generatedAt: agreement.generatedAt,
        deadline: agreement.terms.deadline,
        savedCreatedAt: row.commitmentIntent?.createdAt,
        maxCreateAt: validTime(row.B) ? row.B + COMMITMENT_INTENT_MARGIN_MS : undefined,
      });
      if (!clockCheck.ok) return clockCheck;

      const createdAt = clockCheck.value.createdAt;
      if (lookup.action === 'create') {
        const intent = {
          jobId,
          logicalAddress: expected.logicalAddress,
          agreementHash: expected.agreementHash,
          createdAt,
          signingStarted: false,
          publishAsked: false,
        };
        row = await saveTalk(jobId, row, { commitmentIntent: intent });
        if (!row) return refuse('store');
      }

      const gateCheck = await checkGates(jobId, agreement, expected.agreementHash, sellerReceipt.value);
      if (!gateCheck.ok) return gateCheck;

      let innerFailure = null;
      function requireCheck(result) {
        if (!result.ok) { innerFailure = result.code; throw new Error(result.code); }
      }
      let finalized;
      try {
        finalized = await commitRfqAgreement(
          {
            agreement,
            verifiedListing,
            session: commitmentSession(agreement),
            rfqSession,
            createdAt,
            commitmentSigner: {
              algorithm: 'ed25519',
              signer: sellerClaim,
              sign: async (bytes) => {
                requireCheck(await checkLivePreCommitment(jobId, row, record, agreement));
                row = await saveTalk(jobId, row, {
                  commitmentIntent: { ...row.commitmentIntent, signingStarted: true },
                });
                if (!row) { innerFailure = 'store'; throw new Error('store'); }
                requireCheck(checkWindow(jobId, row, record, agreement));
                return signBytes(bytes, { jobId, logicalAddress: expected.logicalAddress });
              },
            },
          },
          {
            resolve: async () => ({ disposition: 'absent' }),
            verifyAnchorReceipt: async (anchored) => provider.verifyAnchorReceipt(anchored),
            submit: async (logicalAddress, commitmentRecord) => {
              requireCheck(await checkLivePreCommitment(jobId, row, record, agreement));
              requireCheck(await checkGates(jobId, agreement, expected.agreementHash, sellerReceipt.value));
              const approved = await readBool(approveWrite, logicalAddress, commitmentRecord);
              if (approved !== true) { innerFailure = 'denied'; throw new Error('denied'); }
              requireCheck(await checkLivePreCommitment(jobId, row, record, agreement));
              row = await saveTalk(jobId, row, {
                commitmentIntent: { ...row.commitmentIntent, publishAsked: true },
              });
              if (!row) { innerFailure = 'store'; throw new Error('store'); }
              requireCheck(checkWindow(jobId, row, record, agreement));
              return provider.submit(logicalAddress, commitmentRecord);
            },
          },
          verifySignature,
        );
      } catch {
        return refuse(innerFailure ?? 'commitment');
      }
      return finalizeWith(jobId, row, record, session, agreement, verifiedListing, finalized, sellerReceipt.value, rfqSession);
    });
  }

  return success(Object.freeze({ commitTalk }));
}
