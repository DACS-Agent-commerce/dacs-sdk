import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const packageUrl = new URL('../', import.meta.url);
const readme = readFileSync(new URL('README.md', packageUrl), 'utf8');
const rootPackage = JSON.parse(readFileSync(new URL('../../package.json', packageUrl), 'utf8'));
const profile = JSON.parse(readFileSync(new URL('PROFILE.json', packageUrl), 'utf8'));

test('the README distinguishes delivery authorities, payment evidence origins and operator callbacks', () => {
  // The host and createSellerAgent check agreementAnchor and artifactAnchor only
  // by shape (host.mjs:33-81, seller-agent.mjs:148,178), and the wallet journal's
  // broadcast is the operator's own callback (payment-evidence-wallet-journal.mjs).
  // A blanket claim that the kit cannot reach a real Demos node is therefore false.
  const oneLine = (text) => text.replace(/\s+/g, ' ');
  const text = oneLine(readme);
  assert.doesNotMatch(text, /cannot start against, or read from, a real Demos node/);
  assert.doesNotMatch(text, /so the host does not start against a real node/);
  assert.doesNotMatch(text, /keep them on the fixture too/);
  assert.match(text, /native DEM delivery capability and the DEM delivery context accept a fixture `TEST-` authority, or a TP-1 token admitted for the composition's own binding/);
  assert.match(text, /`createNativePaymentEvidenceConsumer` accepts the loopback fixture RPC origin,? or the exact origin of the Node wallet's source capability\b/);

  // The profile gates also list this code. Only the delivery item names both authorities.
  const delivery = readme.split(/\n(?=- |#)/)
    .filter((part) => part.startsWith('- ') && part.includes('`native_evidence_required`'))
    .map(oneLine)
    .find((item) => /accept a `TEST-` authority or a bound TP-1 token\b/.test(item));
  assert.ok(delivery, 'the payment evidence requirement names the fixture and bound token authorities');
  // Each list must end where it does now, so a value added inside this sentence fails. A separate sentence is not checked.
  assert.match(delivery, /accept a `TEST-` authority or a bound TP-1 token(?:,? and native|\. Native) payment evidence (?:accepts )?(?:a loopback fixture node|the loopback fixture RPC origin) or the Node wallet's (?:own )?source capability\./);
  assert.match(delivery, /`agreementAnchor` and `artifactAnchor` only by shape/);
  assert.match(delivery, /`broadcast` is the operator's own callback/);
});

test('the absence proof is a contract for an operator-supplied anchor, and the package anchor needs the Node wallet source', () => {
  // createDevnetDemoArtifactAnchor accepts only the source capability the
  // client registered (devnet-source.mjs re-exports the client's check).
  assert.doesNotMatch(readme, /The package's devnet artifact anchor returns it from `read`/);
  assert.match(readme, /An operator-supplied `artifactAnchor` must return it from `read`/);
  assert.match(readme, /createDevnetDemoArtifactAnchor[\s\S]{0,300}is constructed only with the source capability/);
  assert.match(readme, /src\/dacs\/devnet-source\.mjs/);
});

test('the runtime requirement matches the repository engines and the sqlite module the code imports', () => {
  // The durable stores import better-sqlite3 (seller-durable-state.mjs:10,
  // seller-transport-auth.mjs:8, payment-evidence-wallet-journal.mjs:85,
  // party-vet-store.mjs:21), not node:sqlite.
  assert.ok(readme.includes(rootPackage.engines.node), `the README states the engines range ${rootPackage.engines.node}`);
  assert.doesNotMatch(readme, /node:sqlite/);
  assert.match(readme, /better-sqlite3/);
});

test('the README does not claim the host checks the data directory ancestors', () => {
  // host.mjs:40-46 and seller-durable-state.mjs:214 check the data directory
  // only. party-vet-store.mjs:145 and payment-evidence-wallet-journal.mjs:184
  // walk the ancestors of their own paths; neither is composed by the host.
  assert.doesNotMatch(readme, /check every ancestor of the data directory/);
  assert.doesNotMatch(readme, /does not start where `\/` belongs to another user/);
  assert.match(readme, /party\s+Vet store requires each ancestor to be owned by root or by this user/);
  assert.match(readme, /wallet journal refuses a non-sticky ancestor that others can write/);
  assert.match(readme, /host\s+checks only the data directory itself/);
});

test('the inline payload bound matches the storage CREATE cap the host enforces', () => {
  // seller-agent.mjs:197 refuses a native Listing whose expectedSizeBytes
  // exceeds MAX_STORAGE_ARTIFACT_BYTES (wallet-transactions.mjs:15), and
  // prepareDelivery applies the same bound to the produced report.
  const source = readFileSync(new URL('src/dacs/wallet-transactions.mjs', packageUrl), 'utf8');
  const max = Number(source.match(/export const MAX_STORAGE_ARTIFACT_BYTES = ([\d_]+)/)[1].replaceAll('_', ''));
  assert.ok(readme.includes(`must not exceed ${max} bytes`), `the README states the ${max}-byte storage CREATE bound`);
  assert.doesNotMatch(readme, /must not exceed 131072 bytes/);
});

function parseOptionList(source, name, parents = []) {
  assert.ok(!parents.includes(name), `cyclic option list spread: ${name}`);
  // Match through the end of the declaration. A nested call can contain its own closing ]).
  const declaration = new RegExp(String.raw`(?:^|[;\n])\s*(?:export\s+)?const\s+${name}\s*=\s*Object\.freeze\(\[([^;]*)\]\)\s*(?:;|$)`);
  const match = source.match(declaration);
  assert.ok(match, `expected option list ${name} to be defined as Object.freeze([...])`);
  const body = match[1].trim();
  if (!body) return [];

  const entries = body.split(',');
  if (entries.at(-1) === '') entries.pop();
  return entries.flatMap((raw) => {
    const entry = raw.trim();
    const quoted = /^'([^'\\\r\n]+)'$/.exec(entry);
    if (quoted) return [quoted[1]];
    const spread = /^\.\.\.([A-Za-z_]\w*)$/.exec(entry);
    assert.ok(spread, `unrecognized ${name} option list entry: ${JSON.stringify(entry)}`);
    return parseOptionList(source, spread[1], [...parents, name]);
  });
}

test('option lists preserve quoted names and expand each spread in order', () => {
  const source = `
    const PAIR = Object.freeze(['first', 'second']);
    const GROUP = Object.freeze([...PAIR, 'third']);
    const OPTIONAL = Object.freeze([
      'before', ...GROUP,
      ...PAIR, 'after',
    ]);
  `;
  assert.deepEqual(parseOptionList(source, 'OPTIONAL'), ['before', 'first', 'second', 'third', 'first', 'second', 'after']);
});

test('empty option lists contribute no names', () => {
  const source = `
    const EMPTY = Object.freeze([ ]);
    const REQUIRED = Object.freeze([...EMPTY]);
  `;
  assert.deepEqual(parseOptionList(source, 'REQUIRED'), []);
});

test('an unquoted option between known entries is reported', () => {
  const source = `
    const PAIR = Object.freeze(['first', 'second']);
    const EXTRA_OPTION = 'undocumented';
    const OPTIONAL = Object.freeze([...PAIR, EXTRA_OPTION, 'after']);
  `;
  assert.throws(() => parseOptionList(source, 'OPTIONAL'), /unrecognized OPTIONAL option list entry: "EXTRA_OPTION"/);
});

test('unsupported option expressions cannot contribute partial names', () => {
  const entries = [
    '"other"', '`other`', 'extra()', "make('other')", "foo(['a'])",
    '...PAIR.extra', '...PAIR()', '...(PAIR)', "/* note */ 'other'", "''", String.raw`'op\tion'`,
  ];
  for (const entry of entries) {
    const source = `
      const PAIR = Object.freeze(['first', 'second']);
      const REQUIRED = Object.freeze(['before', ${entry}, 'after']);
    `;
    assert.throws(() => parseOptionList(source, 'REQUIRED'), {
      message: `unrecognized REQUIRED option list entry: ${JSON.stringify(entry)}`,
    });
  }
});

test('an unsupported member identifies the spread target', () => {
  const source = `
    const PAIR = Object.freeze([UNKNOWN, 'second']);
    const OPTIONAL = Object.freeze([...PAIR]);
  `;
  assert.throws(() => parseOptionList(source, 'OPTIONAL'), /unrecognized PAIR option list entry: "UNKNOWN"/);
});

test('option lists reject holes and missing separators', () => {
  for (const body of [',', ", 'a'", "'a', , 'b'", "'a',,", "'a' 'b'"]) {
    const source = `const REQUIRED = Object.freeze([${body}]);`;
    assert.throws(() => parseOptionList(source, 'REQUIRED'), /unrecognized REQUIRED option list entry/, body);
  }
});

test('option lists require the whole frozen array', () => {
  for (const value of ["Object.freeze(['a']).concat(['after'])", "Object.freeze(['a']).slice()", "Object.freeze(['a']"]) {
    const source = `const REQUIRED = ${value};`;
    assert.throws(() => parseOptionList(source, 'REQUIRED'), /expected option list REQUIRED|unrecognized REQUIRED option list entry/, value);
  }
});

test('spreads require a named frozen option list', () => {
  for (const declaration of ['', "const OTHER = ['a'];"]) {
    const source = `${declaration}
      const OPTIONAL = Object.freeze([...OTHER]);`;
    assert.throws(() => parseOptionList(source, 'OPTIONAL'), /option list OTHER/);
  }
});

test('option lists reject recursive spreads', () => {
  const source = `
    const PAIR = Object.freeze([...OPTIONAL]);
    const OPTIONAL = Object.freeze([...PAIR]);
  `;
  assert.throws(() => parseOptionList(source, 'OPTIONAL'), /cyclic option list spread: OPTIONAL/);
});

test('the host option example documents every option the host accepts', () => {
  // The REQUIRED and OPTIONAL lists in host-start-options.mjs are the authority for the capability names the factory returns.
  const hostSource = readFileSync(new URL('src/dacs/host-start-options.mjs', packageUrl), 'utf8');
  const list = (name) => parseOptionList(hostSource, name);
  assert.ok(list('OPTIONAL').includes('reconcilePaymentEvidence'), 'spread entries are resolved');
  // The fenced block that holds the startSellerHost call, which also takes the two top-level options.
  const call = readme.indexOf('await startSellerHost({'), start = readme.lastIndexOf('```js', call);
  const block = readme.slice(start, readme.indexOf('```', call));
  for (const name of ['dataDirectory', 'buildCapabilities', ...list('REQUIRED'), ...list('OPTIONAL')]) {
    assert.match(block, new RegExp(`\\b${name}\\b`), `the README option example documents ${name}`);
  }
});

test('the sessionAdmission option states the exact PROFILE.json revision and tuple', () => {
  // session-admission.mjs compares each participant's standardRevision and
  // documentVersions with SELLER_PROFILE, which PROFILE.json pins.
  const block = readme.slice(readme.indexOf('sessionAdmission,'));
  assert.match(block, /PROFILE\.json/);
  assert.ok(block.includes(profile.standardRevision), 'the README states the pinned standardRevision');
  for (const [document, version] of Object.entries(profile.documentVersions)) {
    assert.match(block, new RegExp(`${document.replace('-', '-')} ${version.replace('.', '\\.')}`), `the README states ${document} ${version}`);
  }
});

test('PROFILE.json keeps the profile unsupported with its production blockers listed, and no longer names deployment qualification as pending', () => {
  assert.match(profile.qualification, /^unsupported /);
  assert.doesNotMatch(profile.qualification, /deployment qualification/);
  assert.ok(Array.isArray(profile.qualificationBlockers) && profile.qualificationBlockers.length > 0);
});
