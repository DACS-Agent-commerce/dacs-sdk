import { handoff } from './two-sided-order.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256Hex } from '@kynesyslabs/dacs';
import { checkpoint, payee, world } from './payment-proof-world.mjs';
import { buyer, seller } from '../../../dacs-seller/test/helpers/protocol-fixture.mjs';
import { confirmedBody } from './transfer-answers.mjs';
import { withTransaction } from '../../src/dacs/transfer-record.mjs';
import { BARE_HASH_DOMAIN } from '../../src/dacs/transaction-signature-domain.mjs';
const { createPurchaseService } = await import('../../src/purchases.mjs');

export function paymentDirectory(t) {
  const path = mkdtempSync(join(tmpdir(), 'buyer-payment-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

// One handed-out transaction. The wallet read port has no signing or broadcast method.
export function settlement(t, { two = true, proof = false } = {}) {
  const w = world(t, paymentDirectory(t));
  const reads = [], bodies = new Map(), payer = buyer.address;
  const seen = { status: 'included', execution: 'executed', nonce: 6, payer, payee, amountOs: '100', blockNumber: 103 };
  function transaction(signer, timestamp) {
    const body = confirmedBody(seen, seen.nonce, signer.address);
    body.content.timestamp = timestamp;
    body.hash = sha256Hex(JSON.stringify(body.content));
    body.signature = { type: 'ed25519', data: signer.signBytes(Buffer.from(body.hash)).toString('base64url') };
    bodies.set(body.hash, body);
    return body;
  }
  const own = transaction(buyer, 100);
  if (!two) delete w.protocol.vetStep;
  w.protocol.readIssuedPaymentForHandoff = (order, { expectedHash: hash } = {}) => {
    reads.push(['journal', hash]);
    return { status: 'issued', hash: own.hash, signedTransaction: own };
  };
  w.protocol.readSignatureDomain = () => { reads.push(['domain']); return BARE_HASH_DOMAIN; };
  const service = w.service(options => {
    Object.assign(options.chain, {
      evidenceMode: 'public-chain-read',
      observeTransfer(hash) {
        reads.push(['observe', hash]);
        return withTransaction({ ...seen, txHash: hash }, bodies.get(hash));
      },
      getTransaction(hash) { reads.push(['body', hash]); return bodies.get(hash); },
    });
    return createPurchaseService(options);
  });
  const id = w.approved('approved', payer, two);
  w.coordinates.save({ operationId: id, kind: 'dem-transfer', network: 'testnet', from: payer, target: payee, amountOs: '100',
    nonceFence: 5, expectedNonce: seen.nonce, payload: { content: own.content } });
  const data = proof ? { proofStart: checkpoint(100) } : {};
  w.ops.transition(id, 'approved', 'payment_handoff', two ? handoff(w.get(id), data) : { data });
  const verify = txHash => service.verifyDeal({ accountId: 'account', operationId: id, txHash });
  return { w, id, service, verify, own, reads, other: () => transaction(seller, 100), later: () => transaction(buyer, 101) };
}
