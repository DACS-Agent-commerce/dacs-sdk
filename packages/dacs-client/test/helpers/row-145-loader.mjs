// One private copy of the retirement path for the negative control. All wallet,
// journal, transport and proof modules keep their normal identities.
import { readFileSync, writeFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';

const withoutProof = '?row-145-without-key-proof';
const bridge = new URL('../../src/dacs/demos-sr2-wallet-bridge.mjs', import.meta.url).href;
const adapter = new URL('../../src/dacs/demos-sr2-adapter.mjs', import.meta.url).href;
const journal = new URL('../../src/wallet/durable-journal.mjs', import.meta.url).href;
const helpers = new URL('./', import.meta.url).href;

export async function resolve(specifier, context, next) {
  const resolved = await next(specifier, context);
  if (context.parentURL === bridge + withoutProof && resolved.url === adapter) {
    return { ...resolved, url: adapter + withoutProof };
  }
  if (!isBuiltin('node:sqlite') && resolved.url === journal && context.parentURL?.startsWith(helpers)) {
    return { ...resolved, url: import.meta.url };
  }
  return resolved;
}

export async function load(url, context, next) {
  const loaded = await next(url, context);
  if (url !== adapter + withoutProof) return loaded;
  const source = Buffer.from(loaded.source).toString();
  const condition = 'await keyCallRow?.retire?.(saved, checkDelivery)';
  if (source.split(condition).length !== 2) throw new Error('Expected exactly one called-key retirement check');
  return { ...loaded, source: source.replace(condition, 'null') };
}

// Node 20 has no node:sqlite. Only the test fixtures use this single-process
// file journal there. Newer runtimes open the normal SQLite wallet journal.
export function openDurableWalletJournal({ path, mode }) {
  const rows = new Map(mode === 'open' ? JSON.parse(readFileSync(path, 'utf8')) : []);
  const held = new Set();
  const store = {
    async get(key) { return structuredClone(rows.get(key)); },
    async entries() { return structuredClone([...rows]); },
    async put(key, value) {
      rows.set(key, structuredClone(value));
      writeFileSync(path, JSON.stringify([...rows]));
    },
    async withWalletLock(key, work) {
      if (held.has(key)) throw new Error('unexpected concurrent wallet operation');
      held.add(key);
      try { return await work({}); } finally { held.delete(key); }
    },
    async withOwnedOrAcquiredLane(key, work) {
      return held.has(key) ? work({}) : store.withWalletLock(key, work);
    },
    async appendUnderLock(lane, key, value) {
      if (!held.has(lane) || rows.has(key)) throw new Error('unexpected history append');
      await store.put(key, value);
    },
    close() { rows.clear(); },
  };
  return store;
}
