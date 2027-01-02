import { canonicalDemosAgentPublicKey, buildNegotiationMessage } from './negotiation-core.mjs';
import { withBuyerLock } from './negotiation-store.mjs';
import { canonicalize } from '@kynesyslabs/dacs/canonical';
import { admission, same, signingTarget } from './negotiation-authority.mjs';
import { milliseconds } from './negotiation-clock.mjs';

const copy = value => JSON.parse(canonicalize(value));
const ok = value => ({ ok: true, value });
const refuse = code => ({ ok: false, code });
const bytesOf = text => new TextEncoder().encode(text);
const matches = (bytes, target) => bytes instanceof Uint8Array && same([...bytes], [...bytesOf(target)]);
const encoded = bytes => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
const signature = bytes => bytes instanceof Uint8Array && bytes.length === 64;
const version = ({ talk, lifecycle }) => ({ talk: milliseconds(talk.revision), lifecycle: lifecycle ? milliseconds(lifecycle.revision) : null });

export function createNegotiationGate(host) {
  const { buyer, accountId } = host;
  async function checked(jobId, action) {
    if (typeof host.withJobLock !== 'function' || typeof host.readAdmission !== 'function' ||
        typeof host.clock?.read !== 'function') return refuse('runtime');
    try {
      return await withBuyerLock(host, jobId, async facts => {
        const { talk } = facts;
        if (talk.heldAbort || talk.abortDraft || talk.ended) return refuse('denied');
        if (['committed', 'checking', 'paid', 'delivered'].includes(facts.payment)) return refuse('denied');
        if (talk.jobId !== jobId || talk.accountId !== accountId) return refuse('changed');
        const result = await host.readAdmission(jobId);
        if (result?.ok !== true || Object.keys(result).length !== 2) return refuse('denied');
        const now = milliseconds(host.clock.read(milliseconds(talk.lastClock)));
        if (now < talk.lastClock) return refuse('changed');
        const code = admission(talk, result.value, { accountId, buyer }, jobId, now);
        return code ? refuse(code) : action(facts, now);
      });
    } catch { return refuse('store'); }
  }

  function talkAllowed(jobId) {
    return checked(jobId, ({ talk, stopped, lifecycle }) => {
      if (talk.paused !== false || stopped !== false || talk.stop || talk.heldPeerAbort || talk.terminalCause || lifecycle?.failure) return refuse('denied');
      return ok(null);
    });
  }

  async function mayBuyerSign(jobId, revision, kind, bytes, approval) {
    if (typeof host.mayBuyerSign !== 'function' || typeof host.store?.talk?.compareAndSwap !== 'function' ||
        (kind === 'agreement' && typeof host.verifyPrimary !== 'function')) return refuse('runtime');
    let expected, request, signed, written;
    try {
      if (!(bytes instanceof Uint8Array)) return refuse('denied');
      [expected, request, bytes] = [copy(revision), copy(approval), Uint8Array.from(bytes)];
    } catch { return refuse('denied'); }
    // Each swap and the unlocked key wait lead back through both fresh reads.
    for (;;) {
      const result = await checked(jobId, async (facts, now) => {
        const { talk } = facts;
        if (!same(version(facts), expected) || (written && !same(talk, written))) return refuse('changed');
        const target = signingTarget(facts, kind, request, now);
        if (!target || !same(target.approval, request) || !matches(bytes, target.bytes)) return refuse('denied');
        const claim = { ...target, jobId, channelId: talk.channelId ?? null, kind, signer: buyer,
          domain: target.bytes.slice(0, target.bytes.indexOf(':v') + 4) };
        const slots = talk.slots ?? [];
        const index = slots.findIndex(slot => same(slot.id, target.id));
        if (index >= 0) {
          const { signature: saved, ...reserved } = slots[index];
          if (!same(reserved, claim) || (kind === 'agreement' && !same(talk.agreementApproval, request))) return refuse('changed');
          if (saved !== undefined) {
            const raw = Uint8Array.from(saved);
            return signature(raw) && same([...raw], saved) ? ok(raw) : refuse('store');
          }
          if (!signed) {
            const call = host.mayBuyerSign(jobId, copy(expected), kind, bytes.slice(), copy(request));
            return { pending: Promise.resolve(call).catch(() => null) };
          }
        } else if (signed || (kind === 'agreement' && talk.agreementApproval)) return refuse('store');
        const next = { ...talk, slots: [...slots], lastClock: now, revision: milliseconds(talk.revision + 1) };
        if (signed) next.slots[index] = { ...claim, signature: signed };
        else {
          next.slots.push(claim);
          if (kind === 'agreement') next.agreementApproval = request;
        }
        const write = await host.store.talk.compareAndSwap('buyer', jobId, talk.revision, copy(next));
        if (write.status !== 'written' || !same(write.record, next)) return refuse('store');
        written = next;
        return { written: next.revision };
      });
      if (result.written) expected.talk = result.written;
      else if (result.pending) {
        const reply = await result.pending;
        if (reply?.ok !== true || Object.keys(reply).length !== 2 || !signature(reply.value)) return refuse('denied');
        signed = [...reply.value];
      } else return result;
    }
  }

  function signers(jobId, revision, approval) {
    const [current, approved] = copy([revision, approval]);
    async function sign(kind, bytes) {
      const result = await mayBuyerSign(jobId, current, kind, bytes, approved);
      if (!result.ok) throw new Error('Buyer signature unavailable');
      return result.value;
    }
    const envelope = raw => ({ signatureVersion: '1', signer: buyer, algorithm: 'ed25519', value: encoded(raw) });
    return {
      async signChannelMessage(draft) {
        const built = buildNegotiationMessage(draft.message);
        if (!same(built.summary, draft.summary) || built.messageHash !== draft.messageHash ||
            !same([...built.signedBytes], [...draft.signedBytes])) throw new Error('Channel draft mismatch');
        return envelope(await sign(built.message.type, built.signedBytes));
      },
      verifyAgreementContribution: input => verifyAgreementContribution(jobId, input),
      agreementSigner: { party: buyer, algorithm: 'ed25519', sign: bytes => sign('agreement', bytes) },
      async signOpening(bytes) { return envelope(await sign('opening', bytes)); },
      async signReceipt(bytes) { return envelope(await sign('receipt', bytes)); },
      async signProof(kind, bytes) {
        if (!['register', 'history'].includes(kind)) throw new Error('Unknown socket proof');
        const raw = await sign(kind, bytes);
        return Array.from(raw, byte => byte.toString(16).padStart(2, '0')).join('');
      },
    };
  }

  async function verifyAgreementContribution(jobId, input) {
    try {
      const { role, party, algorithm, value, signedBytes } = input;
      if (!['buyer', 'seller'].includes(role) || algorithm !== 'ed25519' || typeof value !== 'string' ||
          !/^[A-Za-z0-9_-]{85}[AQgw]$/.test(value) || !(signedBytes instanceof Uint8Array)) return 'invalid';
      const bytes = Uint8Array.from(signedBytes);
      const result = await checked(jobId, async ({ talk }) => {
        const key = canonicalDemosAgentPublicKey(party);
        const expected = 'dacs-payee-bound-agreement:v1:' + talk.plan.agreementHash;
        if (!key || talk.binding[role] !== party || !matches(bytes, expected)) return refuse('denied');
        return ok(await host.verifyPrimary(key, bytes, value));
      });
      return result.ok && result.value === 'valid' ? 'valid' : 'invalid';
    } catch { return 'error'; }
  }
  return { talkAllowed, mayBuyerSign, signers, verifyAgreementContribution };
}
