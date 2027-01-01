import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readSellerSessionKey } from '../../packages/dacs-seller/src/cli/session-key.mjs';
import { T0 } from '../../packages/dacs-seller/test/helpers/seller-node-wallet-world.mjs';

// The account lists two links. Only the operator's choice belongs in the
// signed presentation. Neither a GCR listing nor that signature is link proof.
export function sellerLinks(twoSided) {
  const host = 'shop.example.com';
  const ref = 'domain:' + host;
  const recordedAt = T0 - 86_400_000;
  const sourceTransaction = { txHash: 'a'.repeat(64), blockNumber: 10 };
  const domains = [
    { username: 'other.example.com', recordedAt, sourceTransaction: { txHash: 'b'.repeat(64), blockNumber: 11 } },
    { username: host, recordedAt, sourceTransaction },
  ];
  const cache = world => join(world.dataDirectory, 'domain-links.json');
  function check(world) {
    const { seller, listing } = world.verification;
    const { claims, presentedBy } = listing.seller.identity;
    assert.equal(presentedBy, seller);
    if (!twoSided) {
      assert.deepEqual(claims, [{ ref: seller }]);
      assert.deepEqual(listing.buyerRequirement.required, []);
      assert.equal(existsSync(cache(world)), false);
      return;
    }
    assert.deepEqual(claims, [{ ref: seller }, { ref, metadata: { demosGcrDomain: {
      context: 'web2.domain', hostname: host, account: world.signer.address.slice(2),
      proofUrl: 'https://' + host + '/.well-known/demos-cci.txt', recordedAt, sourceTransaction,
    } } }]);
    assert.deepEqual(JSON.parse(readFileSync(cache(world), 'utf8')), [{ host, recordedAt: domains[1].recordedAt }]);
  }

  function relink() { domains[1].recordedAt += 1000; }
  async function restart(world) {
    const { dataDirectory, config, node } = world;
    await world.started.close();
    const before = node.broadcasts.map(tx => tx.hash);
    relink();
    const encryptionKey = await readSellerSessionKey({ dataDirectory, filePath: config.delegatedSessions.encryptionKeyPath });
    try {
      const reopened = await world.start({ delegatedSessions: { encryptionKey } });
      assert.ok(reopened.host.sessions);
      check(world);
      assert.deepEqual(node.broadcasts.map(tx => tx.hash), before);
    } finally { encryptionKey.fill(0); }
  }
  return { domains, chosen: [ref], check, relink, restart };
}
