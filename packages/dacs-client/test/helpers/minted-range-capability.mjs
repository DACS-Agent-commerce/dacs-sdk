// Mints a range capability through the seller's own `sellerSessionStore` and
// `sellerCapabilityStore` over a real temporary seller transport store, so buyer
// tests check the exact capability shape the seller emits instead of a copy.
import crypto from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_SESSION_PATHS } from '@kynesyslabs/dacs/wire';
import { delegatedCommandRoutes, sellerCapabilityStore } from '../../../dacs-seller/src/dacs/seller-delegated-capabilities.mjs';
import { sellerSessionStore } from '../../../dacs-seller/src/dacs/seller-delegated-keys.mjs';
import { sellerRangeScope } from '../../../dacs-seller/src/dacs/seller-range-scope.mjs';
import { createSellerTransportStore } from '../../../dacs-seller/test/helpers/bound-transport-store.mjs';
import { sellerContextScopeHash, sellerStoreInternals } from '../../../dacs-seller/src/dacs/seller-transport-auth.mjs';

const CLAIM = 'did:demos:agent:' + 'ef'.repeat(32);

export function mintRangeCapability({
  listing, listingPin, buyer, seller, jobId, scope, challengeScope,
  delegation, makeBuyerBundle, endpoint, now, requestIdPrefix = 'test',
  commitOnSignature = false, fixedNonce,
}) {
  const dir = mkdtempSync(join(tmpdir(), 'mint-range-cap-'));
  let transport;
  try {
    const range = sellerRangeScope(listing, seller, listingPin);
    if (!range) throw new TypeError('expected an rfq listing for sellerRangeScope');
    transport = createSellerTransportStore({ path: join(dir, 'seller.sqlite'), now: () => now, delegatedKeys: true });
    transport.bind({ seller, kind: 'rfq', listingPin, signedListing: listing });
    const { db, transaction } = sellerStoreInternals(transport);
    const lease = {};
    const tx = {
      db,
      assertLease: value => { if (value !== lease) throw new Error('unexpected lease'); },
      readSession(id) {
        const row = db.prepare('SELECT claim, generation, status, expiresAt, revision FROM seller_delegated_keys WHERE jobId = ?').get(id);
        return row && { ...row, scope };
      },
    };
    const internals = {
      ...tx,
      range,
      now: () => now,
      registerSchema: (_, sql) => db.exec(sql),
      transaction: work => transaction(() => work(tx)),
      seal: bytes => ({ ciphertext: Buffer.from(bytes), nonce: Buffer.alloc(1) }),
      open: row => Buffer.from(row.ciphertext),
    };
    const store = sellerSessionStore(internals);
    const capabilityStore = sellerCapabilityStore(internals);
    db.prepare("INSERT INTO seller_delegated_keys VALUES (?, ?, ?, ?, ?, X'01', X'02', 1, 0, ?, 'live', 1)")
      .run(jobId, buyer, seller, canonicalize(listingPin), CLAIM, scope.expiresAt);

    const scopeHash = sha256Hex(canonicalize(scope));
    const complete = (requestId, expectedRevision) => internals.transaction(active =>
      store.completeAnswerRow({ tx: active, seller, requestId, expectedRevision, proofHeader: 'proof', lease }));
    const reqId = name => `${requestIdPrefix}-${name}`;
    const bodyHashOf = name => sha256Hex(name);
    const baseRequest = (name, route) => ({
      requestId: reqId(name), method: 'POST', path: route, route, bodyHash: bodyHashOf(name), wireBodyHash: null,
      jobId, buyer, seller, listingPin, contextScopeHash: scope.contextScopeHash, agreementHash: null,
    });

    const beginId = reqId('begin');
    const begin = store.reservePreCapability({
      seller, jobId, buyer, requestId: beginId, route: DACS_SELLER_SESSION_PATHS.begin,
      bodyHash: bodyHashOf('begin'), delegationHash: null, scope, scopeHash, challengeScope, lease,
    });
    const stagedBegin = store.stageBeginAnswer({
      seller, requestId: beginId, claim: CLAIM,
      request: { ...baseRequest('begin', DACS_SELLER_SESSION_PATHS.begin), nonce: null, expiresAt: scope.expiresAt, generation: null },
      expectedRevision: begin.revision, lease,
    });
    complete(beginId, stagedBegin.revision);

    const bootstrapId = reqId('bootstrap');
    const delegationHash = store.delegationDigest(delegation);
    const delegationExpiresAt = delegation.payload.expiresAt;
    const bootstrap = store.reservePreCapability({
      seller, jobId, buyer, requestId: bootstrapId, route: DACS_SELLER_SESSION_PATHS.bootstrap,
      bodyHash: bodyHashOf('bootstrap'), delegationHash, scope, scopeHash, challengeScope, lease,
    });
    const onIssueWithin = store.bootstrapAnswerOnIssue({
      seller, requestId: bootstrapId,
      requestBase: { ...baseRequest('bootstrap', DACS_SELLER_SESSION_PATHS.bootstrap), generation: null },
      delegationExpiresAt, expectedRevision: bootstrap.revision, lease,
    });
    const originalRandomBytes = crypto.randomBytes;
    if (fixedNonce !== undefined) {
      crypto.randomBytes = size => (size === 32 ? Buffer.from(fixedNonce, 'hex') : originalRandomBytes(size));
      syncBuiltinESMExports();
    }
    let issued;
    try {
      issued = transport.challenges.issue(
        { jobId, buyer }, sellerContextScopeHash(challengeScope), undefined, onIssueWithin, scope.expiresAt,
      );
    } finally {
      if (fixedNonce !== undefined) {
        crypto.randomBytes = originalRandomBytes;
        syncBuiltinESMExports();
      }
    }
    complete(bootstrapId, bootstrap.revision + 1);

    const buyerBundle = makeBuyerBundle(issued.sessionNonce);
    const presentationBytes = Buffer.from(canonicalize(buyerBundle), 'utf8');
    const presentationHash = sha256Hex(presentationBytes);
    const identityId = reqId('identity');
    const identityRow = store.reservePreCapability({
      seller, jobId, buyer, requestId: identityId, route: DACS_SELLER_SESSION_PATHS.identity,
      bodyHash: bodyHashOf('identity'), delegationHash, scope, scopeHash, challengeScope, lease,
    });
    const allowedRoutes = delegatedCommandRoutes(commitOnSignature, 'rfq');
    const minted = capabilityStore.mintCapability({
      store, jobId, nonce: issued.sessionNonce, presentationHash, presentationBytes,
      scope: { buyer, seller, jobId, listingPin, contextScopeHash: scope.contextScopeHash, allowedRoutes, expiresAt: scope.expiresAt },
      verifiedEndpoint: endpoint, requestId: identityId,
      request: { ...baseRequest('identity', DACS_SELLER_SESSION_PATHS.identity), nonce: issued.sessionNonce, expiresAt: delegationExpiresAt, generation: null },
      expectedRevision: identityRow.revision, lease,
    });
    const parsed = JSON.parse(minted.bodyBytes.toString('utf8'));
    minted.bodyBytes.fill(0);
    return {
      token: parsed.capability,
      scope: parsed.scope,
      generation: parsed.generation,
      expiresAt: parsed.expiresAt,
      request: parsed.request,
      buyerBundle,
      sessionNonce: issued.sessionNonce,
    };
  } finally {
    transport?.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
