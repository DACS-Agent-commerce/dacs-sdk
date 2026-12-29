// Which signed block heights a node surely accepts, by its version and fork state.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { lastRunBlock, namesReferenceBlockRule, referenceBlockWindow } from '../src/wallet/reference-block-window.mjs';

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
