await import('../../../../test/wire/privateProfile.mjs');
// Reopen the purchase made by the parent. There is only a journal reader and a scripted node.
import { readFileSync } from 'node:fs';
const { world, payee } = await import('../helpers/payment-proof-world.mjs');
const { withTransaction } = await import('../../src/dacs/transfer-record.mjs');
const { BARE_HASH_DOMAIN } = await import('../../src/dacs/transaction-signature-domain.mjs');
const { createPurchaseService } = await import('../../src/purchases.mjs');
const [path, id, cut] = process.argv.slice(2);
const own = JSON.parse(readFileSync(0, 'utf8'));
const w = world(null, path);
w.checks.finalResultFrom = 0;
w.protocol.readSignatureDomain = () => BARE_HASH_DOMAIN;
w.protocol.readIssuedPaymentForHandoff = () => ({ status: 'issued', hash: own.hash, signedTransaction: own });
const service = w.service(options => {
  Object.assign(options.chain, {
    evidenceMode: 'public-chain-read',
    observeTransfer: txHash => withTransaction({ status: 'included', execution: 'executed', nonce: 6,
      payer: own.content.from, payee, amountOs: '100', blockNumber: 103, txHash }, own),
    getTransaction: () => own,
  });
  return createPurchaseService(options);
});
const exec = w.db.exec.bind(w.db);
w.db.exec = sql => {
  const committing = sql === 'COMMIT' && w.get(id).status === 'settled_verified';
  if (committing && cut === 'before') process.kill(process.pid, 'SIGKILL');
  exec(sql);
  if (committing && cut === 'after') process.kill(process.pid, 'SIGKILL');
};
const result = await service.protocolRecheck({ operationId: id, token: w.ops.handoffTokenFor(id) });
throw new Error('settlement commit not reached, got ' + JSON.stringify(result.verification));
