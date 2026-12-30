import { registerHooks } from 'node:module';
import { api } from './two-sided-service.mjs';

export { normalizeDemosAddress } from '../../src/signatures.mjs';
export const verifyDemosSignature = ({ message, signature }) => signature === 'test ' + message;

async function challengeStore(w) {
  const adapter = new URL('../../src/host/purchase-challenges.mjs?pay', import.meta.url);
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === adapter.href && specifier === '../signatures.mjs') {
        return { url: import.meta.url, shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
  try {
    const { createPurchaseChallenges } = await import(adapter);
    return createPurchaseChallenges({ db: w.db, store: w.store, now: w.options.now, ttlMs: 60000,
      purpose: w.options.purposes.APPROVE_PURCHASE, origin: w.options.config.publicOrigin });
  } finally { hook.deregister(); }
}

export async function retryPay(w, { stage, immediate, challenge }) {
  const challenges = await challengeStore(w);
  const service = api.createPurchaseService({ ...w.options, challenges, chainReadTimeoutMs: 25 });
  let lane = 0, signal, result, issued;
  w.protocol.withNativePaymentLane = () => { lane++; throw new Error('stop at payment'); };
  if (stage === 'timeout') {
    const step = w.protocol.twoSidedStep;
    w.protocol.twoSidedStep = async (row, save, options) => {
      signal = options?.signal;
      await step(row, save);
      return new Promise(() => {});
    };
    try { await service.issueApprovalChallenge(w.request); }
    catch (error) { result = [error.code, error.message]; }
    w.protocol.twoSidedStep = step;
  }
  if (stage === 'retry' || (stage === 'timeout' && immediate)) {
    const reply = await service.issueApprovalChallenge(w.request);
    issued = { id: reply.challengeId, message: reply.message };
  }
  if (stage === 'approve') {
    try {
      const reply = await service.approve({ ...w.request, challengeId: challenge.id, signature: 'test ' + challenge.message });
      result = reply.operation.status;
    } catch (error) { result = error.code; }
  }
  const id = w.request.operationId;
  return { id, result, issued, lane, aborted: signal?.aborted, status: w.get().status, coordinates: w.coordinates.get(id),
    rows: w.db.prepare('SELECT id, message, consumed_by AS used FROM challenges').all().map(row => ({ ...row })),
    approvals: w.db.prepare('SELECT challenge_id AS id FROM approvals').all().map(row => row.id) };
}
