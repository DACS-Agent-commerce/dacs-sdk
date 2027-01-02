import { admitWireArtifact, DACS_SELLER_HTTP_PATHS, purchaseDeal } from '@kynesyslabs/dacs/wire';
import { commandExpectation, delegatedCommandBody, reaskHeldBack, refusedWithoutResult, routeEntries, savedAnswer, savedCommandBody } from './delegated-commands.mjs';
import { agreementTerms, readRfqCommitment } from './purchase-protocol.mjs';
import { sessionRequestKey } from './seller-session-records.mjs';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { canonicalSignature } from '../signatures.mjs';
import { exactKeys, same } from './agreement-context-consumer.mjs';
import { rangeApprovalMatches } from './rfq-approval.mjs';
import { Refusal, requireThat } from './rfq-funds.mjs';
import { adoptedProjection, commitmentFields, retainedDeal } from './rfq-payment-record.mjs';

export { adoptedProjection, commitmentFields, retainedDeal };

const admitted = value => admitWireArtifact(Buffer.from(JSON.stringify(value)));
const route = DACS_SELLER_HTTP_PATHS.commitments;
const SHARED_SCOPE_KEYS = Object.freeze(['buyer', 'seller', 'jobId', 'listingPin', 'contextScopeHash', 'agreementHash', 'expiresAt']);
const CAPABILITY_SCOPE_KEYS = Object.freeze([...SHARED_SCOPE_KEYS, 'generation', 'allowedRoutes', 'delegationHash', 'identityPresentationHash']);
const RANGE_ROUTES = Object.freeze(['entry', 'state', 'commitments', 'payments', 'bundleRequest', 'bundleCountersignature',
  'bundleBuyerCopy', 'contextChallenge', 'context'].map(name => DACS_SELLER_HTTP_PATHS[name]));
const isPlain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const refuse = code => ({ ok: false, code });
const methods = (target, names) => names.every(name => typeof target?.[name] === 'function');

// The seller's command right repeats the scope of the begun session, with its generation. Instead of the begin route it lists exactly
// the routes of a talked price, and it adds the hashes of the saved delegation and presentation. Any other field is refused.
function capabilityScopeMatches(p, generation) {
  const scope = p.sessionCommandCapability?.scope, beginScope = p.sessionBegin?.scope, delegation = p.sessionDelegation, bundle = p.buyerBundle;
  if (!exactKeys(scope, CAPABILITY_SCOPE_KEYS) || !same(scope.allowedRoutes, RANGE_ROUTES) || scope.generation !== generation) return false;
  if (!isPlain(beginScope)) return false;
  const begun = { ...beginScope };
  delete begun.route;
  if (!exactKeys(begun, SHARED_SCOPE_KEYS) || !SHARED_SCOPE_KEYS.every(key => same(scope[key], begun[key]))) return false;
  if (!exactKeys(delegation, ['payload', 'signature']) || !isPlain(delegation.payload) || typeof delegation.signature !== 'string' || !isPlain(bundle)) return false;
  try {
    const delegationHash = sha256Hex(canonicalize({ payload: delegation.payload, signature: canonicalSignature(delegation.signature) }));
    return scope.delegationHash === delegationHash && scope.identityPresentationHash === sha256Hex(canonicalize(bundle));
  } catch { return false; }
}

function requestOf(p, jobId) {
  const commands = routeEntries(p, route).reverse();
  const all = Object.values(p.delegatedCommandHandoffs ?? {});
  requireThat(all.filter(entry => entry.route === route).length === commands.length);
  if (!commands.length && !p.commitmentRequest) return null;
  const { requestId: firstId, generation } = p.commitmentRequest ?? {};
  requireThat(commands.length && commands[0][0] === firstId && generation === p.agreementBinding.generation
    && !all.some(entry => entry.reaskOf === firstId && entry.route !== route));
  let latest;
  for (const [requestId, entry] of commands) {
    const body = delegatedCommandBody(p, requestId, route, { jobId });
    requireThat(body.bodyHash === entry.bodyHash && same(body, savedCommandBody(entry))
      && entry.reaskOf === (requestId === firstId ? undefined : firstId));
    if (entry.refusedUnsent) {
      requireThat(latest);
      continue;
    }
    if (latest) requireThat(entry.revision > latest.entry.revision && retryable(latest.entry));
    latest = { requestId, entry, body };
  }
  return latest;
}
const retryable = entry => entry.stage === 'answered' && entry.answer && refusedWithoutResult(route, entry.refusal);

// The operation lock covers recovery, durable handoff, authenticated answer and verified transition.
export function negotiatedPurchase(host) {
  async function adopt(operation, input) {
    const { adoption, local, holder } = host ?? {};
    if (local && methods(adoption, ['adopt']) && typeof input === 'string') return adoption.adopt(local, operation, input);
    if (!local && holder && methods(adoption, ['project'])) return adoption.project(holder, operation, input);
    return refuse('runtime');
  }

  async function check(pipe, operation, fresh) {
    const read = () => structuredClone(pipe.holder.get());
    const initial = read(), terms = initial.terms, p = initial.state.protocol;
    const projection = adoptedProjection(initial), { jobId, agreementHash } = projection;
    const { buyer, seller, listing } = p.agreement.terms;
    const { binding } = host, chain = terms.domain.chainIdentity, { generation } = p.agreementBinding;
    requireThat(initial.id === operation.id && initial.accountId === operation.accountId
      && binding?.profile?.chainIdentity === chain && host.reader.chainIdentity === chain
      && generation === p.sessionCommandCapability.generation && p.agreementBinding.agreementHash === agreementHash);
    const committed = Boolean(p.commitment);
    if (fresh && operation.state) requireThat(initial.status === operation.status && initial.termsHash === operation.termsHash
        && same(p.transfer, operation.state.protocol.transfer) && same(p.agreementBinding, operation.state.protocol.agreementBinding));
    if (committed) requireThat(retainedDeal(initial), 'commitment');
    else requireThat(capabilityScopeMatches(p, generation)
      && p.sessionCommandCapability.expiresAt === Date.parse(initial.expiresAt)
      && !fresh && initial.status === 'agreement_pending' && !p.sellerReceipt && p.stage !== 'seller-committed'
      && rangeApprovalMatches(initial, p.sessionBegin.approvalSnapshot, host.feeLimits));

    function current() {
      const row = read(), protocol = row.state.protocol;
      requireThat(host.binding.profile.chainIdentity === chain && host.reader.chainIdentity === chain
        && row.id === initial.id && row.accountId === initial.accountId && row.status === initial.status
        && same(adoptedProjection(row), projection) && row.termsHash === initial.termsHash
        && (!fresh || same(protocol.transfer ?? null, p.transfer ?? null))
        && same(protocol.agreementBinding, p.agreementBinding) && same(protocol.sessionCommandCapability, p.sessionCommandCapability)
        && (committed ? same(protocol.commitment, p.commitment) && same(protocol.sellerReceipt, p.sellerReceipt)
          : !protocol.commitment && rangeApprovalMatches(row, protocol.sessionBegin.approvalSnapshot, host.feeLimits)));
      return row;
    }
    // The host supplies the elapsed-time clock. Also respect the last durable operation time.
    let observed = Date.parse(terms.preparedAt);
    function clock(row) {
      const now = host.now();
      requireThat(Number.isSafeInteger(now) && now >= Date.parse(terms.preparedAt), 'runtime');
      observed = Math.max(observed, now, Date.parse(row.updatedAt));
      requireThat(Number.isSafeInteger(observed), 'runtime');
      return observed;
    }
    function allowed() {
      const row = current(), now = clock(row);
      requireThat(!row.withdrawnAt && !row.state.protocol.sellerSuspension && host.running(row) === true, 'stopped');
      requireThat(now <= Date.parse(row.expiresAt) - 540_000, 'late');
      return row;
    }
    async function beforeSend() {
      const row = allowed();
      requireThat(await host.authorized(row, agreementHash, 'commit') === true && await host.talkAllowed(jobId) === true, 'denied');
      if (host.local) {
        const deal = await purchaseDeal(host.local, jobId, agreementHash, 'commit');
        requireThat(deal.ok === true && !deal.refusalOnly && same(agreementTerms(deal.value.agreement), p.agreement.terms), deal.code);
      }
      requireThat(same(allowed(), row));
    }

    let request = requestOf(p, jobId);
    if (request && (!request.entry.answer || retryable(request.entry))) {
      requireThat(!committed && await host.reconcile(pipe, request.requestId) === true, 'commitment');
      request = requestOf(current().state.protocol, jobId);
      requireThat(request, 'store');
    }
    if (!request || retryable(request.entry)) {
      requireThat(!committed, 'commitment');
      const firstId = p.commitmentRequest?.requestId;
      if (request) {
        requireThat(await host.verifyAnswer(current(), commandExpectation(p, request.body), request.entry) === true, 'commitment');
        const row = allowed(), protocol = row.state.protocol;
        const sentAt = protocol.sellerRequests?.[sessionRequestKey(request.requestId)]?.sentAt;
        const now = clock(row);
        requireThat((sentAt === undefined || (Number.isSafeInteger(sentAt) && now >= sentAt))
          && !reaskHeldBack(protocol, firstId, now), 'commitment');
      }
      await beforeSend();
      requireThat(same(request, requestOf(allowed().state.protocol, jobId)));
      const options = request ? { members: { reaskOf: firstId } } : { patch: requestId => ({ commitmentRequest: { requestId, generation } }) };
      host.admitCommand(pipe, route, { jobId }, { agreementHash, ...options });
      request = requestOf(current().state.protocol, jobId);
      requireThat(request && !request.entry.answer, 'store');
    }
    if (!request.entry.answer) {
      await beforeSend();
      requireThat(same(request, requestOf(allowed().state.protocol, jobId)));
      await host.runCommand(pipe, request.requestId, undefined, beforeSend);
      request = requestOf(current().state.protocol, jobId);
    }
    const { body, entry } = request;
    requireThat(entry.stage === 'answered' && entry.answer && !entry.refusal && await host.verifyAnswer(current(), commandExpectation(p, body), entry) === true, 'commitment');
    const answer = savedAnswer(entry);
    const scope = { seller, listingPin: listing, binding, request: { jobId, agreementHash, buyer }, sellerReceipt: answer.sellerReceipt };
    const at = await host.projectedCommitmentReceiptTime(admitted(answer.commitment), projection, admitted(p.listing), host.reader, scope);
    const fields = commitmentFields(initial, answer, at);
    if (host.local) {
      const proof = await readRfqCommitment(host.local, jobId, agreementHash, committed ? 'deliver' : 'commit');
      requireThat(proof.ok === true && !proof.refusalOnly && same(proof.value.terms, p.agreement.terms)
        && same(proof.value.commitment.record, fields.record) && same(proof.value.commitment.anchorReceipt, fields.anchorReceipt)
        && proof.value.commitment.committedAt === at, 'commitment');
    }
    const row = current();
    requireThat(same(request, requestOf(row.state.protocol, jobId)) && host.binding.profile.chainIdentity === chain);
    if (committed) {
      requireThat(same(answer.sellerReceipt, p.sellerReceipt) && same(p.commitment, { ...fields, verifiedAt: p.commitment.verifiedAt }), 'commitment');
    } else {
      requireThat(host.running(row) === true && !row.withdrawnAt && !row.state.protocol.sellerSuspension, 'stopped');
      const now = clock(row);
      const patch = { stage: 'seller-committed', sellerReceipt: answer.sellerReceipt, commitment: { ...fields, verifiedAt: new Date(now).toISOString() } };
      requireThat(host.save(row, patch, 'awaiting_approval') === true, 'store');
    }
    return { ok: true, value: fields };
  }

  async function dispatch(operation, fresh) {
    const required = ['withOperation', 'now', 'reader', 'projectedCommitmentReceiptTime', 'verifyAnswer'];
    if (!fresh) required.push('running', 'authorized', 'talkAllowed', 'admitCommand', 'runCommand', 'reconcile', 'save');
    if (!methods(host, required) || (!host.local && !methods(host.holder, ['withOperation']))
      || (host.local && (!host.local.binding || !methods(host.local,
      ['withJob', 'read', 'authorized', 'clock', 'resolve', 'swap', 'readCommitment', 'readCommitmentReceipt'])))) return refuse('runtime');
    try {
      let result;
      const returned = await host.withOperation(operation, async pipe => (result = await check(pipe, operation, fresh)));
      return result && same(result, returned) ? result : refuse('runtime');
    } catch (error) { return refuse(error instanceof Refusal ? error.message : 'commitment'); }
  }
  return { adopt, commit: operation => dispatch(operation, false), recheck: operation => dispatch(operation, true) };
}
