import { bindFixture } from '../fixtures/tp1-authority-reader.mjs';
import { nativeWorld, LANE_PREFIX } from './native-effect-world.mjs';
import { createReopenGrants } from '../../src/wallet/withheld-reopen-grants.mjs';
import { createEffectHistory } from '../../src/wallet/effect-history.mjs';

// Retain the actual debit and acknowledged confirmation before withholding the broadcast.
export async function confirmedWithheldTransfer(t) {
  const bound = await bindFixture(), grants = createReopenGrants();
  const w = nativeWorld(t, { bound, agreement: true });
  const options = { reopenGrants: { consume: grants.consume } };
  w.open({}, options);
  const tx = w.signedTransfer(1), lease = await w.lease();
  try { await w.confirm(tx); } finally { await w.release(lease.leaseId); }
  const lane = LANE_PREFIX + JSON.stringify(['testnet', 'c'.repeat(64), w.address]);
  const history = createEffectHistory({ journal: w.journal() });
  const scope = { operationId: lease.leaseId, lane };
  const { kind, paidWrite, debitOs, pinVersion, artifactHash } =
    (await history.readOperation(scope)).find(r => r.state === 'signed');
  const pass = { ...scope, kind, paidWrite, debitOs, pinVersion, artifactHash, passId: 'withheld' };
  await history.append({ ...pass, state: 'dispatch-started' });
  await history.append({ ...pass, state: 'dispatch-withheld', cause: { code: 'writes_stopped' } });
  const row = { stage: 'failed', hash: tx.hash, nonce: tx.content.nonce, signedTransaction: tx,
    pinVersion, failure: { withheld: true } };
  await w.journal().put(lane, row);
  await w.journal().put('devnet/native-transfer/' + tx.hash, row);
  const reopen = () => w.transport().reopenWithheldBroadcast({ signRpc: w.signRpc,
    capability: grants.register({ ...scope, hash: tx.hash }) });
  return { w, tx, reopen, restart: () => w.restart({}, options) };
}
