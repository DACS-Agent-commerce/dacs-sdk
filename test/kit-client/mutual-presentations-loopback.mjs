import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { compositeVerificationAddress, sha256Hex } from '@kynesyslabs/dacs';
import { createOwnListStore as buyerList, OWN_LIST_TABLE as BUYER_TABLE } from '../../packages/dacs-client/src/host/own-list-store.mjs';
import { createOwnListStore as sellerList, OWN_LIST_TABLE as SELLER_TABLE } from '../../packages/dacs-seller/src/dacs/own-list-store.mjs';
import { readWalletCounts, startRelay } from './mutual-presentations-world.mjs';

const claim = (digit) => `did:demos:agent:${digit.repeat(64)}`;
const parties = { buyer: claim('1'), seller: claim('2') };
const accountId = 'local:' + parties.buyer.slice(-64);

export async function openLoopback(t, { clocks, retryAfterMs = 1 }) {
  const directory = mkdtempSync(join(tmpdir(), 'TEST-identity-'));
  const clock = join(directory, 'clock'), dbPath = join(directory, 'buyer.sqlite');
  const sellerPath = join(directory, 'transport', 'transport.sqlite');
  mkdirSync(join(directory, 'transport'));
  const buyerDb = new Database(dbPath), sellerDb = new Database(sellerPath);
  buyerDb.pragma('journal_mode = WAL');
  sellerDb.pragma('journal_mode = WAL');
  const children = new Set(), output = [], creates = [], payments = [];
  let relay, currentTime = Date.now(), input, result, buyer, seller, port;
  t.after(async () => {
    await Promise.all([...children].map((c) => c.kill()));
    await relay?.close();
    buyerDb.close();
    sellerDb.close();
    rmSync(directory, { recursive: true, force: true });
  });
  writeFileSync(clock, String(currentTime));
  buyerDb.exec(`${BUYER_TABLE};
    CREATE TABLE operations(id TEXT PRIMARY KEY, job_id TEXT UNIQUE);
    CREATE TABLE identity_challenges(nonce TEXT PRIMARY KEY, operation_id TEXT, position INTEGER, request TEXT,
      challenge TEXT, digest TEXT, state TEXT, owner TEXT, why TEXT);
    CREATE TABLE identity_refusals(place INTEGER PRIMARY KEY, source TEXT, at INTEGER)`);
  sellerDb.exec(`${SELLER_TABLE};
    CREATE TABLE kit_refused_messages(place INTEGER PRIMARY KEY, source TEXT, at INTEGER);
    CREATE TABLE kit_context_admissions(jobId TEXT PRIMARY KEY, state TEXT)`);
  const mine = buyerList({ db: buyerDb, accountId }), theirs = sellerList({ db: sellerDb });
  mine.add(parties.seller, currentTime);
  theirs.add(parties.buyer, currentTime);
  const ownLists = () => [mine.read(accountId), theirs.read()];
  assert.deepEqual(ownLists().map((list) => list.map((entry) => entry.party)), [[parties.seller], [parties.buyer]]);
  const moveClocks = (ms) => {
    assert.ok(clocks && ms > 0);
    currentTime += ms;
    writeFileSync(clock, String(currentTime));
  };

  function start(isBuyer) {
    const config = { parties, clock, retryAfterMs, dbPath: isBuyer ? dbPath : sellerPath, url: isBuyer ? relay.url : undefined, port: port ?? 0 };
    const child = fork(new URL('./mutual-presentations-role.mjs', import.meta.url), [JSON.stringify(config)], {
      silent: true, execArgv: isBuyer ? [] : ['--import', new URL('../../packages/dacs-seller/test/helpers/kit-guard-fixture.mjs', import.meta.url).href],
    });
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => output.push(chunk.toString()));
    const ready = Promise.withResolvers(), calls = new Map(), exit = once(child, 'exit');
    let serial = 0, stopping = false;
    const fail = (error) => { ready.reject(error); result?.reject(error); };
    const role = {
      ready: ready.promise,
      call(type, args) {
        const response = Promise.withResolvers();
        calls.set(++serial, response);
        child.send({ type, input: args, id: serial });
        return response.promise;
      },
      async kill() {
        stopping = true;
        child.kill('SIGKILL');
        const [, signal] = await exit;
        assert.equal(signal, 'SIGKILL');
        children.delete(role);
      },
    };
    children.add(role);
    child.once('exit', () => { if (!stopping) fail(new Error(output.join(''))); });
    child.on('message', (message) => {
      switch (message.type) {
        case 'ready': ready.resolve(message.port); break;
        case 'failure': fail(new Error(message.message)); break;
        case 'create':
          creates.push({ artifactKind: 'CompositeVerificationRecord', logicalAddress: compositeVerificationAddress(message.jobId, message.about) });
          break;
        case 'older-issued':
          world.older = message;
          moveClocks(600_001);
          child.send({ type: 'continue' });
          break;
        case 'pause':
          if (message.point === 'before-save') world.restartSeller().then(() => moveClocks(300_001)).catch(fail);
          else world.restartBuyer().catch(fail);
          break;
        default: calls.get(message.id).resolve(message.result); calls.delete(message.id);
      }
    });
    return role;
  }
  seller = start(false);
  port = await seller.ready;
  const target = `http://127.0.0.1:${port}`;
  relay = await startRelay({ target });
  buyer = start(true);
  await buyer.ready;
  const drive = () => buyer.call('identify', input).then(result.resolve, result.reject);
  const world = {
    directory, paths: { dbPath }, install: { dataDirectory: directory }, buyerIdentity: { claim: parties.buyer }, sellerClaim: parties.seller,
    relay, ownLists, moveClocks, now: () => currentTime,
    node: { snapshot: () => ({ creates, payments }) },
    publicOutput: () => output.join('') + JSON.stringify([creates, payments, relay.passed.map((m) => m.path)]),
    offsets: () => ({
      passedFrom: relay.passed.length, paymentsFrom: payments.length,
      buyerRefusalPlace: buyerDb.prepare('SELECT COALESCE(MAX(place),0) AS n FROM identity_refusals').get().n,
      sellerRefusalPlace: sellerDb.prepare('SELECT COALESCE(MAX(place),0) AS n FROM kit_refused_messages').get().n,
    }),
    async identify(args) {
      input = args;
      result = Promise.withResolvers();
      if (input.pause === 'before-save') await seller.call('pauseBeforeSave');
      drive();
      return result.promise;
    },
    standing: (args) => buyer.call('standing', args),
    buyerBundleMayLeave: (nonce) => seller.call('buyerBundleMayLeave', { nonce }),
    otherBuyer: (body) => ({ ...body, requestId: body.requestId + '-other',
      buyerIdentityBundle: { ...body.buyerIdentityBundle, presentedBy: claim('3'), presentation: 'other' } }),
    signOtherAnswer: (m) => `other.${sha256Hex(m.reply.body)}`,
    signSellerAnswer: (m) => `fixture.${sha256Hex('fixture' + m.path + m.request + m.body)}`,
    async stopBuyer() { await buyer.kill(); setImmediate(() => result.resolve({})); },
    async restartBuyer() {
      const replacement = start(true);
      await replacement.ready;
      await buyer.kill();
      buyer = replacement;
      if (input.pause === 'record-asked') assert.equal(readWalletCounts(input.walletLog).record, 1);
      input = { ...input, pause: undefined };
      drive();
    },
    async restartSeller() {
      await seller.kill();
      seller = start(false);
      await seller.ready;
      const response = await fetch(target + '/ready');
      assert.equal(await response.text(), 'ready');
    },
  };
  return world;
}
