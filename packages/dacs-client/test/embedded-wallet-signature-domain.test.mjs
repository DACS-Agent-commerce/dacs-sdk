// The embedded-wallet signer must cover the active signature domain, the same
// message an active-domain node verifies: the bare hash while
// forks.signatureDomain is absent or inactive, and
// `demos-tx:v1:<chain id>:<hash>` once the fork is active. A bare-hash
// signature is not a fallback. No network, chain or funds.
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign, verify } from 'node:crypto';
import test from 'node:test';
import { createSdkWalletSession } from '../src/public/portal/embedded-wallet/sdk-provider.mjs';

const programNameFor = (logicalAddress) => `dacs1-${Buffer.from(logicalAddress, 'utf8').toString('base64url')}`;
const storageAddressFor = (owner, programName, nonce) => `stor-${sha(`${owner.toLowerCase()}:${programName}:${nonce}:`).slice(0, 40)}`;
function nativePayload(from) {
  const amount = '2500000000';
  return {
    content: { type: 'native', from, to: PAYEE, amount, data: ['native', { nativeOperation: 'send', args: [PAYEE, amount] }], nonce: 1, timestamp: 1_700_000_000_000, transaction_fee: { network_fee: 0, rpc_fee: 0, additional_fee: 0, rpc_address: null } },
    signature: null, hash: '', status: '', blockNumber: null,
  };
}
function createPayload(from) {
  const logicalAddress = 'dacs:listing:domain-binding';
  const programName = programNameFor(logicalAddress);
  const storageAddress = storageAddressFor(from, programName, 1);
  const signedListing = {
    listingId: 'domain-binding', listingVersion: '1', offering: { title: 'Domain binding' },
    pricing: { kind: 'fixed', price: { amount: '1', currency: 'DEM' } },
    seller: { displayName: 'seller', publicEndpoint: 'https://seller.test', identity: { presentedBy: `did:demos:agent:${from.slice(2)}` } },
  };
  return {
    content: {
      type: 'storageProgram', from, to: storageAddress, amount: 0, nonce: 1, timestamp: 1_700_000_000_000,
      data: ['storageProgram', { operation: 'CREATE_STORAGE_PROGRAM', storageAddress, programName, encoding: 'json', data: signedListing, metadata: { logicalAddress }, acl: { mode: 'public' }, salt: '', storageLocation: 'onchain' }],
      transaction_fee: { network_fee: 0, rpc_fee: 0, additional_fee: 0, rpc_address: null },
    },
    signature: null, hash: '', status: '', blockNumber: null,
  };
}

const PAYEE = `0x${'7'.repeat(64)}`;
const sha = (value) => createHash('sha256').update(value).digest('hex');
const domainMessage = (chainId, hash) => (chainId === null ? hash : `demos-tx:v1:${chainId}:${hash}`);

function keyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const address = `0x${Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('hex')}`;
  const signText = (message) => sign(null, Buffer.from(message, 'utf8'), privateKey).toString('hex');
  const accepts = (message, signature) => verify(null, Buffer.from(message, 'utf8'), publicKey, Buffer.from(signature, 'hex'));
  return { address, signText, accepts };
}

// What an active-domain node accepts. chainId null is the bare hash.
function nodeAccepts(keys, tx, chainId) {
  return tx?.signature?.type === 'ed25519'
    && keys.accepts(domainMessage(chainId, tx.hash), tx.signature.data);
}

function networkInfo({ fork = 'absent', chainId } = {}) {
  if (fork === 'unreadable') return null;
  if (fork === 'no-forks') return { chainId: chainId ?? 7 };
  const info = { forks: { osDenomination: { activated: false } } };
  if (fork === 'inactive') info.forks.signatureDomain = { activated: false };
  else if (fork === 'active') {
    info.forks.signatureDomain = { activated: true };
    if (chainId !== undefined) info.chainId = chainId;
  } else if (fork === 'bad-flag') info.forks.signatureDomain = { activated: 'true' };
  else if (fork === 'null-fork') info.forks.signatureDomain = null;
  return info;
}

async function world(options = {}) {
  const fork = options.fork ?? 'active';
  const chainId = Object.hasOwn(options, 'chainId') ? options.chainId : 7;
  const signMode = options.signMode ?? 'honest';
  const keys = keyPair();
  const calls = [];
  const confirmed = [];
  const info = networkInfo({ fork, chainId });
  const activeChainId = info?.forks?.signatureDomain?.activated === true && Number.isSafeInteger(info.chainId) && info.chainId >= 0 ? info.chainId : null;
  class TestDemos {
    rpc_url = null;
    newMnemonic() { return 'test phrase'; }
    async connectWallet() {}
    getAddress() { return keys.address; }
    disconnect() {}
    async connect(url) { this.rpc_url = url; }
    async nodeCall(message) {
      calls.push(message);
      if (message === 'getNetworkInfo') {
        if (fork === 'throws') throw new Error('TEST node down');
        return info;
      }
      if (message === 'getNetworkParameters') return { networkFee: 0, rpcFee: 0 };
      if (message === 'getAddressNonce') return 0;
      throw new Error(`unexpected TEST node read ${message}`);
    }
    async signMessage(message) {
      calls.push('signMessage');
      const hash = /([0-9a-f]{64})$/.exec(String(message))?.[1] ?? String(message);
      const covered = signMode === 'bare' ? hash : signMode === 'wrong' ? `demos-tx:v1:8:${hash}` : message;
      return { type: 'ed25519', data: keys.signText(covered) };
    }
    // Locked SDK behavior: the signature covers the bare hash.
    async sign(tx, { nonce }) {
      calls.push('sign');
      const content = structuredClone(tx.content);
      content.from = keys.address;
      content.from_ed25519_address = keys.address;
      content.nonce = nonce;
      if (content.type === 'native') {
        const edit = (type, operation, account, amount) => ({ type, operation, isRollback: false, account, txhash: '', amount });
        content.transaction_fee = { network_fee: '0', rpc_fee: '0', additional_fee: '0', rpc_address: null };
        content.gcr_edits = [
          edit('balance', 'remove', keys.address, content.amount),
          edit('balance', 'add', content.to, content.amount),
          edit('balance', 'remove', keys.address, '1000000000'),
          edit('nonce', 'add', keys.address, 1),
        ];
      } else {
        const op = content.data[1];
        content.transaction_fee = { network_fee: 0, rpc_fee: 0, additional_fee: 0, rpc_address: null };
        content.gcr_edits = [
          { type: 'balance', operation: 'remove', account: keys.address, amount: 1 },
          { type: 'storageProgram', target: op.storageAddress, context: { operation: 'CREATE_STORAGE_PROGRAM', sender: keys.address, data: { variables: op } } },
          { type: 'balance', operation: 'remove', account: keys.address, amount: 1 },
        ];
      }
      const hash = sha(JSON.stringify(content));
      return { content, hash, signature: { type: 'ed25519', data: keys.signText(hash) }, status: '', blockNumber: null };
    }
    async confirm(signed) {
      calls.push('confirm');
      const accepted = nodeAccepts(keys, signed, activeChainId);
      if (!accepted) return { result: 200, response: { data: { valid: false, transaction: signed } } };
      confirmed.push(structuredClone(signed));
      return { result: 200, response: { data: { valid: true, gas_operation: null, transaction: structuredClone(signed) } } };
    }
    async broadcast() {
      calls.push('broadcast');
      return { result: 200, response: { message: 'TEST accepted' } };
    }
  }
  const wallet = createSdkWalletSession({
    DemosCtor: TestDemos,
    approve: async () => true,
    transactionTransport: { profile: 'simulated-loopback', rpcUrl: 'http://127.0.0.1:9/', network: 'testnet' },
  });
  await wallet.create();
  const send = nativePayload(keys.address);
  const create = createPayload(keys.address);
  return {
    keys, calls, confirmed, activeChainId,
    send: () => wallet.request({ method: 'sendTransaction', params: [send] }),
    create: () => wallet.request({ method: 'sendTransaction', params: [create] }),
    count: (name) => calls.filter((call) => call === name).length,
  };
}

test('an active-domain send and CREATE are signed for that domain and accepted by the node', async () => {
  const w = await world({ fork: 'active', chainId: 7 });
  const sent = await w.send();
  assert.equal(sent.success, true, JSON.stringify(sent));
  const tx = w.confirmed[0];
  assert.equal(nodeAccepts(w.keys, tx, 7), true);
  assert.equal(w.keys.accepts(tx.hash, tx.signature.data), false, 'the signature is not over the bare hash');
  assert.equal(w.keys.accepts(`demos-tx:v1:7:${tx.hash}`, tx.signature.data), true);
  const created = await w.create();
  assert.equal(created.success, true, JSON.stringify(created));
  const createTx = w.confirmed[1];
  assert.equal(createTx.content.type, 'storageProgram');
  assert.equal(nodeAccepts(w.keys, createTx, 7), true);
  assert.equal(w.keys.accepts(createTx.hash, createTx.signature.data), false);
  assert.equal(w.count('broadcast'), 2);
});

test('chain id 0 is a valid active domain for a send', async () => {
  const w = await world({ fork: 'active', chainId: 0 });
  const sent = await w.send();
  assert.equal(sent.success, true, JSON.stringify(sent));
  assert.equal(w.keys.accepts(`demos-tx:v1:0:${w.confirmed[0].hash}`, w.confirmed[0].signature.data), true);
  assert.equal(nodeAccepts(w.keys, w.confirmed[0], 0), true);
});

test('a bare-hash signature is refused when the signature domain is active', async () => {
  for (const kind of ['send', 'create']) {
    const w = await world({ fork: 'active', chainId: 7, signMode: 'bare' });
    const result = await w[kind]();
    assert.equal(result.success, false, kind);
    assert.equal(result.error.code, 'payload_mismatch', JSON.stringify(result));
    assert.match(result.error.message, /bare hash is not accepted/);
    assert.equal(w.count('confirm'), 0, kind);
    assert.equal(w.count('broadcast'), 0, kind);
    assert.equal(w.confirmed.length, 0, kind);
  }
});

test('a signature over a different chain id is refused when the signature domain is active', async () => {
  for (const kind of ['send', 'create']) {
    const w = await world({ fork: 'active', chainId: 7, signMode: 'wrong' });
    const result = await w[kind]();
    assert.equal(result.error.code, 'payload_mismatch', `${kind} ${JSON.stringify(result)}`);
    assert.match(result.error.message, /bare hash is not accepted/);
    assert.equal(w.count('confirm'), 0, kind);
  }
});

test('an inactive or unreported signature domain still signs the bare hash', async () => {
  for (const fork of ['inactive', 'absent']) {
    const w = await world({ fork });
    const sent = await w.send();
    assert.equal(sent.success, true, `${fork} ${JSON.stringify(sent)}`);
    const tx = w.confirmed[0];
    assert.equal(nodeAccepts(w.keys, tx, null), true, fork);
    assert.equal(w.keys.accepts(`demos-tx:v1:7:${tx.hash}`, tx.signature.data), false, fork);
    assert.equal(w.count('signMessage'), 0, `${fork} does not re-sign`);
  }
});

for (const [name, options, code] of [
  ['an active fork with no chain id', { fork: 'active', chainId: undefined }, 'signature_domain_malformed'],
  ['an active fork with a negative chain id', { fork: 'active', chainId: -1 }, 'signature_domain_malformed'],
  ['an active fork with a fractional chain id', { fork: 'active', chainId: 1.5 }, 'signature_domain_malformed'],
  ['an active fork with a string chain id', { fork: 'active', chainId: '7' }, 'signature_domain_malformed'],
  ['a signatureDomain flag that is not a boolean', { fork: 'bad-flag' }, 'signature_domain_malformed'],
  ['a null signatureDomain', { fork: 'null-fork' }, 'signature_domain_malformed'],
  ['an unreadable getNetworkInfo answer', { fork: 'unreadable' }, 'signature_domain_unreadable'],
  ['a getNetworkInfo answer with no forks', { fork: 'no-forks' }, 'signature_domain_unreadable'],
  ['a getNetworkInfo read that throws', { fork: 'throws' }, 'signature_domain_unreadable'],
]) {
  test(`${name} fails closed before signing`, async () => {
    const w = await world(options);
    const sent = await w.send();
    assert.equal(sent.error?.code, code, JSON.stringify(sent));
    assert.equal(w.count('sign'), 0);
    assert.equal(w.count('confirm'), 0);
    const created = await w.create();
    assert.equal(created.error?.code, code, JSON.stringify(created));
    assert.equal(w.count('sign'), 0);
  });
}
