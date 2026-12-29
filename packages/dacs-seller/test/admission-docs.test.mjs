import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync}from'node:child_process';
import {existsSync,mkdtempSync,readFileSync,realpathSync,rmSync}from'node:fs';
import {tmpdir}from'node:os';
import {join}from'node:path';
import {fileURLToPath,pathToFileURL}from'node:url';
import {staleSetupReason}from'../../../scripts/prepare-seller-consumer.mjs';
import {installedSellerFile}from'./helpers/installed-consumer.mjs';
import {heldNodeOptions}from'./helpers/kit-guard-fixture-register.mjs';
import {networkTrapLogs,networkTrapNodeOptions}from'./helpers/network-trap-log.mjs';
import {caddyTestLines,readmeInstallSteps,readmeOwnedParts}from'./helpers/readme-steps.mjs';
const readme=()=>readFileSync(new URL('../README.md',import.meta.url),'utf8');
const INSTALLED_RUN_TIMEOUT_MS=120000;
test("SOURCES.md names the CLI's port source and states its deltas",()=>{
 const text=readFileSync(new URL('../SOURCES.md',import.meta.url),'utf8');
 assert.match(text,/d6f0e16/);assert.match(text,/http-mcp\/src\/devnet-demo\/operator\.mjs/);
 assert.match(text,/121[–-]149/);assert.match(text,/155[–-]165/);assert.match(text,/adapted port/);
 assert.match(text,/closed.*seller\.json/);assert.match(text,/canonical.*director/i);
});
test('source-only quickstart uses modules available before package activation',async()=>{
 if(existsSync(new URL('../package.json',import.meta.url)))return;
 const text=readme();assert.doesNotMatch(text,/from ['"]@kynesyslabs\/dacs-seller['"]/);assert.doesNotMatch(text,/workspace package is marked `private`/);assert.match(text,/\.\/src\/index\.mjs/);assert.equal(typeof(await import('../src/index.mjs')).startSellerHost,'function');assert.equal(typeof(await import('../src/devnet-demo/buyer-access.mjs')).createOperatorBuyerAccess,'function');
});
test('documented seller checks use the seller:test script, whose guard loader some tests need, and describe complete CI coverage',()=>{
 const text=readFileSync(new URL('../ADMISSION.md',import.meta.url),'utf8');assert.match(text,/npm run host:build[\s\S]*npm run seller:prepare[\s\S]*\nnpm run seller:test\n/);assert.doesNotMatch(text,/^node .*--test /m);assert.match(text,/npm test[\s\S]{0,150}(TypeScript|Vitest)/);assert.match(text,/Use focused affected files during development; CI runs the complete seller set on Node 22 and 24\./);assert.doesNotMatch(text,/no complete seller-suite pass|Complete seller validation is\s+blocked/);assert.doesNotMatch(text,/The complete seller set has\s+passed CI/);
});
test('directory and minimum-runtime claims match the portable immediate-directory implementation',()=>{
 const engines=JSON.parse(readFileSync(new URL('../../../package.json',import.meta.url),'utf8')).engines.node;
 const text=readme();assert.doesNotMatch(text,/check every ancestor|22\.13 or later \(`node:sqlite`\)/);assert.match(text,/immediate (store )?directories/);assert.ok(text.includes(`Node.js \`${engines}\``),engines);
});

test('re-held, the installed listing publish command refuses with the operation guard code before inspecting an unavailable data directory',t=>{
 const consumer=process.env.DACS_SELLER_SMOKE_DIR;
 assert.ok(consumer,'set DACS_SELLER_SMOKE_DIR to a directory made by npm run seller:prepare -- <dir>');
 const app=realpathSync(consumer);assert.equal(staleSetupReason(app),null,'setup must provision these exact sources, lock and runtime');
 const work=realpathSync(mkdtempSync(join(tmpdir(),'TEST-publish-guard-')));t.after(()=>rmSync(work,{recursive:true,force:true}));
 // Its parent does not exist, so any command that inspects the directory first refuses seller_data_directory_unavailable.
 const dataDirectory=join(work,'absent-parent','seller');
 // The installed guard is served off by the test-only loader, as a re-held build ships it.
 const installedGuard=pathToFileURL(realpathSync(join(app,'node_modules','@kynesyslabs','dacs-seller','src','kit-operation-guard.mjs'))).href;
 const nodeOptions=`${networkTrapNodeOptions(work)} ${heldNodeOptions([installedGuard])}`;
 const run=words=>{const child=spawnSync(process.execPath,['--disable-warning=ExperimentalWarning',join(app,'node_modules','.bin','dacs-seller'),...words,'--data-dir',dataDirectory],
  {cwd:app,encoding:'utf8',timeout:INSTALLED_RUN_TIMEOUT_MS,env:{PATH:process.env.PATH,TMPDIR:work,NODE_OPTIONS:nodeOptions}});return{status:child.status,stdout:child.stdout,stderr:child.stderr,pid:child.pid};};
 const publish=run(['listing','publish']);
 assert.deepEqual({status:publish.status,stdout:publish.stdout,stderr:publish.stderr},{status:1,stdout:'',stderr:'{"code":"kit_operation_guard_off"}\n'});
 assert.deepEqual(networkTrapLogs(work).map(log=>({pid:log.pid,calls:log.calls})),[{pid:publish.pid,calls:[]}],'the refused publish made no node read');
 assert.equal(existsSync(join(work,'absent-parent')),false,'the refused publish wrote no stage record');
 const status=run(['status']);
 assert.equal(status.status,1,status.stderr);assert.equal(JSON.parse(status.stderr).code,'seller_data_directory_unavailable');
});

// The README's documentation of the shipped CLI and its install, checked against the packed package and the code. The runnable
// CLI probes and the README install run on a disposable runner live in test/templates/.
const INSTALL_HEADING = '## Install a testnet seller';
const rootScripts = () => JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')).scripts;
const INSTALL_PREFIX = '/opt/dacs-seller';

const oneLine = (text) => text.replace(/\s+/g, ' ');
const sentences = (text) => oneLine(text).split(/(?<=\.) (?=[A-Z`])/);
const proseOf = (steps, number) => oneLine(steps.find((step) => step.number === number).lines.filter((line) => line.kind === 'prose').map((line) => line.text).join(' '));
const shellLines = (steps) => steps.flatMap((step) => step.lines.filter((line) => line.kind === 'sh').map((line) => ({ ...line, step: step.number })));

// The prepared consumer from npm run seller:prepare, current for this checkout.
function preparedConsumer() {
  const consumer = process.env.DACS_SELLER_SMOKE_DIR;
  assert.ok(consumer, 'set DACS_SELLER_SMOKE_DIR to a directory made by npm run seller:prepare -- <dir>');
  const app = realpathSync(consumer);
  assert.equal(staleSetupReason(app), null, 'setup must provision these exact sources, lock and runtime');
  return app;
}
// Runs `source`, an ES module, with Node inside the prepared consumer and parses the JSON it prints.
function runInConsumer(app, source) {
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', source], { cwd: app, encoding: 'utf8', timeout: INSTALLED_RUN_TIMEOUT_MS, env: { PATH: process.env.PATH } });
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout);
}

// The functions the README introduction and custody text name, and the module each is exported from: a package specifier, or
// for the kit's internal modules, which its package does not export, the file in the installed seller.
const README_EXPORTS = {
  createNativePaymentEvidenceConsumer: 'src/dacs/native-payment-evidence-consumer.mjs',
  createSellerNodeWallet: 'src/devnet-demo/seller-node-wallet.mjs',
  openSellerKey: 'src/seller-key.mjs',
  loadDacsSecretV1: '@kynesyslabs/dacs-node/secrets',
  createSellerAgent: 'src/dacs/seller-agent.mjs',
  createWireContext: 'src/dacs/seller-wire-requests.mjs',
};
const readmeModules = (app) => Object.fromEntries(Object.entries(README_EXPORTS).map(([name, module]) =>
  [name, module.startsWith('src/') ? installedSellerFile(app, module) : module]));

// The number words the README introduction counts its commands with.
const NUMBER_WORDS = Object.freeze({ zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 });

test('the README introduction names exactly the commands the packed dacs-seller --help lists', () => {
  const app = preparedConsumer();
  const help = spawnSync(process.execPath, [join(app, 'node_modules', '.bin', 'dacs-seller'), '--help'], { cwd: app, encoding: 'utf8', timeout: INSTALLED_RUN_TIMEOUT_MS, env: { PATH: process.env.PATH } });
  assert.equal(help.status, 0, help.stderr);
  const commands = [...help.stdout.split('\nCommands:\n')[1].matchAll(/^ {2}([a-z]+(?:-[a-z]+)*(?: [a-z]+)?) {2,}/gm)].map((match) => match[1]);
  assert.ok(commands.length > 0, help.stdout);
  const claim = sentences(readmeOwnedParts(readme()).intro).find((sentence) => sentence.startsWith('The `dacs-seller` command line has'));
  assert.ok(claim, 'the introduction lists the commands');
  // Only the list after the sentence's first `:` names commands; the sentence itself names the `dacs-seller` program.
  const listed = claim.slice(claim.indexOf(':') + 1);
  assert.deepEqual([...listed.matchAll(/`([a-z]+(?:-[a-z]+)*(?: [a-z]+)?)`/g)].map((match) => match[1]).sort(), [...commands].sort());
  const count = /has ([a-z]+) commands/.exec(claim)?.[1];
  assert.equal(NUMBER_WORDS[count], commands.length, `the introduction's count word matches the ${commands.length} commands --help lists`);
});

test('the README opening sentence, install heading and packed description say testnet, and the README claims neither package-wide fixture-only status nor mainnet availability', () => {
  const app = preparedConsumer();
  const { intro, install, custody } = readmeOwnedParts(readme());
  const opening = sentences(intro.replace(/^# .*\n/, '').trim())[0];
  assert.match(opening, /\btestnet\b/, opening);
  assert.match(INSTALL_HEADING, /\btestnet\b/);
  const { description } = JSON.parse(readFileSync(join(app, 'node_modules', '@kynesyslabs', 'dacs-seller', 'package.json'), 'utf8'));
  assert.match(description, /\btestnet\b/);
  for (const text of [description, intro, install, custody]) {
    assert.doesNotMatch(text, /fixture[- ]only/i);
    assert.doesNotMatch(oneLine(text).replaceAll('not qualified for mainnet', ''), /mainnet/i);
  }
});

test('every function, installed path and root script the README introduction, install, custody and package checks name resolves in the packed consumer or the checkout', () => {
  const app = preparedConsumer();
  const text = readme(), { intro, install, custody } = readmeOwnedParts(text), owned = intro + install + custody;
  const named = new Set([...owned.matchAll(/`((?:create|open|load|start)[A-Z]\w*)`/g)].map((match) => match[1]));
  assert.deepEqual([...named].sort(), Object.keys(README_EXPORTS).sort(), 'each named function has a module to resolve it from');
  const types = runInConsumer(app, `const names = ${JSON.stringify(readmeModules(app))}; const types = {};
    for (const [name, specifier] of Object.entries(names)) types[name] = typeof (await import(specifier))[name];
    console.log(JSON.stringify(types));`);
  assert.deepEqual(types, Object.fromEntries(Object.keys(README_EXPORTS).map((name) => [name, 'function'])));
  const paths = [...new Set(shellLines(readmeInstallSteps(text).steps).flatMap((line) => line.text.split(' ')).filter((word) => word.startsWith(`${INSTALL_PREFIX}/`)))];
  assert.ok(paths.length > 0);
  for (const path of paths) assert.ok(existsSync(join(app, path.slice(INSTALL_PREFIX.length))), `${path} exists in the packed consumer`);
  const scripts = rootScripts();
  const runs =[...new Set([...owned.matchAll(/npm run ([\w:-]+)/g)].map((match) => match[1]))];
  assert.ok(runs.includes('seller:templates-test'), 'the package checks name the template test entry');
  for (const name of runs) assert.ok(Object.hasOwn(scripts, name), `root script ${name}`);
});

test('the README install fee amounts are the policy defaults and the per-write fee ceiling the seller enforces', async () => {
  const [{ SELLER_POLICY_DEFAULTS }, { WRITE_FEE_CEILING_OS }, { normalizeDemAmount }] = await Promise.all([
    import('../src/devnet-demo/operator-approval.mjs'), import('../src/dacs/effect-boundary.mjs'), import('../src/dacs/listing.mjs')]);
  const osPerDem = BigInt(normalizeDemAmount('1').amountOs);
  const dem = (os) => {
    assert.equal(BigInt(os) % osPerDem, 0n);
    return (BigInt(os) / osPerDem).toLocaleString('en-US');
  };
  assert.equal(BigInt(SELLER_POLICY_DEFAULTS.maxWriteTotalOs), WRITE_FEE_CEILING_OS, 'the policy default per write is the hard ceiling');
  const funding = proseOf(readmeInstallSteps(readme()).steps, 6);
  for (const amount of [`${dem(WRITE_FEE_CEILING_OS)} DEM`, `${SELLER_POLICY_DEFAULTS.maxWritesPerHour} writes`, `${dem(SELLER_POLICY_DEFAULTS.maxTotalOsPerHour)} DEM`]) {
    assert.ok(funding.includes(amount), `step 6 states ${amount}: ${funding}`);
  }
});

test('the README guard sentence names start, listing publish and the refusal code exactly while the packed operation guard is off', () => {
  const app = preparedConsumer();
  const { admitted } = runInConsumer(app, `const { kitOperationAdmitted } = await import(${JSON.stringify(installedSellerFile(app, 'src/kit-operation-guard.mjs'))});
    console.log(JSON.stringify({ admitted: kitOperationAdmitted() }));`);
  const guard = sentences(readmeOwnedParts(readme()).intro).filter((sentence) => sentence.includes('`kit_operation_guard_off`'));
  assert.equal(guard.length, admitted ? 0 : 1, guard.join('\n'));
  if (!admitted) for (const command of ['`start`', '`listing publish`']) assert.ok(guard[0].includes(command), `${command}: ${guard[0]}`);
});

test('SOURCES.md gives a port source, or says it was written for this package, for each packed template and the README install section', () => {
  const lines = readFileSync(new URL('../SOURCES.md', import.meta.url), 'utf8').split('\n');
  for (const name of ['`templates/Caddyfile`', '`templates/dacs-seller.service`', `"${INSTALL_HEADING.slice(3)}"`]) {
    const entries = lines.filter((line) => line.includes(name));
    assert.equal(entries.length, 1, name);
    assert.match(entries[0], /written for this package|`[0-9a-f]{7,40}` `[\w./-]+`/, entries[0]);
  }
});

// The unit's single value for `key`.
function unitValue(unit, key) {
  const values = [...unit.matchAll(new RegExp(`^${key}=(.*)$`, 'gm'))].map((match) => match[1]);
  assert.equal(values.length, 1, key);
  return values[0];
}

test('the README install creates the unit\'s user and 0700 state directory, copies both templates 0644, starts the unit\'s service, and prepares the checkout as root into the unit\'s install prefix', () => {
  const packageDirectory = fileURLToPath(new URL('../', import.meta.url));
  const manifest = JSON.parse(readFileSync(join(packageDirectory, 'package.json'), 'utf8')), unitFile = 'dacs-seller.service';
  const unit = readFileSync(join(packageDirectory, 'templates', unitFile), 'utf8');
  const [user, group, mode] = ['User', 'Group', 'StateDirectoryMode'].map((key) => unitValue(unit, key));
  const stateDirectory = `/var/lib/${unitValue(unit, 'StateDirectory')}`, service = unitFile.replace(/\.service$/, '');
  const execWords = unitValue(unit, 'ExecStart').split(' ');
  const prefix = execWords[1].slice(0, execWords[1].indexOf('/node_modules/')), installed = `${prefix}/node_modules/${manifest.name}`;
  assert.equal(user, group, 'useradd --user-group makes the group the unit names');
  assert.equal(mode, '0700');
  assert.equal(execWords.at(-1), stateDirectory);
  assert.ok(manifest.files.includes('templates/'));
  const steps = readmeInstallSteps(readme()).steps;
  assert.deepEqual(steps.map((step) => step.number), Array.from({ length: 12 }, (_, index) => index + 1));
  const lines = shellLines(steps);
  const expected = [
    [3, `sudo node scripts/prepare-seller-consumer.mjs ${prefix}`, 'privileged-ci'],
    [3, `sudo npm install --prefix ${prefix} ${manifest.name}@next`, 'release-alternative'],
    [4, `sudo useradd --system --user-group --home-dir ${stateDirectory} --shell /usr/sbin/nologin ${user}`, 'privileged-ci'],
    [4, `sudo install -d -m ${mode} -o ${user} -g ${group} ${stateDirectory}`, 'privileged-ci'],
    [5, `sudo -u ${user} ${prefix}/node_modules/.bin/dacs-seller init --data-dir ${stateDirectory}`, 'privileged-ci'],
    [8, `sudo -u ${user} ${prefix}/node_modules/.bin/dacs-seller listing publish --data-dir ${stateDirectory}`, 'privileged-ci'],
    [9, `sudo install -m 0644 ${installed}/templates/${unitFile} /etc/systemd/system/${unitFile}`, 'privileged-ci'],
    [9, `sudo install -m 0644 ${installed}/templates/Caddyfile /etc/caddy/Caddyfile`, 'privileged-ci'],
    [9, 'sudo systemctl daemon-reload', 'privileged-ci'],
    [10, `sudo systemctl enable ${service}`, 'privileged-ci'],
    [10, `sudo systemctl start ${service}`, 'privileged-ci'],
  ];
  for (const [step, text, classification] of expected) {
    assert.deepEqual(lines.filter((line) => line.text === text).map((line) => [line.step, line.classification]), [[step, classification]], text);
  }
  assert.equal(rootScripts()['seller:prepare'],'node scripts/prepare-seller-consumer.mjs', 'the README prepares with the script seller:prepare runs');
  for (const line of lines) assert.equal(line.text.startsWith('sudo '), ['privileged-ci', 'release-alternative'].includes(line.classification), line.text);
  const restart = proseOf(steps, 12);
  for (const part of [`${unitValue(unit, 'TimeoutStopSec')} seconds`, `systemctl reset-failed ${service}`]) assert.ok(restart.includes(part), `step 12 names ${part}`);
});

test('the README install settings merged into the seller.json init writes parse complete, with both receipt fee ceilings and the enrollment key', async () => {
  const { SELLER_CONFIG_FORMAT, SELLER_KEY_FILE, assertSellerConfigComplete, parseSellerConfig, sellerEnrollmentTrustPin, sellerReceiptFeeCeilings } = await import('../src/cli/config.mjs');
  const { LISTING_AUTHORITY } = await import('./helpers/listener-host.mjs');
  const [block] = readmeInstallSteps(readme()).steps.flatMap((step) => step.lines.filter((line) => line.kind === 'json').map((line) => ({ ...line, step: step.number })));
  assert.equal(block.step, 7);
  const enrollmentKey = Buffer.alloc(32, 7).toString('base64url'), ceilings = { payFeeCeilingOs: '1000', anchorFeeCeilingOs: '2000' };
  const numbers = { '<listener-port>': 8080, '<deadline-seconds>': 3600 };
  const strings = { '<testnet-rpc-url>': 'https://test-node.invalid/', '<your-domain>': LISTING_AUTHORITY, '<listing-id>': 'TEST-listing',
    '<listing-display-name>': 'TEST seller', '<listing-title>': 'TEST title', '<listing-description>': 'TEST description', '<listing-category>': 'test',
    '<price-dem>': '1', '<service-text>': 'TEST delivery', '<enrollment-attestation-key>': enrollmentKey,
    '<pay-fee-ceiling-os>': ceilings.payFeeCeilingOs, '<anchor-fee-ceiling-os>': ceilings.anchorFeeCeilingOs };
  let text = block.text;
  for (const [placeholder, value] of Object.entries(numbers)) text = text.replaceAll(`"${placeholder}"`, String(value));
  for (const [placeholder, value] of Object.entries(strings)) text = text.replaceAll(placeholder, value);
  assert.doesNotMatch(text, /<[a-z-]+>/, 'every placeholder in the block is enumerated');
  const settings = JSON.parse(text);
  for (const key of ['format', 'dataDirectory', 'keyPath']) assert.equal(Object.hasOwn(settings, key), false, `${key} stays as init wrote it`);
  assert.equal(settings.directoryOrigin, null);
  const dataDirectory = '/var/lib/dacs-seller';
  const config = parseSellerConfig(Buffer.from(JSON.stringify({ format: SELLER_CONFIG_FORMAT, dataDirectory, keyPath: join(dataDirectory, SELLER_KEY_FILE), ...settings })));
  assertSellerConfigComplete(config);
  assert.deepEqual({ ...sellerReceiptFeeCeilings(config) }, ceilings);
  assert.equal(sellerEnrollmentTrustPin(config).publicKey, enrollmentKey);
  assert.equal(config.sellerApproval.mode, 'policy');
});

test('the README install reader classifies every shell line, returns the documented line shape, and refuses an unclassified line or unknown placeholder with no result', () => {
  const text = readme(), { steps } = readmeInstallSteps(text);
  const kinds = new Map([['sh', ['run', 'job-setup', 'privileged-ci', 'release-alternative']], ['json', [null]], ['prose', [null]]]);
  for (const step of steps) {
    for (const line of step.lines) {
      assert.deepEqual(Object.keys(line), ['kind', 'text', 'classification', 'substitutionKind']);
      assert.ok(kinds.get(line.kind).includes(line.classification), `${line.kind} ${line.classification}`);
      assert.ok([1, 2, 3, 4, 5, null].includes(line.substitutionKind), line.text);
      if (line.kind === 'prose') assert.ok([6, 7, 9, 12].includes(step.number), `prose of step ${step.number}`);
    }
  }
  const lines = steps.flatMap((step) => step.lines);
  assert.ok(lines.some((line) => line.kind === 'prose') && lines.filter((line) => line.kind === 'json').length === 1);
  const fenceAt = text.indexOf('```sh\n', text.indexOf(`\n${INSTALL_HEADING}\n`)) + '```sh\n'.length;
  const refused = (copy, message) => assert.throws(() => readmeInstallSteps(copy), (error) => error.constructor === Error && error.message === message && Object.keys(error).length === 0);
  refused(`${text.slice(0, fenceAt)}echo TEST-unlisted\n${text.slice(fenceAt)}`, 'readme_step_unclassified');
  refused(`${text.slice(0, fenceAt)}curl https://<unlisted-host>/\n${text.slice(fenceAt)}`, 'readme_placeholder_unknown');
});

test('the Caddy test lines set the given free ports and the test certificate with automation off, and refuse a duplicate or out-of-range port and a path with a Caddy delimiter', async (t) => {
  const { freePort } = await import('./helpers/caddy-harness.mjs');
  const { tlsListener } = await import('./helpers/listener-host.mjs');
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-caddy-lines-')));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  tlsListener(work);
  const cert = join(work, 'listener-cert.pem'), key = join(work, 'listener-key.pem');
  const http = await freePort();
  let https = await freePort();
  while (https === http) https = await freePort();
  const { globalBlock, tlsLine } = caddyTestLines({ ports: { http, https }, cert, key });
  assert.equal(globalBlock, ['{', '\tadmin off', '\tauto_https disable_certs', '\tocsp_stapling off', `\thttp_port ${http}`, `\thttps_port ${https}`, '}'].join('\n'));
  assert.equal(tlsLine, `tls ${cert} ${key}`);
  assert.doesNotMatch(`${globalBlock}\n${tlsLine}`, /\b(?:80|443)\b/);
  for (const path of [cert, key]) {
    for (const pemLine of readFileSync(path, 'utf8').split('\n').filter((line) => line.length > 0)) assert.ok(!`${globalBlock}\n${tlsLine}`.includes(pemLine), 'no certificate or key bytes');
  }
  for (const ports of [{ http, https: http }, { http: 0, https }, { http, https: 65_536 }, { http: 8080.5, https }, { http }]) {
    assert.throws(() => caddyTestLines({ ports, cert, key }), { message: 'caddy_test_port_invalid' }, JSON.stringify(ports));
  }
  for (const [name, path] of [['cert', `${cert} {`], ['key', `${key}\n}`], ['cert', 'listener-cert.pem'], ['key', `${key}#`], ['cert', `"${cert}"`]]) {
    assert.throws(() => caddyTestLines({ ports: { http, https }, cert, key, [name]: path }), { message: 'caddy_test_path_invalid' }, path);
  }
});

test("ADMISSION.md describes both producer modes, the absent seller session freshness and the exact G3 label",async()=>{const {readFile}=await import('node:fs/promises');const docs=await readFile(new URL('../ADMISSION.md',import.meta.url),'utf8');assert.match(docs,/counterparty/);assert.match(docs,/tp1-g3-orchestrator/);assert.match(docs,/no seller session freshness/);assert.ok(docs.includes('The seller writes and signs both Vet records as orchestrator (known testnet gap G3); the buyer-written Vet arrives in N1.'));});
test('README describes the W rule, finalized receipts and the exact Listing bundle, and carries the exact G3 label',()=>{
 const docs=readme().replace(/\s+/g,' ');
 for(const part of ['TP-1 G3 orchestrator mode (W)','`vetMode`','`tp1-g3-orchestrator`','only a `finalized` receipt counts','must be exactly the Listing\'s, with no fresh presentation','`vet_mode_mismatch`'])assert.ok(docs.includes(part),part);
 assert.ok(readme().includes('"The seller writes and signs both Vet records as orchestrator (known testnet gap G3); the buyer-written Vet arrives in N1."'));
});
