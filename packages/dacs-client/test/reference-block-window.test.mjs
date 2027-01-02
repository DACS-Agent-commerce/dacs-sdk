// Which signed block heights a node surely accepts, by its version and fork state.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { closingVersion, knownNode, savedWindowBuild, windowVersion } from '@kynesyslabs/dacs/substrate';
import { closedEnd, unansweredClose, validClosing } from '../src/wallet/native-dispatch-history.mjs';
import { failureUsesNumber, neverAppliesAgain, lastRunBlock, namesReferenceBlockRule, referenceBlockWindow } from '../src/wallet/reference-block-window.mjs';

const recorded = JSON.parse(readFileSync(new URL('../../dacs-seller/test/fixtures/testnet-network-info.json', import.meta.url), 'utf8')).response;
const answer = (version, forks = {}) => ({ forks: { osDenomination: { activated: true, currentHeight: 100 }, ...forks }, nodeVersion: { version } });
const room10 = activated => ({ referenceBlockRoom10: { activationHeight: 0, activated, currentHeight: 100 } });
const HEAD = 100;
const accepted = window => [101, 100, 99, 95, 94, 0].filter(height => window.surelyAccepted(height, HEAD));

test('the window answers yes only when it is certain', () => {
  const rows = [
    ['the recorded public answer', recorded, 'height-unchecked', '0.9.8', [100]],
    ['room 10 active', answer('1.0.0-rc.33', room10(true)), 'room-10', '1.0.0-rc.33', [100, 99, 95]],
    ['room 10 not active yet', answer('1.0.0-rc.33', room10(false)), 'room-1', '1.0.0-rc.33', [100]],
    ['the public version with the fork', answer('0.9.8', room10(true)), 'unknown', '0.9.8', []],
    ['the own version without the fork', answer('1.0.0-rc.33'), 'unknown', '1.0.0-rc.33', []],
    ...['0.9.80', 'v0.9.8', '1.0.0-rc.34', '0.9.8 ', ''].map(version => [`version ${version}`, answer(version, version.startsWith('1') ? room10(true) : {}), 'unknown', version, []]),
    ['no answer', undefined, 'unknown', null, []], ['null', null, 'unknown', null, []], ['a text', '0.9.8', 'unknown', null, []],
    ['no version', { forks: {} }, 'unknown', null, []], ['a version that is no text', { forks: {}, nodeVersion: { version: 98 } }, 'unknown', null, []],
    ['no forks', { nodeVersion: { version: '0.9.8' } }, 'unknown', '0.9.8', []], ['forks in a list', { forks: [], nodeVersion: { version: '0.9.8' } }, 'unknown', '0.9.8', []],
    ['a fork state that is no boolean', answer('1.0.0-rc.33', room10('true')), 'unknown', '1.0.0-rc.33', []],
    ['a fork without a state', answer('1.0.0-rc.33', { referenceBlockRoom10: null }), 'unknown', '1.0.0-rc.33', []],
  ];
  for (const [name, info, rule, version, heights] of rows) {
    const window = referenceBlockWindow(info);
    assert.deepEqual([window.rule, window.version, accepted(window)], [rule, version, heights], name);
    assert.deepEqual([Object.isFrozen(window), Object.keys(window)], [true, ['rule', 'version', 'surelyAccepted']], name);
    for (const [height, head] of [[undefined, HEAD], [HEAD, undefined], ['100', HEAD], [99.5, HEAD], [-1, 0], [NaN, NaN]]) assert.equal(window.surelyAccepted(height, head), false, name);
  }
  // The height that the node reports beside its forks decides nothing.
  const moved = structuredClone(recorded);
  for (const fork of Object.values(moved.forks)) fork.currentHeight = 5000;
  assert.deepEqual(accepted(referenceBlockWindow(moved)), [100]);
});

test('closure requires a single known reference block fork', () => {
  for (const active of [true, false]) {
    const info = answer('1.0.0-rc.33', room10(active));
    assert.equal(namesReferenceBlockRule(info), true);
    info.forks.referenceBlockRoom20 = { activated: false };
    assert.equal(namesReferenceBlockRule(info), false);
  }
});

test('lastRunBlock counts from the later of the signed and confirmed reference blocks', () => {
  assert.equal(lastRunBlock(100, 105), 116);
  assert.equal(lastRunBlock(100, 95), 111);
  assert.equal(lastRunBlock(100, null), 111);
  assert.equal(lastRunBlock(null, 105), null);
});

const version = '1.0.0-rc.35', commit = '6efbaae1d337adc89009955b59585dc25bee568a';

test('a payment closed on the clean rc.35 build is read back as ended only with its two fork facts', () => {
  const closedOn = (build, forks) => JSON.parse(JSON.stringify({ stage: 'failed', signedTransaction: { content: { type: 'native' } },
    failure: { blockNumber: 111, nonceFence: 4 }, closing: { build, head: 111, block: { number: 111, hash: 'a'.repeat(64) }, ...(forks && { forks }) } }));
  const build = closingVersion({ nodeVersion: { version, commit, dirty: false }, forks: room10(true) });
  const FORKS = { l2psSettlement: 0, referenceBlockRoom10: true };
  for (const [saved, forks, valid, ended, unanswered] of [[build, FORKS, true, true, true], [build, null, true, false, true], ['1.0.0-rc.33', FORKS, true, true, false],
    ['1.0.0-rc.33', null, true, false, false], ...[version, version + '@' + commit.slice(0, 8), '1.0.0-rc.33@' + commit].map(name => [name, FORKS, false, false, false])]) {
    const row = closedOn(saved, forks);
    assert.deepEqual([validClosing(row.closing), closedEnd(row)], [valid, ended ? { neverExecuted: true } : null], saved);
    // The exception for an unanswered confirmation holds for the reviewed rc.35 only.
    assert.equal(unansweredClose(row.closing, 111), unanswered, saved);
  }
});

for (const [label, fields, known] of [
  ['reviewed', { commit, dirty: false }, true],
  ['tag', { commit: 'e2523ed9a5298ee029936853de2e8e9d44994301', dirty: false }, false],
  ['missing commit', { dirty: false }, false],
  ['abbreviated', { commit: commit.slice(0, 8), dirty: false }, false],
  ['dirty', { commit, dirty: true }, false],
  ['unspecified cleanliness', { commit }, false],
]) test('rc.35 window and finality on ' + label, () => {
  const active = { activated: true, activationHeight: 4 };
  const nodeVersion = { version, ...fields };
  const info = { nodeVersion, forks: { ...room10(true), nonceIntegrity: active, nonceEnforcement: active } };
  assert.equal(!!knownNode(nodeVersion), known);
  assert.equal(windowVersion(nodeVersion), known);
  assert.equal(namesReferenceBlockRule(info), known);
  assert.deepEqual(accepted(referenceBlockWindow(info)), known ? [100, 99, 95] : []);
  assert.equal(referenceBlockWindow(info).rule, known ? 'room-10' : 'unknown');
  assert.equal(failureUsesNumber(info, 4), false);
  assert.equal(failureUsesNumber(info, 5), known);
  assert.equal(neverAppliesAgain(info, 4), known);
  assert.equal(neverAppliesAgain(info, 3), false);
  assert.equal(savedWindowBuild(version), false);
  if (known) {
    const id = closingVersion(info);
    assert.equal(id, version + '@' + commit);
    assert.equal(savedWindowBuild(id), true);
    assert.equal(savedWindowBuild(id + '0'), false);
    assert.equal(knownNode({ version: id }), undefined);
  } else assert.throws(() => closingVersion(info));
  info.forks.referenceBlockRoom10.activated = false;
  assert.equal(referenceBlockWindow(info).rule, known ? 'room-1' : 'unknown');
});
