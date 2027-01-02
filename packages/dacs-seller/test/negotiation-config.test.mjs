import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { usePriceTalks } from './helpers/price-talks.mjs';

usePriceTalks();
const { parseRelay, TP1_APPROVED_IDENTITY_RECORD } = await import('@kynesyslabs/dacs/wire');
const {
  assertSellerConfigComplete, listingTermsFromConfig, parseSellerConfig, parseSellerConfigForInstallation, readBoundSellerConfig, SellerConfigError,
} = await import('../src/cli/config.mjs');
const { main } = await import('../src/cli/main.mjs');

const { fixed, rules } = JSON.parse(readFileSync(new URL('./fixtures/negotiation-config/examples.json', import.meta.url)));
const relay = { origin: 'wss://relay.example.invalid', nodeKey: 'ab'.repeat(32), l2psUid: 'dacs-p2-testnet' };
const group = { relay, maxOpenTalks: 4, maxOpenPerBuyer: 2, settings: rules };
const pin = { chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, chainId: 1, relay };
const installation = { installedRelays: [pin], sellerRelay: parseRelay };
const bytes = negotiation => Buffer.from(JSON.stringify({ ...fixed, negotiation }));
const parse = (value, hooks = installation) => parseSellerConfigForInstallation(bytes(value), hooks);
const refused = field => error => {
  assert.ok(error instanceof SellerConfigError);
  assert.equal(error.message, 'seller_config_invalid{' + field + '}');
  assert.equal(error.field, field);
  return true;
};

test('Configuration keeps talks off without the group, one installed relay and a seller check', () => {
  const calls = [];
  const sellerRelay = value => { calls.push(value); return parseRelay(value); };
  const ordinary = parseSellerConfig(bytes());
  assert.equal(Object.hasOwn(ordinary, 'negotiation'), false);
  assert.deepEqual(parse(undefined, { ...installation, sellerRelay }), ordinary);
  assertSellerConfigComplete(ordinary);
  assert.throws(() => parseSellerConfig(bytes(group)), refused('$'));
  for (const installedRelays of [undefined, [], [pin, pin]]) {
    assert.throws(() => parse(group, { installedRelays, sellerRelay }), refused('$'));
  }
  assert.throws(() => parse(group, { installedRelays: [pin] }), refused('$'));
  assert.deepEqual(calls, []);
});

test('Configuration requires the four group members and closes both policy objects', () => {
  for (const key of Object.keys(group)) {
    assert.throws(() => parse({ ...group, [key]: undefined }), refused('negotiation.' + key));
  }
  for (const value of [null, [], false, { ...group, rpcUrl: fixed.rpcUrl }]) {
    assert.throws(() => parse(value), refused('negotiation'));
  }
  for (const settings of [null, [], { ...rules, extra: true }]) {
    assert.throws(() => parse({ ...group, settings }), refused('negotiation.settings'));
  }
  for (const answerMode of [undefined, null, 'manual', 'Ask', 1]) {
    assert.throws(() => parse({ ...group, settings: { answerMode } }), refused('negotiation.settings.answerMode'));
  }
});

test('Configuration requires positive safe places per buyer within the total, including exact JSON numbers', () => {
  for (const cap of [1, Number.MAX_SAFE_INTEGER]) {
    const value = { ...group, maxOpenTalks: cap, maxOpenPerBuyer: cap };
    assert.deepEqual(parse(value).negotiation, value);
  }
  for (const key of ['maxOpenTalks', 'maxOpenPerBuyer']) {
    const field = 'negotiation.' + key;
    for (const cap of [0, -1, 1.5, '2', true, null, Number.MAX_SAFE_INTEGER + 1]) {
      assert.throws(() => parse({ ...group, [key]: cap }), refused(field));
    }
    const raw = token => parseSellerConfigForInstallation(
      Buffer.from(bytes({ ...group, [key]: 'cap' }).toString().replace('"cap"', token)), installation);
    for (const token of ['2.00000000000000001', '200000000000000001e-17', '1e1000']) {
      assert.throws(() => raw(token), refused(field));
    }
    assert.equal(raw('20e-1').negotiation[key], 2);
  }
  assert.throws(() => parse({ ...group, maxOpenPerBuyer: 5 }), refused('negotiation.maxOpenPerBuyer'));
});

test('Configuration accepts optional canonical DEM strings and keeps rejected prices out of errors', () => {
  for (const answerMode of ['ask', 'rules']) {
    for (const supplied of [{}, { lowestPrice: '0.000000001' }, { aimPrice: '999999999999999999.999999999' }, rules]) {
      const settings = { ...supplied, answerMode };
      const parsed = parse({ ...group, settings });
      assert.deepEqual(parsed.negotiation.settings, settings);
      assertSellerConfigComplete(parsed);
    }
    for (const key of ['lowestPrice', 'aimPrice']) {
      for (const price of [null, 8, [], '', '0', '-2', '02', '.1', '1.0', '8e2', ' 9', '0.0000000001', '1'.repeat(19), 'private']) {
        assert.throws(() => parse({ ...group, settings: { answerMode, [key]: price } }), error => {
          assert.equal(error.cause, undefined);
          return refused('negotiation.settings.' + key)(error);
        });
      }
    }
  }
});

test('Configuration binds the checked relay to the installed pin and contains relay errors', () => {
  const failure = refused('negotiation.relay');
  for (const change of [{ origin: 'wss://other.invalid' }, { origin: relay.origin + '/' }, { nodeKey: 'cd'.repeat(32) },
    { nodeKey: 'short' }, { l2psUid: 'other' }, { extra: true }, { origin: undefined }]) {
    assert.throws(() => parse({ ...group, relay: { ...relay, ...change } }), failure);
  }
  for (const sellerRelay of [() => null, () => true, () => ({ ...relay, origin: 'wss://other.invalid' }),
    () => { throw new Error('private'); }]) {
    assert.throws(() => parse(group, { ...installation, sellerRelay }), error => {
      assert.equal(error.cause, undefined);
      return failure(error);
    });
  }
});

test('Configuration rechecks completeness and leaves private policy out of listing terms', () => {
  const parsed = parse(group);
  assert.deepEqual(parsed.negotiation, group);
  const terms = config => listingTermsFromConfig(config, 'test-seller');
  assert.deepEqual(terms(parsed), terms(parseSellerConfig(bytes())));
  delete parsed.negotiation.settings.answerMode;
  assert.throws(() => assertSellerConfigComplete(parsed), refused('negotiation.settings.answerMode'));
});

test('Configuration supplies the approved chain root for a streamed relay check', async () => {
  const calls = [];
  const sellerRelay = value => { calls.push(value); return parseRelay(value); };
  const { rpcUrl, negotiation } = parse(group, { ...installation, sellerRelay });
  assert.deepEqual(calls, [relay]);
  assert.equal(rpcUrl, fixed.rpcUrl + '/');
  const signal = new AbortController().signal;
  for (const length of ['003', null]) {
    const data = Uint8Array.of(0, 128, 255);
    const upstream = new Response(data, { status: 503, headers: length === null ? {} : { 'Content-Length': length } });
    const config = {
      rpcUrl, relay: negotiation.relay, chainIdentity: pin.chainIdentity, now: () => 1, until: null,
      async read(body, requestSignal) {
        calls.push([rpcUrl, body, requestSignal]);
        return { status: upstream.status, contentLength: upstream.headers.get('content-length'), body: upstream.body };
      },
    };
    const result = await config.read('{}', signal);
    assert.deepEqual(calls.at(-1), [fixed.rpcUrl + '/', '{}', signal]);
    assert.equal(result.status, 503);
    assert.equal(result.contentLength, length);
    assert.equal(result.body, upstream.body);
    assert.deepEqual((await result.body.getReader().read()).value, data);
  }
});

function runWithInstalledRelays(pins, scriptBody) {
  const talkRelayUrl = new URL('../../../dist/wire/talkRelay.js', import.meta.url).href;
  const loaderSource = `
    export async function load(url, context, nextLoad) {
      const loaded = await nextLoad(url, context);
      if (url !== ${JSON.stringify(talkRelayUrl)}) return loaded;
      const source = Buffer.from(loaded.source).toString('utf8');
      const target = 'export const installedRelays = deepFreeze([]);';
      if (source.split(target).length !== 2) throw new Error('expected one empty installedRelays');
      return { ...loaded, source: source.replace(target, 'export const installedRelays = deepFreeze(' + ${JSON.stringify(JSON.stringify(pins))} + ');') };
    }
  `;
  const loaderUrl = 'data:text/javascript;base64,' + Buffer.from(loaderSource).toString('base64');
  const script = `
    import { register } from 'node:module';
    register(${JSON.stringify(loaderUrl)});
    ${scriptBody}
  `;
  return execFileSync(process.execPath, ['--input-type=module', '--eval', script], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

test('Configuration refuses missing or mismatched installed relay pins and rejects bad chainIdentity/chainId before admitting negotiation', () => {
  const configUrl = new URL('../src/cli/config.mjs', import.meta.url).href;
  const rigContextUrl = new URL('../../../dist/internal/rig-context.js', import.meta.url).href;
  const badPins = [
    [{ chainIdentity: '00'.repeat(32), chainId: 999, relay }],
    [{ relay }],
    [{ chainIdentity: pin.chainIdentity, chainId: -1, relay }],
    [{ chainIdentity: pin.chainIdentity, chainId: '1', relay }],
    [{ chainIdentity: pin.chainIdentity, chainId: 1, relay, extra: true }],
    [{ chainIdentity: pin.chainIdentity, chainId: 1, relay: null }],
  ];
  for (const pins of badPins) {
    assert.throws(() => parseSellerConfigForInstallation(bytes(group), { installedRelays: pins, sellerRelay: parseRelay }), refused('$'));
    const dir = mkdtempSync(join(tmpdir(), 'neg-bad-pin-'));
    try {
      const cfg = { ...fixed, dataDirectory: dir, keyPath: join(dir, 'seller-key.json'), negotiation: group };
      writeFileSync(join(dir, 'seller.json'), JSON.stringify(cfg));
      const ordinary = { ...fixed, dataDirectory: dir, keyPath: join(dir, 'seller-key.json') };
      const out = runWithInstalledRelays(pins, `
        import assert from 'node:assert/strict';
        const { parseSellerConfig, readBoundSellerConfig } = await import(${JSON.stringify(configUrl)});
        const bytes = Buffer.from(${JSON.stringify(JSON.stringify(cfg))});
        const ordinaryBytes = Buffer.from(${JSON.stringify(JSON.stringify(ordinary))});
        assert.throws(() => parseSellerConfig(bytes), { code: 'seller_config_invalid', field: '$' });
        await assert.rejects(() => readBoundSellerConfig(${JSON.stringify(dir)}), { code: 'seller_config_invalid', field: '$' });
        assert.equal(Object.hasOwn(parseSellerConfig(ordinaryBytes), 'negotiation'), false);
        console.log('REFUSED_OK');
      `);
      assert.equal(out.trim(), 'REFUSED_OK');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
  const rigGenesis = '33'.repeat(32);
  const rigPin = { chainIdentity: rigGenesis, chainId: 4242, relay };
  const rigOut = runWithInstalledRelays([rigPin], `
    import assert from 'node:assert/strict';
    const { parseSellerConfig } = await import(${JSON.stringify(configUrl)});
    const { rigScope } = await import(${JSON.stringify(rigContextUrl)});
    const raw = Buffer.from(${JSON.stringify(JSON.stringify({ ...fixed, networkProfile: 'rig.json', negotiation: group }))});
    const rig = { profile: { hash: 'h', chain: { genesisHash: ${JSON.stringify(rigGenesis)} }, signatureChainId: 9999,
      rpcOrigins: ['https://rpc.example.invalid'], sellerOrigins: ['https://seller.example.invalid'],
      directoryOrigins: [], enrollmentAttestationKey: 'a'.repeat(43) } };
    rigScope.run(rig, () => {
      assert.throws(() => parseSellerConfig(raw), { code: 'seller_config_invalid', field: '$' });
    });
    console.log('RIG_REFUSED_OK');
  `);
  assert.equal(rigOut.trim(), 'RIG_REFUSED_OK');
  const dir = mkdtempSync(join(tmpdir(), 'neg-good-pin-'));
  try {
    const cfg = { ...fixed, dataDirectory: dir, keyPath: join(dir, 'seller-key.json'), negotiation: group };
    writeFileSync(join(dir, 'seller.json'), JSON.stringify(cfg));
    const goodOut = runWithInstalledRelays([pin], `
      import assert from 'node:assert/strict';
      const { parseSellerConfig, readBoundSellerConfig } = await import(${JSON.stringify(configUrl)});
      const bytes = Buffer.from(${JSON.stringify(JSON.stringify(cfg))});
      const first = parseSellerConfig(bytes);
      const second = parseSellerConfig(bytes);
      const bound = await readBoundSellerConfig(${JSON.stringify(dir)});
      assert.deepEqual(first.negotiation, ${JSON.stringify(group)});
      assert.deepEqual(second, first);
      assert.deepEqual(bound, first);
      for (const change of [{ origin: 'wss://other.invalid' }, { nodeKey: 'cd'.repeat(32) }, { l2psUid: 'other' }]) {
        const bad = Buffer.from(JSON.stringify({ ...${JSON.stringify(cfg)}, negotiation: { ...${JSON.stringify(group)}, relay: { ...${JSON.stringify(relay)}, ...change } } }));
        assert.throws(() => parseSellerConfig(bad), { code: 'seller_config_invalid', field: 'negotiation.relay' });
      }
      console.log('GOOD_PIN_OK');
    `);
    assert.equal(goodOut.trim(), 'GOOD_PIN_OK');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('CLI prints readable reasons for bad price bands and talk-too-long while hiding unknown keys', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'neg-cli-band-')));
  try {
    const run = async error => {
      let stderr = '';
      const status = await main(['syn', '--data-dir', dir], {
        stdout: { write() {} },
        stderr: { write(chunk) { stderr += chunk; } },
        commands: { syn: { run: async () => { throw error; }, effect: false } },
      });
      return { status, body: JSON.parse(stderr) };
    };
    const invalidBand = 'Give either priceDem or one complete band.';
    const tooLong = 'This price talk could take longer than a purchase may last. Use fewer turns, a shorter time per turn or a longer delivery time.';
    for (const [error, expected] of [
      [new SellerConfigError('talk-too-long', 'listing.band'), { code: 'talk-too-long', field: 'listing.band', hint: tooLong }],
      [new SellerConfigError('seller_config_invalid', 'listing.band'), { code: 'seller_config_invalid', field: 'listing.band', hint: invalidBand }],
      [new SellerConfigError('seller_config_invalid', 'listing.band.maxTurns'), { code: 'seller_config_invalid', field: 'listing.band.maxTurns', hint: invalidBand }],
      [new SellerConfigError('seller_config_invalid', 'listing.band.timeoutSec'), { code: 'seller_config_invalid', field: 'listing.band.timeoutSec', hint: invalidBand }],
      [new SellerConfigError('seller_config_invalid', 'listing.band.minPct'), { code: 'seller_config_invalid', field: 'listing.band.minPct', hint: invalidBand }],
      [new SellerConfigError('seller_config_invalid', 'listing.band.unknownKey'), { code: 'seller_config_invalid', field: '$' }],
      [new SellerConfigError('seller_config_invalid', 'negotiation.settings.privateKey'), { code: 'seller_config_invalid', field: '$' }],
    ]) {
      const result = await run(error);
      assert.equal(result.status, 1, error.code + ':' + error.field);
      assert.deepEqual(result.body, expected, error.code + ':' + error.field);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('readBoundSellerConfig and CLI handle valid pin, no pin, wrong pin, bad band, and no negotiation block', async () => {
  const configUrl = new URL('../src/cli/config.mjs', import.meta.url).href;
  const mainUrl = new URL('../src/cli/main.mjs', import.meta.url).href;
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'neg-bound-')));
  const band = { bandCenter: { amount: '2.5', currency: 'DEM' }, minPct: 20, maxPct: 10, maxTurns: 4, timeoutSec: 300, rfqInitiator: 'buyer' };
  const base = { ...fixed, dataDirectory: dir, keyPath: join(dir, 'seller-key.json') };
  const writeConfig = value => writeFileSync(join(dir, 'seller.json'), typeof value === 'string' ? value : JSON.stringify(value));
  try {
    // No negotiation block at all: accepted with shipped empty installedRelays.
    writeConfig(base);
    assert.equal(Object.hasOwn(await readBoundSellerConfig(dir), 'negotiation'), false);
    // Negotiation block with no installed pin: refused at start.
    writeConfig({ ...base, negotiation: group });
    await assert.rejects(() => readBoundSellerConfig(dir), refused('$'));
    // Valid block with injected pin, wrong relay, bad band (both price forms and non-integer maxTurns), and no block.
    const out = runWithInstalledRelays([pin], `
      import assert from 'node:assert/strict';
      import { writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      const { readBoundSellerConfig } = await import(${JSON.stringify(configUrl)});
      const { main } = await import(${JSON.stringify(mainUrl)});
      const dir = ${JSON.stringify(dir)};
      const base = ${JSON.stringify(base)};
      const group = ${JSON.stringify(group)};
      const band = ${JSON.stringify(band)};
      const write = v => writeFileSync(join(dir, 'seller.json'), typeof v === 'string' ? v : JSON.stringify(v));
      const runCli = async () => {
        let stderr = '';
        const status = await main(['syn', '--data-dir', dir], {
          stdout: { write() {} },
          stderr: { write(chunk) { stderr += chunk; } },
          commands: { syn: { run: async () => { await readBoundSellerConfig(dir); }, effect: false } },
        });
        return { status, body: stderr ? JSON.parse(stderr) : null };
      };
      // No negotiation block at all.
      write(base);
      assert.equal((await runCli()).status, 0);
      // Valid negotiation block with fixed price and with valid band.
      write({ ...base, negotiation: group });
      assert.deepEqual((await readBoundSellerConfig(dir)).negotiation, group);
      const { priceDem, ...listingNoPrice } = base.listing;
      write({ ...base, listing: { ...listingNoPrice, band }, negotiation: group });
      assert.deepEqual((await readBoundSellerConfig(dir)).listing.band, band);
      assert.equal((await runCli()).status, 0);
      // Report the exact limit that blocks a negotiable listing, without its value.
      for (const key of ['maxOpenTalks', 'maxOpenPerBuyer']) {
        write({ ...base, listing: { ...listingNoPrice, band }, negotiation: { ...group, [key]: 'private-limit' } });
        assert.deepEqual(await runCli(), { status: 1, body: { code: 'seller_config_invalid', field: 'negotiation.' + key } });
      }
      for (const [settings, field] of [
        ['private-setting', 'negotiation.settings'],
        [{ answerMode: 'private-mode' }, 'negotiation.settings.answerMode'],
        [{ answerMode: 'rules', lowestPrice: 'private-low' }, 'negotiation.settings.lowestPrice'],
        [{ answerMode: 'rules', aimPrice: 'private-aim' }, 'negotiation.settings.aimPrice'],
      ]) {
        write({ ...base, negotiation: { ...group, settings } });
        assert.deepEqual(await runCli(), { status: 1, body: { code: 'seller_config_invalid', field } });
      }
      // Wrong relay.
      write({ ...base, negotiation: { ...group, relay: { ...group.relay, origin: 'wss://wrong.invalid' } } });
      assert.deepEqual(await runCli(), { status: 1, body: { code: 'seller_config_invalid', field: 'negotiation.relay' } });
      // Bad band (both priceDem and band present).
      write({ ...base, listing: { ...base.listing, band }, negotiation: group });
      assert.deepEqual(await runCli(), { status: 1, body: { code: 'seller_config_invalid', field: 'listing.band', hint: 'Give either priceDem or one complete band.' } });
      // Bad band (fractional maxTurns).
      write(JSON.stringify({ ...base, listing: { ...listingNoPrice, band: { ...band, maxTurns: 'RAW' } }, negotiation: group }).replace('"RAW"', '4.5'));
      assert.deepEqual(await runCli(), { status: 1, body: { code: 'seller_config_invalid', field: 'listing.band.maxTurns', hint: 'Give either priceDem or one complete band.' } });
      console.log('BOUND_ALL_OK');
    `);
    assert.equal(out.trim(), 'BOUND_ALL_OK');
    // Negative-zero chainId in pin is rejected.
    assert.throws(() => parseSellerConfigForInstallation(bytes(group), {
      installedRelays: [{ chainIdentity: pin.chainIdentity, chainId: -0, relay }],
      sellerRelay: parseRelay,
    }), refused('$'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
