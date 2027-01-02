import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import examples from '../fixtures/talkWire/examples.json' with { type: 'json' };
const { rules } = examples;

export const relay = Object.freeze({
  origin: 'wss://relay.purchase.test', nodeKey: rules.entry.nodeKey, l2psUid: rules.entry.l2psUid,
});

// Only the forked purchase process imports the SDK with this installation.
// Use the CLI fixture node's chainId and the existing profile's chain identity.
const chainId = 1;
// The first time of the purchase world (tp1-node-fixture.mjs). That file cannot be imported here: it loads the SDK first.
const T0 = 1793102400000;
let create, local, peer, open = false;
// What each side sent over the relay, by account. `cut(account)` may end a side at its next box; `ended` holds the accounts cut off.
export const sent = [];
export const line = { cut: null, ended: new Set() };

function standIn(seeds) {
  local = create({ ...rules, entry: relay, seeds: { ...rules.seeds, ...seeds },
    frames: { ...rules.frames, hello: { ...rules.frames.hello, timestamp: T0 } } }, chainId);
  peer = local.host('buyer');
}

/** From here on the relay knows the wallets of this world and follows its clock. */
export function joinRelay(seeds) {
  standIn(seeds);
  open = true;
  // It also follows when nobody sends. Else an idle connection would only close in the middle of the next sending.
  setInterval(sync, 100).unref();
  return { buyer: local.host('buyer').account, seller: local.host('seller').account, outsider: local.host('outsider').account };
}

const sync = () => local.advance(open ? Math.max(0, Date.now() - peer.now()) : 0);

export async function installRelay() {
  ({ createRelayStandIn: create } = await import('../support/talkRelay.ts'));
  standIn({});
  globalThis.WebSocket = function (url) {
    const socket = peer.socket(url), { send } = socket;
    // Both sides run in this process. A connection belongs to the account that registers on it.
    socket.send = text => {
      const { type, payload } = JSON.parse(text);
      if (type === 'register') {
        const role = ['buyer', 'seller', 'outsider'].find(name => local.host(name).account === payload.publicKey);
        if (role) Object.assign(socket, { role, account: payload.publicKey });
      }
      if (type === 'send') {
        if (line.cut?.(socket.account)) { line.cut = null; line.ended.add(socket.account); }
        else if (!line.ended.has(socket.account)) sent.push({ from: socket.account, messageHash: payload.messageHash });
      }
      if (line.ended.has(socket.account)) return socket.close();
      sync();
      return send.call(socket, text);
    };
    queueMicrotask(sync);
    return socket;
  };

  const target = new URL('../../dist/wire/talkRelay.js', import.meta.url).href;
  const empty = 'export const installedRelays = deepFreeze([]);';
  registerHooks({
    load(url, context, nextLoad) {
      const loaded = nextLoad(url, context);
      if (url !== target) return loaded;
      const source = Buffer.from(loaded.source).toString('utf8');
      assert.equal(source.split(empty).length, 2, 'expected one empty relay table');
      const pin = `{ chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, chainId: ${chainId}, relay: ${JSON.stringify(relay)} }`;
      return { ...loaded, source: source.replace(empty, `export const installedRelays = deepFreeze([${pin}]);`) };
    },
  });
  return peer.config;
}
