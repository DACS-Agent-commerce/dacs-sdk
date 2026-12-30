// The custody wallet's `request` goes through the real wallet session. A request
// carrying `authorize` is checked again after the operator approves it, and a
// refusal there signs nothing. The custody source is loaded with the real session
// (packages/dacs-client) and a stand-in for the Demos SDK that counts signatures.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { privateModule } from './helpers/private-module.mjs';

const ORIGIN = 'https://TEST.invalid';
const SESSION_URL = new URL('../../dacs-client/src/public/portal/embedded-wallet/sdk-provider.mjs', import.meta.url);
const CLAIMS_URL = new URL('../src/dacs/demos-claims.mjs', import.meta.url);
const STATE_NAME = 'TEST_CUSTODY_GUARDED_REQUEST';
const HASH = 'a'.repeat(64);
const TRANSPORT = Object.freeze({
  profile: 'devnet-agreement',
  network: 'TEST-network',
  rpcUrl: `${ORIGIN}/portal/api/devnet-native-wallet-rpc`,
  bindingUrl: `${ORIGIN}/portal/api/devnet-native-wallet-binding`,
  transportBinding: {
    source: 'devnet-agreement-transport/v1',
    bindingVersion: 'dacs-demos-network-binding/v1',
    bindingId: HASH,
    network: 'TEST-network',
    chainIdentity: HASH,
    pinVersion: '1',
    endpoint: `${ORIGIN}/`,
    transportAuthority: 'TEST-authority',
  },
});

const demosRuntimeStandIn = `
import { createHash } from 'node:crypto';
const state = globalThis.${STATE_NAME};
export class Demos {
  newMnemonic() { state.generated += 1; return \`TEST mnemonic \${state.generated}\`; }
  async connectWallet(mnemonic) { this.mnemonic = mnemonic; this.keypair = { privateKey: new Uint8Array(32).fill(7) }; }
  getAddress() { return '0x' + createHash('sha256').update(this.mnemonic.toLowerCase()).digest('hex'); }
  disconnect() {}
  async signMessage() { state.signatures += 1; return { type: 'ed25519', data: '0'.repeat(128) }; }
}
export class Identities {}
export const validateMnemonic = (mnemonic) => /^test mnemonic \\d+$/i.test(mnemonic);
`;
const dataUrl = (source) => `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
const quoted = (value) => JSON.stringify(String(value));

let custody;
let directory;
before(async () => {
  globalThis[STATE_NAME] = { generated: 0, signatures: 0 };
  custody = await privateModule(new URL('../src/devnet-demo/operator-custody.mjs', import.meta.url), [], (source) => source
    .replace("'../../../dacs-client/src/public/portal/embedded-wallet/sdk-provider.mjs'", quoted(SESSION_URL.href))
    .replace("'../dacs/demos-claims.mjs'", quoted(CLAIMS_URL.href))
    .replace("'../../public/portal/embedded-wallet/demos-runtime.mjs'", quoted(dataUrl(demosRuntimeStandIn))));
  directory = await mkdtemp(join(tmpdir(), 'custody-guarded-request-'));
  await custody.bootstrapTestWalletCustody({ directory, publicOrigin: ORIGIN });
});
after(async () => {
  delete globalThis[STATE_NAME];
  await rm(directory, { recursive: true, force: true });
});

async function openSeller(events = []) {
  const approve = async () => { events.push('approval'); return true; };
  const opened = await custody.openTestWalletCustody({ directory, role: 'seller', publicOrigin: ORIGIN, transactionTransport: TRANSPORT, approve, stopped: () => false });
  return opened.wallet;
}

// The adapter over a session stand-in that records the options it is constructed with, then refuses to open.
const sessionStandIn = `
const state = globalThis.${STATE_NAME};
export const createDevnetAgreementWalletTransport = (transport) => transport;
export function createSdkWalletSession(options) { state.sessionOptions.push(options); throw new Error('TEST session stand-in'); }
`;
async function adapterOverSessionStandIn() {
  return privateModule(new URL('../src/devnet-demo/operator-custody.mjs', import.meta.url), [], (source) => source
    .replace("'../../../dacs-client/src/public/portal/embedded-wallet/sdk-provider.mjs'", quoted(dataUrl(sessionStandIn)))
    .replace("'../dacs/demos-claims.mjs'", quoted(CLAIMS_URL.href))
    .replace("'../../public/portal/embedded-wallet/demos-runtime.mjs'", quoted(dataUrl(demosRuntimeStandIn))));
}

test('the custody wallet with a transport needs the host stop check and hands that same function to its wallet session', async () => {
  const adapter = await adapterOverSessionStandIn();
  globalThis[STATE_NAME].sessionOptions = [];
  const opening = { directory, role: 'seller', publicOrigin: ORIGIN, transactionTransport: TRANSPORT, approve: async () => true };
  await assert.rejects(adapter.openTestWalletCustody(opening), { name: 'TypeError', message: 'stop_seam_invalid' });
  assert.deepEqual(globalThis[STATE_NAME].sessionOptions, [], 'no session is constructed without the stop check');
  const stopped = () => false;
  await assert.rejects(adapter.openTestWalletCustody({ ...opening, stopped }), /TEST session stand-in/);
  assert.equal(globalThis[STATE_NAME].sessionOptions.length, 1);
  assert.equal(globalThis[STATE_NAME].sessionOptions[0].stopped, stopped, 'the session received the exact stop check');
});
const signMessage = { method: 'sign', params: ['TEST message'] };

test('the custody wallet built with a transport tells callers it checks authorization right before signing', async () => {
  assert.equal((await openSeller()).guardsSigning, true);
});

test('a request whose authorize refuses after the operator approved it signs nothing', async () => {
  const events = [];
  const wallet = await openSeller(events);
  const signedBefore = globalThis[STATE_NAME].signatures;
  const answer = await wallet.request(signMessage, { authorize: () => { events.push('authorization'); return 'TEST withdrawn'; } });
  assert.equal(answer.success, false);
  assert.equal(answer.error.code, 'internal_error');
  assert.deepEqual(events, ['approval', 'authorization'], 'authorize ran once, after the approval');
  assert.equal(globalThis[STATE_NAME].signatures, signedBefore, 'nothing was signed');
});

test('an approved write whose broadcast a stop refused after the broadcast-started marker is settled unknown, and no record written after the marker releases its hold', async () => {
  const settled = [];
  const approve = Object.assign(async () => true, { settle: async (request, outcome) => { settled.push([request.id, outcome]); } });
  const attempt = custody.createOperatorApprovalAttempt(approve);
  const refused = { success: false, data: null, error: { code: 'writes_stopped' } };
  for (const [id, records, outcome] of [['started', ['broadcast-started'], 'unknown'], ['later record', ['broadcast-started', 'signed-held'], 'unknown']]) {
    const answer = await attempt.run(async () => {
      await attempt.approve({ id });
      for (const stage of records) attempt.issuing({ stage });
      return refused;
    });
    assert.equal(answer, refused);
    assert.deepEqual(settled.at(-1), [id, outcome]);
  }
});

test('a request whose authorize allows it is signed', async () => {
  const wallet = await openSeller();
  const signedBefore = globalThis[STATE_NAME].signatures;
  const answer = await wallet.request(signMessage, { authorize: () => true });
  assert.equal(answer.success, true);
  assert.equal(globalThis[STATE_NAME].signatures, signedBefore + 1);
});
