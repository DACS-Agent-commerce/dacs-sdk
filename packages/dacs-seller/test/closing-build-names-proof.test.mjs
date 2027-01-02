// Proof 1: buildOf (packages/dacs-seller/src/devnet-demo/never-signed-line.mjs) makes its own build name text.
// Compare buildOf (and its buildName prefix) letter for letter against closingVersion for every entry of KNOWN_NODES
// in src/substrate/knownNodes.ts.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { closingVersion } from '@kynesyslabs/dacs/substrate';
import { privateModule } from './helpers/private-module.mjs';

const { buildOf, buildName, forkStates } = await privateModule(
  new URL('../src/devnet-demo/never-signed-line.mjs', import.meta.url),
  ['buildOf', 'buildName', 'forkStates'],
);

// Read every build listed in KNOWN_NODES of src/substrate/knownNodes.ts so nothing can be missed.
function readKnownNodes() {
  const source = readFileSync(new URL('../../../src/substrate/knownNodes.ts', import.meta.url), 'utf8');
  const mapMatch = source.match(/const KNOWN_NODES = new Map<string, NodeRules>\(\[([\s\S]*?)\]\);/);
  assert.ok(mapMatch, 'KNOWN_NODES map must be present in src/substrate/knownNodes.ts');
  const entryRe = /\["([^"]+)",\s*Object\.freeze\(\{([\s\S]*?)\}\)\]/g;
  const entries = [];
  for (const [, version, body] of mapMatch[1].matchAll(entryRe)) {
    const commit = body.match(/commit:\s*"([0-9a-f]+)"/)?.[1];
    const hasWindow = /\bwindowRules\b/.test(body);
    entries.push({ version, commit, hasWindow });
  }
  assert.ok(entries.length >= 3, `expected at least 3 known nodes, found ${entries.length}`);
  return entries;
}

test('buildOf names every known build of knownNodes.ts letter for letter as closingVersion does', () => {
  const entries = readKnownNodes();
  const active = { activated: true, activationHeight: 4 };
  const inactive = { activated: false, activationHeight: null };
  const nonceEnforcement = { activated: true, activationHeight: 4 };
  const mismatches = [];

  for (const { version, commit, hasWindow } of entries) {
    const nodeVersion = commit ? { version, commit, dirty: false } : { version };
    for (const room of [active, inactive]) {
      const info = { nodeVersion, forks: { referenceBlockRoom10: room, nonceEnforcement } };
      const expectedForks = forkStates(info);
      const actual = buildOf(info);
      const actualName = buildName(info.nodeVersion);
      assert.equal(actual, `${actualName} ${expectedForks}`);

      if (hasWindow) {
        const expected = closingVersion(info);
        assert.equal(actualName, expected, `${version} (activated=${room.activated}) buildName mismatch`);
        assert.equal(actual, `${expected} ${expectedForks}`, `${version} (activated=${room.activated}) buildOf mismatch`);
      } else {
        // Record any non-window entry (e.g. 0.9.8) where closingVersion throws instead of returning a name.
        assert.throws(() => closingVersion(info), /execution window/);
        mismatches.push({ version, actualName, actual, closingVersion: 'throws' });
      }
    }
  }

  assert.deepEqual(
    [...new Set(mismatches.map(({ version }) => version))],
    entries.filter(entry => !entry.hasWindow).map(({ version }) => version),
  );
  // Sanity check that rc.33 and rc.35 are both in the window-checked set.
  assert.ok(entries.some(e => e.version === '1.0.0-rc.33' && e.hasWindow));
  assert.ok(entries.some(e => e.version === '1.0.0-rc.35' && e.hasWindow && e.commit));
  assert.ok(entries.some(e => e.version === '0.9.8' && !e.hasWindow));
});
