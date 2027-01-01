// The seller commands of an ordinary seller answer and save as before the two-sided checks. cli-ordinary-as-before-two-sided.test.mjs runs
// the same cases in the build that speaks the two-sided profile, which keeps the stricter answers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { LISTING_WITHOUT_NONCE: twoSided } = await import('../src/dacs/listing.mjs');
const { main } = await import('../src/cli/main.mjs');
const { runInit } = await import('../src/cli/init.mjs');
const { SELLER_CONFIG_FILE, SELLER_KEY_FILE, parseSellerConfig } = await import('../src/cli/config.mjs');
const { identityDouble } = await import('./helpers/init-identity-fixture.mjs');
const { completeConfig } = await import('./helpers/listing-publish-world.mjs');

const sink = () => { const out = { text: '' }; out.write = chunk => { out.text += chunk; return true; }; return out; };
function directory(t) {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-ordinary-cli-')));
  chmodSync(parent, 0o700);
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const dataDirectory = join(parent, 'seller');
  mkdirSync(dataDirectory, { mode: 0o700 });
  return dataDirectory;
}
async function command(dataDirectory, words, commands) {
  const stdout = sink(), stderr = sink();
  const code = await main([...words, '--data-dir', dataDirectory], { stdout, stderr, ...(commands ? { commands } : {}) });
  return { code, stdout: stdout.text, stderr: stderr.text };
}

test('a refused seller.json names its own field, or in the two-sided build only a known one', async t => {
  const dataDirectory = directory(t);
  await runInit({ dataDirectory, identity: identityDouble(), stdout: sink() });
  writeFileSync(join(dataDirectory, SELLER_CONFIG_FILE), '{"extra":1}', { mode: 0o600 });
  assert.deepEqual(JSON.parse((await command(dataDirectory, ['status'])).stderr), { code: 'seller_config_invalid', field: twoSided ? '$' : 'extra' });
  assert.throws(() => parseSellerConfig(Buffer.from('{"extra":1e999}')), { field: twoSided ? '$' : 'extra' });
});

test('only the two-sided build takes ownCredentials, and an ordinary one names it like any unknown field, at its place in the file', t => {
  const dataDirectory = directory(t);
  const body = JSON.stringify(completeConfig(dataDirectory)).slice(1, -1);
  const parse = text => parseSellerConfig(Buffer.from(text));
  const refused = (text, field) => assert.throws(() => parse(text), error => {
    assert.deepEqual([error.name, error.code, error.field, error.message], ['SellerConfigError', 'seller_config_invalid', field, `seller_config_invalid{${field}}`], text);
    return true;
  });
  assert.doesNotThrow(() => parse(`{${body}}`));
  if (twoSided) {
    for (const value of ['[]', '["domain:a.example.com"]']) assert.deepEqual(parse(`{${body},"ownCredentials":${value}}`).ownCredentials, JSON.parse(value));
    return;
  }
  for (const value of ['[]', '["domain:a.example.com"]', 'null', 'true', '1', '"x"', '{}', '1e999']) {
    for (const text of [`{"ownCredentials":${value},${body}}`, `{${body},"ownCredentials":${value}}`]) refused(text, 'ownCredentials');
  }
  refused(`{${body},"ownCredentials":[1e999]}`, 'ownCredentials.0');
  refused(`{"ownCredentials":[],"other":1,${body}}`, 'ownCredentials');
  refused(`{"other":1,"ownCredentials":[],${body}}`, 'other');
  refused(`{"ownCredentials":[],${body.replace('config/v1', 'config/v2')}}`, 'ownCredentials');
});

test('init stores the key before it refuses an existing seller.json, and in the two-sided build stores nothing', async t => {
  const dataDirectory = directory(t);
  writeFileSync(join(dataDirectory, SELLER_CONFIG_FILE), '{"extra":1}', { mode: 0o600 });
  await assert.rejects(runInit({ dataDirectory, identity: identityDouble(), stdout: sink() }), { code: 'seller_config_invalid' });
  assert.deepEqual(readdirSync(dataDirectory).sort(), twoSided ? [SELLER_CONFIG_FILE] : [SELLER_KEY_FILE, SELLER_CONFIG_FILE].sort());
});

test('status has lines for profile holds and domain links only when there are any, and always in the two-sided build', async t => {
  const dataDirectory = directory(t);
  await runInit({ dataDirectory, identity: identityDouble(), stdout: sink() });
  const names = async () => (await command(dataDirectory, ['status'])).stdout.match(/^(profile-holds|domain-links): /gm) ?? [];
  assert.deepEqual(await names(), twoSided ? ['profile-holds: ', 'domain-links: '] : []);
  writeFileSync(join(dataDirectory, 'domain-links.json'), JSON.stringify([{ host: 'shop.example.com', recordedAt: 0 }]));
  assert.deepEqual(await names(), twoSided ? ['profile-holds: ', 'domain-links: '] : ['domain-links: ']);
});

test('a command goes on beside a store that cannot be checked unless two-sided orders are in it', async t => {
  const dataDirectory = directory(t), file = join(dataDirectory, 'transport', 'transport.sqlite');
  mkdirSync(join(dataDirectory, 'transport'), { mode: 0o700 });
  let ran = 0;
  const run = () => command(dataDirectory, ['work'], { work: { run: async () => { ran++; return 0; } } });
  for (const [bytes, goesOn] of [['', !twoSided], ['{"revision":"TP-1"}', !twoSided], ['{"modules":{}}', false]]) {
    writeFileSync(file, bytes, { mode: 0o600 });
    ran = 0;
    const { code, stderr } = await run();
    assert.deepEqual([code, ran], goesOn ? [0, 1] : [1, 0], bytes);
    if (!goesOn) assert.match(stderr, /An open purchase has to be finished with the previous version first/);
  }
});
