import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { once } from 'node:events';
import { usePriceTalks } from './helpers/price-talks.mjs';

usePriceTalks();

const SELF = fileURLToPath(import.meta.url);
const GUARD_HOOK = fileURLToPath(new URL('./helpers/kit-guard-fixture.mjs', import.meta.url));
const RELAY = { origin: 'wss://relay.example.invalid', nodeKey: 'ab'.repeat(32), l2psUid: 'dacs-p2-testnet' };
const NEGOTIATION = { relay: RELAY, settings: { answerMode: 'ask' }, maxOpenTalks: 2, maxOpenPerBuyer: 1 };

async function runChild(mode, dataDirectory, extraArgs = [], { killOn = null } = {}) {
  const args = [
    `--import=${GUARD_HOOK}`,
    '--experimental-vm-modules',
    SELF,
    '--child',
    mode,
    dataDirectory,
    ...extraArgs,
  ];
  const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  let stderrAtStartup = null;
  let killed = false;
  let resolveReady;
  const ready = new Promise(resolve => { resolveReady = resolve; });
  child.stdout.on('data', chunk => {
    const text = chunk.toString();
    stdout += text;
    if (stderrAtStartup === null && stdout.includes('STARTUP_DONE')) stderrAtStartup = stderr;
    if (killOn && !killed && stdout.includes(killOn)) {
      killed = true;
      child.kill('SIGKILL');
    }
    if (stdout.includes('RESULT:')) resolveReady();
  });
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });
  const [code, signal] = await once(child, 'exit');
  resolveReady();
  await ready;
  const line = stdout.split('\n').find(l => l.startsWith('RESULT:'));
  const result = line ? JSON.parse(line.slice('RESULT:'.length)) : null;
  return { code, signal, stdout, stderr, stderrAtStartup: stderrAtStartup ?? stderr, result };
}

async function childMain(mode, dataDirectory) {
  const { registerHooks } = await import('node:module');
  const hook = registerHooks({
    load(url, context, next) {
      const result = next(url, context);
      if (!url.endsWith('/dist/wire/talkRelay.js')) return result;
      const source = Buffer.from(result.source).toString();
      const empty = 'export const installedRelays = deepFreeze([]);';
      assert.ok(source.includes(empty));
      return {
        ...result,
        source: source.replace(
          empty,
          `export const installedRelays = deepFreeze([{ chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, chainId: 1, relay: ${JSON.stringify(RELAY)} }]);`,
        ),
      };
    },
  });
  const { ARTIFACT_SEPARATORS, signComponentArtifact, sha256Hex } = await import('@kynesyslabs/dacs');
  const { DACS_SELLER_HTTP_PATHS } = await import('@kynesyslabs/dacs/wire');
  hook.deregister();

  const { default: fsPromises } = await import('node:fs/promises');
  const { syncBuiltinESMExports } = await import('node:module');
  const { mock } = await import('node:test');
  const { startSellerHost } = await import('../src/host.mjs');
  const { commitmentFixture, paymentEvidenceFor } = await import('./helpers/commitment-fixture.mjs');
  const { contextCapability } = await import('./helpers/host-context-client.mjs');
  const { hostAuthority } = await import('./helpers/kit-wallet-session.mjs');
  const { fetchAsHost, proxyListener } = await import('./helpers/listener-host.mjs');
  const { NOW, seller } = await import('./helpers/protocol-fixture.mjs');
  const { band } = await import('./helpers/range-listing.mjs');
  const { listingPin } = await import('../src/dacs/purchase-protocol.mjs');
  const { createTalkStore } = await import('../src/dacs/negotiation/store.mjs');
  const { createTalkReservations } = await import('../src/dacs/negotiation/reservations.mjs');
  const { createSellerTalk } = await import('../src/dacs/negotiation.mjs');
  const { binding, clear, ok, request } = await import('./helpers/negotiation-places.mjs');
  const { lifecycleRecord } = await import('./helpers/negotiation-store.mjs');

  const { KIT_TP1_VET_MODE } = await import('./helpers/seller-vet-mode.mjs');
  const fakeTest = { after() {}, mock: { getter: () => {}, method: () => {} } };
  const f = await commitmentFixture(fakeTest, { vetMode: KIT_TP1_VET_MODE, publicEndpoint: 'https://seller.example.invalid', deferPaymentEvidence: true });
  const { nativeArtifactAnchor, ...baseConfig } = f.config;
  for (const key of ['durableDirectory', 'commitOnSignature', 'vetMode', 'challengeLedger']) delete baseConfig[key];

  async function rangeListing() {
    const draft = structuredClone(f.config.listing);
    delete draft.signature;
    const { maxTurns, timeoutSec, rfqInitiator, ...price } = band();
    draft.pricing = { kind: 'negotiable', ...price };
    draft.pipeline[0] = { kind: 'negotiate-rfq', parameters: { maxTurns, timeoutSec, rfqInitiator } };
    draft.terms.deadlineSecAfterCommit = 21600;
    return signComponentArtifact(draft, ARTIFACT_SEPARATORS.Listing, {
      signer: seller.claim,
      algorithm: 'ed25519',
      sign: seller.signBytes,
    });
  }

  const listing = await rangeListing();
  const root = join(dataDirectory, 'seller', 'negotiation');
  const firstReq = { ...request(1), seller: seller.claim, listingPin: listingPin(listing) };
  const secondReq = { ...request(2), seller: seller.claim, listingPin: listingPin(listing) };
  const folderName = sha256Hex(`seller\0${firstReq.jobId}`);
  const talkDir = join(root, folderName);
  const liveNow = Math.floor(performance.timeOrigin + performance.now());
  const unavailable = () => ({ ok: false, code: 'runtime' });
  const ports = {
    inspect: () => ok(clear),
    readBinding: input => ok({ ...binding(input), session: { id: input.jobId, expiresAt: liveNow + 7_200_000 } }),
    cleanup: () => 'negotiate-failed',
    read: () => null,
    current: unavailable,
    authorize: unavailable,
    act: unavailable,
    resume: unavailable,
    processJob: unavailable,
    connectSocket: async () => ok({ close: () => {} }),
  };

  if (mode === 'setup-kill-after-mkdir' || mode === 'setup-kill-after-secrets' || mode === 'setup-damaged' || mode === 'setup-begun-missing') {
    // Initialize store via a real host start first.
    const host = await startSellerHost({
      dataDirectory,
      buildCapabilities: async lease => ({
        ...baseConfig,
        ...paymentEvidenceFor(lease),
        artifactAnchor: nativeArtifactAnchor,
        ...hostAuthority(),
        demDeliveryContext: contextCapability(),
        listener: proxyListener(),
        listing,
        negotiation: NEGOTIATION,
        negotiationPorts: () => ports,
      }),
    });
    const { talk } = await createTalkStore({ dataDirectory });
    const record = {
      storeVersion: 1,
      role: 'seller',
      revision: 0,
      jobId: firstReq.jobId,
      binding: { ...binding(firstReq), session: { id: firstReq.jobId, expiresAt: NOW + 7_200_000 } },
      B: NOW + 5_400_000,
      reservation: { at: NOW },
      lastClock: NOW,
      settings: { answerMode: 'ask' },
      settingsRevision: 'initial',
      stopped: false,
      paused: false,
      signatureSlots: {},
      ...(mode === 'setup-kill-after-secrets' ? { secrets: { entrySecret: 'entry-secret-test' } } : {}),
    };

    if (mode === 'setup-kill-after-mkdir') {
      const origMkdir = fsPromises.mkdir;
      mock.method(fsPromises, 'mkdir', async (path, options) => {
        const res = await origMkdir(path, options);
        if (String(path) === talkDir) {
          process.stdout.write(`PAUSED:${folderName}\n`);
          await new Promise(() => {});
        }
        return res;
      });
      syncBuiltinESMExports();
      await talk.create(record);
    }

    if (mode === 'setup-kill-after-secrets') {
      const origLink = fsPromises.link;
      mock.method(fsPromises, 'link', async (from, to) => {
        const res = await origLink(from, to);
        if (String(to) === join(talkDir, 'secrets.json')) {
          process.stdout.write(`PAUSED:${folderName}\n`);
          await new Promise(() => {});
        }
        return res;
      });
      syncBuiltinESMExports();
      await talk.create(record);
    }

    if (mode === 'setup-damaged') {
      assert.equal((await talk.create(record)).status, 'created');
      const talkPath = join(talkDir, 'talk.json');
      const text = readFileSync(talkPath, 'utf8');
      writeFileSync(talkPath, text.replace('"stopped":false', '"stopped":true'));
      await host.close();
      process.stdout.write(`RESULT:${JSON.stringify({ folderName, ok: true })}\n`);
      return;
    }

    if (mode === 'setup-begun-missing') {
      const life = await lifecycleRecord();
      const begun = {
        ...record,
        binding: { ...record.binding, buyer: life.session.buyer.primaryClaim, seller: life.session.seller.primaryClaim },
      };
      assert.equal((await talk.create(begun)).status, 'created');
      mkdirSync(join(talkDir, 'lifecycle', 'records'), { recursive: true, mode: 0o700 });
      unlinkSync(join(talkDir, 'talk.json'));
      await host.close();
      process.stdout.write(`RESULT:${JSON.stringify({ folderName, ok: true })}\n`);
      return;
    }

    await host.close();
    return;
  }

  if (mode === 'restart') {
    const startOk = await startSellerHost({
      dataDirectory,
      buildCapabilities: async lease => ({
        ...baseConfig,
        ...paymentEvidenceFor(lease),
        artifactAnchor: nativeArtifactAnchor,
        ...hostAuthority(),
        demDeliveryContext: contextCapability(),
        listener: proxyListener(),
        listing,
        negotiation: NEGOTIATION,
        negotiationPorts: () => ports,
      }),
    });
    const entryResp = await fetchAsHost()(startOk.url + DACS_SELLER_HTTP_PATHS.entry, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    process.stdout.write('STARTUP_DONE\n');
    const { talk, lifecycle } = await createTalkStore({ dataDirectory });
    const inv1 = await talk.inventory();
    const inv2 = await talk.inventory();
    const places = createTalkReservations(() => null, {
      ...ports,
      ...NEGOTIATION,
      // The host gives its own Listing, from which the time of a new talk is counted. The end of the fixture's Listing has passed by the real clock.
      listing: { ...listing, validity: {} },
      talk,
      now: () => liveNow,
      settingsRevision: 'restart',
    });
    const sameReserve = await places.reserve(firstReq);
    const otherReserve = await places.reserve(secondReq);
    const defaultTalk = createSellerTalk({
      account: seller.claim.split(':').at(-1),
      nodeKey: RELAY.nodeKey,
      subnet: RELAY.l2psUid,
      talk,
      lifecycle,
      now: () => NOW,
      setTimer: setTimeout,
      clearTimer: clearTimeout,
      onError: () => {},
      entry: unavailable,
      act: unavailable,
      resume: unavailable,
      connectSocket: unavailable,
      listJobs: unavailable,
      processJob: unavailable,
    });
    assert.ok(defaultTalk.ok);
    const out = {
      url: startOk.url,
      folderName,
      folderExists: existsSync(talkDir),
      talkJsonExists: existsSync(join(talkDir, 'talk.json')),
      secretsJsonExists: existsSync(join(talkDir, 'secrets.json')),
      entryStatus: entryResp.status,
      inv1Ok: inv1.ok,
      inv1Code: inv1.code ?? null,
      inv1Count: inv1.ok ? inv1.value.length : null,
      inv2Ok: inv2.ok,
      sameReserveOk: sameReserve.ok,
      sameReserveCode: sameReserve.code ?? null,
      otherReserveOk: otherReserve.ok,
      otherReserveCode: otherReserve.code ?? null,
    };
    await startOk.close();
    process.stdout.write(`RESULT:${JSON.stringify(out)}\n`);
    return;
  }

  throw new Error(`unknown mode: ${mode}`);
}

if (process.argv.includes('--child')) {
  const idx = process.argv.indexOf('--child');
  const [mode, dataDirectory] = process.argv.slice(idx + 1);
  await childMain(mode, dataDirectory);
} else {
  for (const [label, setupMode, kind, killOn] of [
    ['SIGKILL right after mkdir (before secrets.json)', 'setup-kill-after-mkdir', 'unfinished', 'PAUSED:'],
    ['SIGKILL right after secrets.json (before talk.json)', 'setup-kill-after-secrets', 'unfinished', 'PAUSED:'],
    ['damaged talk.json', 'setup-damaged', 'held', null],
    ['begun talk missing talk.json (lifecycle/ present)', 'setup-begun-missing', 'held', null],
  ]) {
    test(`real seller process restart after ${label}`, { timeout: 240000 }, async t => {
      const dataDirectory = await mkdtemp(join(tmpdir(), 'TEST-firstfile-'));
      t.after(() => rm(dataDirectory, { recursive: true, force: true }));

      const setup = await runChild(setupMode, dataDirectory, [], { killOn });
      if (killOn) {
        assert.equal(setup.signal, 'SIGKILL', `expected SIGKILL, stderr=${setup.stderr}`);
      } else {
        assert.equal(setup.code, 0, `setup failed: ${setup.stderr}`);
      }

      const root = join(dataDirectory, 'seller', 'negotiation');
      const entriesBefore = (await readdir(root)).filter(n => /^[a-f0-9]{64}$/.test(n));
      assert.equal(entriesBefore.length, 1, `expected 1 talk folder, got ${entriesBefore}`);
      const folderName = entriesBefore[0];
      assert.equal(existsSync(join(root, folderName, 'talk.json')), setupMode === 'setup-damaged');

      const restart = await runChild('restart', dataDirectory);
      assert.equal(restart.code, 0, `restart failed (code=${restart.code}, signal=${restart.signal}):\n${restart.stderr}`);
      assert.ok(restart.result, `missing RESULT in stdout:\n${restart.stdout}\nstderr:\n${restart.stderr}`);
      assert.equal(restart.result.entryStatus, 401, 'listener must open and serve signed route refusal');
      assert.equal(restart.result.folderExists, true, 'folder must remain on disk');

      const mentions = restart.stderrAtStartup.split('\n').filter(line => line.includes(folderName));
      assert.equal(mentions.length, 1, `expected folder ${folderName} named exactly once in startup stderr, got:\n${restart.stderrAtStartup}`);
      const totalMentions = restart.stderr.split('\n').filter(line => line.includes(folderName));
      assert.equal(totalMentions.length, 2, `expected 1 mention per store handle across repeated calls, got:\n${restart.stderr}`);

      if (kind === 'unfinished') {
        assert.equal(restart.result.inv1Ok, true, 'unfinished first write must not hold inventory');
        assert.equal(restart.result.inv1Count, 0, 'unfinished first write must count as no talk');
        assert.equal(restart.result.sameReserveOk, false, 'same talk retry gets a clean refusal');
        assert.equal(restart.result.sameReserveCode, 'store');
        assert.equal(restart.result.otherReserveOk, true, 'unfinished first write must hold no place');
        assert.match(mentions[0], /unfinished|first write|before talk\.json/i);
        if (setupMode === 'setup-kill-after-secrets') {
          assert.equal(restart.result.secretsJsonExists, true, 'secrets.json must stay on disk');
        }
      } else {
        assert.equal(restart.result.inv1Ok, false, 'damaged/begun talk must stay held');
        assert.equal(restart.result.inv1Code, 'store');
        assert.equal(restart.result.sameReserveOk, false, 'same talk must stay refused');
        assert.equal(restart.result.sameReserveCode, 'store');
        assert.equal(restart.result.otherReserveOk, false, 'new price talks must stay closed when held');
        assert.equal(restart.result.otherReserveCode, 'store');
        assert.match(mentions[0], /held|damaged|incomplete|closed/i);
      }
    });
  }
}
