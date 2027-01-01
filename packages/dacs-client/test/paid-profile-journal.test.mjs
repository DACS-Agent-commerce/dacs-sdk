import '../../../test/wire/privateProfile.mjs';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { privateModule } from '../../dacs-seller/test/helpers/private-module.mjs';
import { useNextProfile } from './helpers/next-profile.mjs';

const { network } = JSON.parse(readFileSync(new URL('../../../conformance/tp1-register.json', import.meta.url)));
const { chainIdentity, pinVersion } = network.record;
const { PHASE1_POLICY } = await import('../../../dist/ingress/v1/profile/policy.js?original');
const earlier = { ...PHASE1_POLICY.active, chainIdentity, pinVersion };
useNextProfile(earlier);

const { canonicalize, sha256Hex } = await import('@kynesyslabs/dacs');
const { bindTp1Profile, TP1_APPROVED_IDENTITY_RECORD } = await import('@kynesyslabs/dacs/wire');
const { TEST_CONNECTION, authorityReader } = await import('../../dacs-seller/test/helpers/wire-authority-fixture.mjs');
const { openDurableWalletJournal } = await import('../src/wallet/durable-journal.mjs');
const { registerWalletBinding } = await import('../src/wallet/journal-identity.mjs');
const { approvedUnderProfile } = await privateModule(new URL('../src/dacs/protocol-purchases.mjs', import.meta.url), ['approvedUnderProfile']);
const digest = (value) => sha256Hex(canonicalize(value));

test('a paid purchase on a new connection still needs the original journal, buyer and network', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'TEST-approval-'));
  const journal = openDurableWalletJournal({ path: join(dir, 'journal.sqlite'), mode: 'create' });
  t.after(() => { journal.close(); rmSync(dir, { recursive: true, force: true }); });
  const buyer = 'did:demos:agent:' + 'ab'.repeat(32);
  const local = { ...TEST_CONNECTION, connectionId: 'TEST-reconnected' };
  const binding = await bindTp1Profile({ record: TP1_APPROVED_IDENTITY_RECORD, local, readAuthority: authorityReader() });
  assert.equal(binding.profile.revision, 'TEST-next');
  const terms = { protocol: { wireProfile: earlier } }, termsHash = digest(terms), feeLimits = { maximum: '5' };
  const { endpoint, transportAuthority } = local;
  const recovery = { buyer, journalId: journal.journalId, profile: earlier, endpoint, transportAuthority, recordDigest: binding.recordDigest };
  const saved = { buyer, bindingDigest: digest({ ...binding, profile: earlier, local: TEST_CONNECTION }),
    valuesDigest: digest({ terms, termsHash, feeLimits }), recoveryDigest: digest(recovery) };
  const accepts = (approval = saved) => approvedUnderProfile({ terms, termsHash }, approval, binding, journal, feeLimits, earlier);
  assert.equal(accepts(), false);
  registerWalletBinding(binding, journal, buyer);
  for (const change of [{ journalId: 'other' }, { endpoint: 'https://other.invalid/' }, { recordDigest: digest('other') }, { profile: binding.profile }]) {
    assert.equal(accepts({ ...saved, recoveryDigest: digest({ ...recovery, ...change }) }), false);
  }
  assert.equal(accepts({ ...saved, buyer: 'did:demos:agent:' + 'cd'.repeat(32) }), false);
  assert.equal(accepts(), true);
});
