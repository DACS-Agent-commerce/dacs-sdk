// The proposal result gate of a test that calls the Agreement exchange directly and keeps no purchase row: it verifies the
// captured answer with the client's own verifier against the exchange's plan and keeps the result in memory.
import { revalidateProposalResult, verifyProposalResult } from '../../src/dacs/purchase-protocol.mjs';

/**
 * Returns `{verify, save, revalidate}` for an exchange over `plan` with the buyer's wallet signature `agreementSignature`.
 * `storedProposalText` stands in for the stored proposal bytes, which these callers do not keep; `save` keeps the result in
 * memory, and `revalidate` checks the kept one again.
 */
export function acceptingProposalResultGate({ plan, agreementSignature, storedProposalText = 'TEST-proposal' }) {
  const row = { state: { protocol: { planned: { plan }, signatures: { agreement: agreementSignature }, proposalResult: null } } };
  return {
    verify: ({ answer, stateContribution, anchorInput }) => verifyProposalResult({ plan, buyerSignature: agreementSignature, storedProposalText, answer, stateContribution, anchorInput }),
    save: async ({ result }) => { row.state.protocol.proposalResult = result; return { saved: row }; },
    revalidate: ({ anchorInput }) => revalidateProposalResult({ row, storedProposalText, anchorInput }),
  };
}
