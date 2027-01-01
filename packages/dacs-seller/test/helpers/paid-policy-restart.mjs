import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { JOBS, requestFor, T0 } from './d5-policy-fixtures.mjs';
import { paidPolicy, spendPaidWrites } from './paid-write-budget.mjs';
import { parsePolicyLedger, SELLER_POLICY_WINDOW_MS } from '../../src/devnet-demo/operator-approval.mjs';

const [directory, step] = process.argv.slice(2);
const ledgerPath = join(directory, 'ledger.jsonl');
const hours = step === 'unknown' ? 2 : step === 'retry' ? 1 : 0;
const host = { ledgerPath, clock: { now: () => T0 + hours * SELLER_POLICY_WINDOW_MS } };
let reason;
if (step === 'fill') await spendPaidWrites(host, 12);
else {
  const policy = paidPolicy(host), request = requestFor({ job: JOBS[5] });
  const result = await policy.decide(request);
  reason = result.reason;
  if (result.outcome === 'held') await policy.releaseHeld(request, 'manual-undecided');
  if (result.outcome === 'approved') await policy.settle(request, 'unknown');
}
const { rows } = parsePolicyLedger(readFileSync(ledgerPath, 'utf8'));
const count = outcome => rows.filter(row => row.signAuthorized && row.outcome === outcome).length;
writeFileSync(join(directory, 'buyer.json'), JSON.stringify({ reason, open: count(null), spent: count('spent') }));
process.kill(process.pid, 'SIGKILL');
