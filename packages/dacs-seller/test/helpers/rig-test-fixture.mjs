// Shared test helper for private rig seller tests: wraps test/rig/fake-node.mjs and adds an optional https-origin
// signed v4 profile variant backed by the same local server via a forwarding fetchImpl.
import { createPrivateKey, sign } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { fakeNode } from '../../../../test/rig/fake-node.mjs';

export { fakeNode };

export function silentStderr() {
  const chunks = [];
  return { write(text) { chunks.push(text); }, text: () => chunks.join('') };
}

// Re-sign fakeNode's profile with an https://127.0.0.1:<port> RPC origin and return a fetchImpl that routes
// requests for that origin to fakeNode's local HTTP listener.
export async function fakeHttpsRigNode(t, origins = {}, build) {
  const node = await fakeNode(t, origins);
  if (build) Object.assign(node.info.nodeVersion, build);
  const raw = JSON.parse(readFileSync(node.options.out, 'utf8'));
  const httpsRpc = node.options.rpc.replace(/^http:/, 'https:');
  const operatorKey = createPrivateKey(readFileSync(join(node.options.keys, 'operator.pem')));
  const deployerKey = createPrivateKey(readFileSync(join(node.options.keys, 'deployment.pem')));

  const payload = { ...raw.deployment.payload, ...(build && { reportedVersion: build.version, commit: build.commit, dirty: build.dirty, artifactSha256: build.artifactSha256 }), endpoint: `${httpsRpc}/` };
  const depSig = { algorithm: 'ed25519', value: sign(null, Buffer.from('dacs-testnet-deployment:v1\n' + canonicalize(payload)), deployerKey).toString('base64url') };
  const body = { ...raw, rpcOrigins: [httpsRpc], deployment: { ...raw.deployment, payload, signature: depSig } };
  delete body.signature;
  const opSig = { algorithm: 'ed25519', value: sign(null, Buffer.from('dacs-rig-profile:v4\n' + canonicalize(body)), operatorKey).toString('base64url') };
  const bytes = Buffer.from(canonicalize({ ...body, signature: opSig }));
  const httpsProfilePath = join(node.dir, 'https-profile.json');
  writeFileSync(httpsProfilePath, bytes, { mode: 0o600 });

  let userHandler = null;
  node.setHandler((message, data, res) => {
    if (userHandler && userHandler(message, data, res)) return true;
    if (message === 'getBlockByNumber' && data?.blockNumber === '0') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ result: 200, response: { number: 0, hash: node.chain.genesisHash }, require_reply: false, extra: '' }));
      return true;
    }
    return false;
  });

  const fetchImpl = async (url, init) => {
    const target = typeof url === 'string' ? url : url.href;
    const rewritten = target.startsWith(httpsRpc) ? node.options.rpc + target.slice(httpsRpc.length) : target;
    const response = await globalThis.fetch(rewritten, init);
    const bodyText = await response.text();
    const out = new Response(bodyText, { status: response.status, headers: response.headers });
    Object.defineProperty(out, 'url', { value: target });
    return out;
  };
  return { ...node, httpsRpc, httpsProfilePath, httpsHash: sha256Hex(bytes), fetchImpl, setHandler(fn) { userHandler = fn; } };
}
