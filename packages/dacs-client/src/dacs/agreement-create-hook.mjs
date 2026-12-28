import { types } from 'node:util';
import { nonSynchronous } from '../util/sqlite-purchase-admission.mjs';
import { deepFreeze } from '../util/deep-freeze.mjs';
import { requireSuccessfulStatements } from '../util/sqlite-statement-boundary.mjs';
import { DemosSr2BridgeError } from './demos-sr2-wallet-bridge.mjs';

// The claim and the host's request share one synchronous transaction. Only a refusal from
// this hook's transaction lets the caller discard the fresh intent on the hook's behalf.
export function createClaimTransaction(db, transaction, onAgreementCreateClaimed) {
  if (onAgreementCreateClaimed !== undefined && (typeof onAgreementCreateClaimed !== 'function' || nonSynchronous(onAgreementCreateClaimed))) {
    throw new TypeError('onAgreementCreateClaimed must be a synchronous function');
  }
  const refusals = new WeakSet();

  function run(save) {
    if (!onAgreementCreateClaimed) return transaction(db, save);
    let offered = false;
    function notify(row, jobId, { planId, nonce, nativeAddress, requestHash, feeCeilingOs }, request) {
      offered = true;
      requireSuccessfulStatements(db, () => {
        const result = onAgreementCreateClaimed({ operationId: row.id, accountId: row.accountId, jobId, planId, nonce, nativeAddress,
          requestHash, ...(feeCeilingOs === undefined ? {} : { feeCeilingOs }), request: deepFreeze(structuredClone(request)) });
        if (types.isPromise(result)) Promise.prototype.then.call(result, undefined, () => {});
        if (result !== undefined) throw new TypeError('onAgreementCreateClaimed must return undefined synchronously');
      });
    }
    // The store checks the transaction again after the callback, including when SQLite ended it.
    try { return transaction(db, () => save(notify)); }
    catch (cause) {
      if (!offered) throw cause;
      const error = new DemosSr2BridgeError('create-not-claimed', 'the Agreement CREATE request was not saved; nothing was issued', { cause });
      refusals.add(error);
      throw error;
    }
  }

  return { run, hookRefused: error => refusals.has(error) };
}
