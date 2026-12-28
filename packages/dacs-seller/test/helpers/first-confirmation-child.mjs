// Unshipped test child: signs and keeps one payment-evidence CREATE through a journal over the stand-in wallet chain kept in
// CHAIN_FILE, with the journal's clock at AT, and is killed (SIGKILL) at CUT of its first request to the node:
//   saved    right after the commit that saves the time of the request, before anything is asked;
//   asked    inside the request, after the node has it and before its answer is saved.
// Usage: node first-confirmation-child.mjs CUT JOURNAL_PATH CHAIN_FILE AT
import DatabaseSync from 'better-sqlite3';
import { approvingChainJournal } from './payment-evidence-test-journals.mjs';
import { evidenceInput, walletChain } from './payment-evidence-wallet-chain.mjs';

const [cut, path, chainFile, at] = process.argv.slice(2);
const die = () => process.kill(process.pid, 'SIGKILL');
if (cut === 'saved') {
  const exec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function execThenDie(sql) {
    const answer = Reflect.apply(exec, this, [sql]);
    if (sql === 'COMMIT' && this.prepare("SELECT 1 FROM journal_meta WHERE key GLOB 'confirmation-wait:*'").get()) die();
    return answer;
  };
}
const wallet = walletChain({ file: chainFile });
const journal = approvingChainJournal(path, wallet, { now: () => Number(at), onSend(txHash) {
  wallet.chain.sent = [...(wallet.chain.sent ?? []), txHash];
  wallet.save();
  die();
} });
await journal.ensureEvidence({ ...evidenceInput(wallet.claim), expectedJournalId: journal.journalId, authorize: () => true, recheck: async () => {} });
// Every cut that reaches this line missed it.
process.exit(3);
