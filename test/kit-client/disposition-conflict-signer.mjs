// Unshipped test child: the installed seller's own key signs a SettlementEvidence that names a different transfer than a
// purchase's payment, and its storage CREATE at the purchase's payment evidence address, built as the seller's settlement
// publication builds one. The key is read in place from the prepared install's data directory and closed before the child
// ends; only the signed transaction leaves the child. disposition-world.mjs starts it under the fixture loader's environment,
// which admits the kit's operation guard and lets it reach only the fixture node, over HTTPS trusting the node's CA.
import { readFileSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { connect as tlsConnect } from 'node:tls';
import { ARTIFACT_SEPARATORS, canonicalize, contentHash, isSettlementEvidence, logicalToStorageProgramName, paymentEvidenceAddress, sha256Hex,
  signComponentArtifact } from '@kynesyslabs/dacs';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { agreementProfileFor } from '../../packages/dacs-client/src/wallet/devnet-native-transport.mjs';
import { SELLER_KEY_FILE } from '../../packages/dacs-seller/src/cli/config.mjs';
import { deriveWalletIdentity, validateMnemonic } from '../../packages/dacs-seller/src/cli/node-identity.mjs';
import { sellerNodeConnection, sellerPublicationAuthority, sellerPublications } from '../../packages/dacs-seller/src/cli/seller-composition.mjs';
import { addressForClaim } from '../../packages/dacs-seller/src/dacs/demos-claims.mjs';
import { signatureDomainFromNetworkInfo, transactionSignatureMessage } from '../../packages/dacs-seller/src/dacs/signature-domain.mjs';
import { buildStorageProgramCreatePayload, deriveStorageAddress } from '../../packages/dacs-seller/src/dacs/wallet-transactions.mjs';
import { openSellerKey, SELLER_KEY_FORMAT } from '../../packages/dacs-seller/src/seller-key.mjs';

const MAX_REPLY_BYTES = 1024 * 1024;
const NODE_TIMEOUT_MS = 10_000;

// The parsed answer of one nodeCall `message` to the HTTPS node at `rpcUrl` trusting `ca`. The socket is opened by host and port
// alone, the destination form the loader's network trap admits. Rejects a non-200 answer, a reply over MAX_REPLY_BYTES or a timeout.
function nodeCall({ rpcUrl, ca }, message, data) {
  const { hostname, port } = new URL(rpcUrl);
  return new Promise((resolve, reject) => {
    const sent = httpsRequest(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(NODE_TIMEOUT_MS),
      createConnection: () => tlsConnect({ host: hostname, port: Number(port), ca }) }, (reply) => {
      const chunks = [];
      let size = 0;
      reply.on('data', (chunk) => { size += chunk.length; if (size > MAX_REPLY_BYTES) reply.destroy(new Error('TEST-conflict-node:reply-too-large')); else chunks.push(chunk); });
      reply.on('error', reject);
      reply.on('end', () => {
        const answer = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (reply.statusCode !== 200 || answer.result !== 200) reject(new Error(`TEST-conflict-node:${message}:${reply.statusCode}`));
        else resolve(answer.response);
      });
    });
    sent.on('error', reject);
    sent.end(JSON.stringify({ method: 'nodeCall', params: [{ message, data }] }));
  });
}

/**
 * Signs, with the seller key in `dataDirectory` (whose claim must be `sellerClaim`, the installed Listing's seller), a
 * SettlementEvidence for `jobId` naming the included transfer `otherTransferHash` in block `otherBlockNumber`, and its storage
 * CREATE at `paymentEvidenceAddress(jobId, railId, phaseIndex)` with the seller's next nonce on the node at `rpcUrl` (trusting
 * the CA in `caFile`). `terms` are the planned Agreement's terms (`agreementTerms`); `nowMs` is the CREATE's time. Resolves
 * `{ signedTransaction, hash, logicalAddress }`, the signed transaction `{ hash, content, signature }`. Throws
 * `TEST-conflict-seller` before anything is read when `terms.seller` is another claim, and `TEST-conflict-evidence-invalid` when
 * the signed evidence is not a SettlementEvidence.
 */
export async function signConflictingPaymentEvidence({ dataDirectory, rpcUrl, caFile, sellerClaim, jobId, railId, phaseIndex, terms, otherTransferHash, otherBlockNumber,
  nowMs }) {
  if (terms.seller !== sellerClaim) throw new Error('TEST-conflict-seller');
  const node = { rpcUrl, ca: readFileSync(caFile) }, owner = addressForClaim(sellerClaim);
  const { endpoint, transportAuthority } = sellerNodeConnection({ rpcUrl });
  const { network, chainIdentity, pinVersion } = TP1_APPROVED_IDENTITY_RECORD;
  const networkBinding = { ...agreementProfileFor({ network, chainIdentity, pinVersion, endpoint, transportAuthority }, rpcUrl).transportBinding,
    ...sellerPublications(sellerPublicationAuthority()) };
  const nonce = (await nodeCall(node, 'getAddressNonce', { address: owner })) + 1;
  const domain = signatureDomainFromNetworkInfo(await nodeCall(node, 'getNetworkInfo'));
  const includedAt = (await nodeCall(node, 'getBlockByNumber', { blockNumber: otherBlockNumber })).content.timestamp * 1000;
  const unsigned = { evidenceVersion: '1', jobId, phase: 'pay-dem', outcome: 'success', paymentTxRefs: [{ kind: 'demos', txHash: otherTransferHash, blockNumber: otherBlockNumber }],
    paymentAmount: { amount: terms.price.amount, currency: 'DEM' }, observedAt: includedAt, settlementFinality: { model: 'bft-final', finalityObservedAt: includedAt } };
  const derive = async (mnemonic) => {
    const { claim, privateKey } = await deriveWalletIdentity(mnemonic);
    return { claim, ed25519PrivateKey: privateKey, cleanup: () => privateKey.fill(0) };
  };
  const key = await openSellerKey({ filePath: join(dataDirectory, SELLER_KEY_FILE), dataDirectory, keyFormat: SELLER_KEY_FORMAT, listingSeller: sellerClaim, validateMnemonic, derive });
  try {
    const signedEvidence = await signComponentArtifact(unsigned, ARTIFACT_SEPARATORS.SettlementEvidence, { algorithm: 'ed25519', signer: sellerClaim, sign: (bytes) => key.sign(bytes) });
    if (!isSettlementEvidence(signedEvidence)) throw new Error('TEST-conflict-evidence-invalid');
    const logicalAddress = paymentEvidenceAddress(jobId, railId, phaseIndex), programName = logicalToStorageProgramName(logicalAddress);
    const signedTransaction = buildStorageProgramCreatePayload({ from: owner, storageAddress: deriveStorageAddress(owner, programName, nonce, ''), programName, logicalAddress,
      signedListing: signedEvidence, nonce, timestamp: nowMs });
    Object.assign(signedTransaction.content, { from_ed25519_address: owner, network, chainIdentity });
    signedTransaction.content.data[1].metadata = { logicalAddress, artifactKind: 'SettlementEvidence', contentHash: contentHash(signedEvidence),
      envelopeHash: sha256Hex(canonicalize(signedEvidence)), networkBinding };
    signedTransaction.hash = sha256Hex(JSON.stringify(signedTransaction.content));
    const message = transactionSignatureMessage(domain, signedTransaction.hash);
    signedTransaction.signature = { type: 'ed25519', data: `0x${Buffer.from(key.sign(Buffer.from(message))).toString('hex')}` };
    return { signedTransaction, hash: signedTransaction.hash, logicalAddress };
  } finally { key.close(); }
}

/**
 * The signer child's program: one JSON line `{ type: 'signed', input }` on `input` (signConflictingPaymentEvidence's input), then
 * one JSON line on `output`: `{ type: 'signed', signedTransaction, hash, logicalAddress }` with `signedTransaction` as its JSON
 * text, or `{ type: 'failed', error: { code, message } }` with the thrown error's code (or message). It then waits for `input` to
 * end, so the parent decides when it exits. Resolves the exit status: 0, or 2 after a refusal.
 */
export async function runConflictSigner(input, output) {
  const lines = createInterface({ input })[Symbol.asyncIterator]();
  const { value } = await lines.next();
  let status;
  try {
    const signed = await signConflictingPaymentEvidence(JSON.parse(value).input);
    output.write(`${JSON.stringify({ type: 'signed', ...signed, signedTransaction: JSON.stringify(signed.signedTransaction) })}\n`);
    status = 0;
  } catch (error) {
    output.write(`${JSON.stringify({ type: 'failed', error: { code: error?.code ?? error?.message ?? null, message: String(error?.message ?? error) } })}\n`);
    status = 2;
  }
  while (!(await lines.next()).done) { /* the parent ends the input when it has the answer */ }
  return status;
}
