// Take one approved turn on the saved Deliverable while another process waits at approval.
import { readFileSync } from 'node:fs';
import { createDeliverableWalletJournal } from '../../src/dacs/deliverable-wallet-journal.mjs';
import { withDelegatedPaymentCreate, withDirectPaymentCreate } from '../../src/dacs/seller-payment-resume.mjs';
import { readInactiveForkNetworkInfo } from './network-info.mjs';

const { path, input, scope, over = [], direct = false } = JSON.parse(readFileSync(0, 'utf8')), sent = [];
const journal = createDeliverableWalletJournal({
  path, readNetworkInfo: readInactiveForkNetworkInfo,
  readAccountNonce: async () => ({ nonce: 0, blockHeight: 0 }),
  readTransactionState: async ({ txHash }) => over.includes(txHash)
    ? { state: 'never-executed', numberUsedBy: null, sameLogicalAddress: false } : { state: 'absent', checkedThroughBlock: 0 },
  signCreate: async () => { throw new Error('TEST the Deliverable is already signed'); },
  broadcast: async ({ signedTransaction }) => { sent.push(signedTransaction); },
});
try {
  const resume = () => journal.resume({ ...input, expectedJournalId: journal.journalId, paymentCreateAdmission: direct ? 'direct' : 'delegated' }, () => true);
  const answer = await (direct ? withDirectPaymentCreate({ jobId: input.jobId }, resume)
    : withDelegatedPaymentCreate({ jobId: input.jobId, explicitResumeScope: scope }, resume));
  process.stdout.write(JSON.stringify({ answer, sent }));
} catch (error) {
  if (!['session_scope_refused', 'wallet_journal_unreadable', 'explicit_resume_required'].includes(error.code)) throw error;
  process.stdout.write(JSON.stringify({ code: error.code, message: error.message, sent }));
} finally { journal.close(); }
