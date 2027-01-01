import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, closeSync, constants, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import * as sdk from '@kynesyslabs/dacs';
import { prepareBuyerAnswer as prepare } from '../../packages/dacs-client/src/dacs/buyer-presentation.mjs';
export * from '../../packages/dacs-client/src/dacs/buyer-presentation.mjs';
export * from '@kynesyslabs/dacs';

const hostname = 'buyer.example.com';
const ref = 'domain:' + hostname;
const method = 'demos-gcr-domain';
const day = 86_400_000;
let source, observed, refusal, snapshot;

// The source is set before either the Listing or the session exists. A signed
// presentation, even one containing the correct metadata, is not that source.
export function domainProof(account, signature) {
  const record = { context: 'web2.domain', hostname, account, proofUrl: 'https://' + hostname + '/.well-known/demos-cci.txt',
    sourceTransaction: { txHash: 'c'.repeat(64), blockNumber: 10 }, recordedAt: Date.now() - day + 60_000 };
  source = { status: 'authenticated', record, sourceAuthentication: { inclusionProofCoversTransaction: true, blockFinalized: true },
    writerAuthorization: { writer: account, authorizedAccount: account },
    validationProfile: { profile: 'demos-web2-domain-v1', proofPayload: 'demos:dw2p:ed25519:' + signature } };
}

export const datedClaims = () => [{ ref, metadata: { demosGcrDomain: structuredClone(source.record) } }];

export function prepareBuyerAnswer(protocol, input) {
  assert.deepEqual(input.claims, []);
  assert.equal(input.address.slice(2), source.record.account);
  return prepare(protocol, { ...input, claims: datedClaims() });
}

// Simulate the independently signed domain rules at the credential reader
// input. This does not add a recipe to either participant's session registry.
async function signedDomainRule() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const signedBy = Buffer.from(sdk.rawPublicKey(publicKey)).toString('hex');
  const signer = 'did:demos:agent:' + signedBy;
  const recipe = { ...structuredClone(sdk.IN_CODE_RECIPES.domain), availability: 'live',
    governance: { proposedBy: signer, acceptedAt: 1, anchoring: 'single-signer' } };
  const separator = 'dacs-recipe:v1:';
  const signed = await sdk.signComponentArtifact(recipe, separator, {
    algorithm: 'ed25519', signer, sign: bytes => sdk.ed25519Sign(bytes, privateKey),
  });
  assert.equal(signed.signature.signer, signer);
  assert.ok(sdk.ed25519Verify(sdk.signedBytes(separator, sdk.contentHash(recipe)),
    Buffer.from(signed.signature.value, 'base64url'), publicKey));
  return { source: 'signed', signedBy, recipe };
}

export async function readCredentials(input, deps) {
  const domainRecipe = await signedDomainRule();
  const calls = [];
  const provenLink = location => {
    calls.push(location);
    return structuredClone(source);
  };
  const answer = await sdk.readCredentials(input, { ...deps, domainRecipe, provenLink });
  observed = { input, answer, domainRecipe, calls };
  if (snapshot) await snapshot();
  return answer;
}

// Observe the SDK's own decision. Propagate its refusal unchanged.
export function createOwnRecord(direction, ports) {
  const own = sdk.createOwnRecord(direction, ports);
  return { ...own, async decide(...args) {
    try { return await own.decide(...args); }
    catch (error) { refusal = error; throw error; }
  } };
}

export async function checkDomain({ world, service, auth, jobId }) {
  const { buyerRequirement: demand } = world.verification.listing;
  assert.deepEqual(demand.required, [...sdk.BASE_REQUIREMENT.required,
    { scheme: 'domain', verificationRequired: true, recipeVersion: 1, maxAge: 86400, parameters: { verificationMethod: method } }]);
  const current = () => service.portalOperation(auth.operationId, auth.token);
  const { listing, buyerBundle } = (await current()).state.protocol;
  assert.equal(sdk.contentHash(listing), sdk.contentHash(world.verification.listing));
  assert.deepEqual(buyerBundle.claims[1], { ref, metadata: { demosGcrDomain: source.record } });
  let directory;
  if (process.argv[4] === 'dated-commitment') {
    directory = join(world.root, 'isolated-admission');
    mkdirSync(directory, { mode: 0o700 });
    snapshot = async () => {
      const target = join(directory, 'transport.sqlite');
      closeSync(openSync(target, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600));
      const db = new Database(join(world.dataDirectory, 'transport', 'transport.sqlite'), { readonly: true });
      try {
        await db.backup(target);
        chmodSync(target, 0o600);
      }
      finally { db.close(); }
    };
  }
  // The participant has to accept the presentation and ask its own reader.
  await assert.rejects(service.agreementContextAccept(auth));
  assert.ok(observed);
  const { input, answer, domainRecipe, calls } = observed;
  assert.equal(input.jobId, jobId);
  assert.equal(input.checkedBy, world.signer.claim);
  assert.deepEqual(input.bundle, buyerBundle);
  assert.equal(input.signedBy, source.record.account);
  assert.equal(input.requiredDomainMethod, method);
  assert.equal(input.limits.domain, 86400);
  assert.deepEqual(calls, [source.record.sourceTransaction]);
  assert.equal(answer.read.bundleHash, sdk.identityBundleHash(buyerBundle));
  const [link] = answer.read.credentials;
  assert.equal(link.claim, ref);
  assert.equal(link.method, method);
  assert.equal(link.controlled, true);
  assert.equal(link.decision, 'pass');
  assert.equal(link.reason, 'authenticated');
  assert.equal(link.verifiedAt, source.record.recordedAt);
  assert.equal(link.countsUntil, link.verifiedAt + day);
  assert.ok(link.validUntil > link.countsUntil);
  assert.equal(answer.keep.length, 1);
  assert.equal(sdk.requiredStanding(demand, answer.read, link.countsUntil), 'current');
  assert.equal(sdk.requiredStanding(demand, answer.read, link.countsUntil + 1), 'ended');
  for (const provenLink of [sdk.unprovenDomainLink,
    () => ({ ...source, record: { ...source.record, recordedAt: source.record.recordedAt + 1 } })]) {
    const bad = await sdk.readCredentials(input, { domainRecipe, provenLink, savedPass: () => null, listedLinks: () => [] });
    assert.notEqual(bad.read.credentials[0].decision, 'pass');
    assert.deepEqual(bad.keep, []);
  }
  assert.match(refusal?.message, /party Vet attempts must cover every verifiable requirement path/);
  assert.ok(!(await current()).state.protocol.contextAcceptance?.resolved);
  assert.deepEqual(world.nativeSignatures, []);
  assert.deepEqual(world.node.broadcasts.map(tx => tx.content.data[1].metadata.artifactKind), ['Listing']);
  return { directory, listing, answer, jobId, until: link.countsUntil };
}
