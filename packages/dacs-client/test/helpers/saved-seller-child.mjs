import { api, scriptedNode } from './tp1-node-fixture.mjs';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { assertTp1Authority, bindTp1Profile } from '@kynesyslabs/dacs/wire';
import { queuedOwner } from './queued-owner.mjs';
import { record } from './chain-identity-fixture.mjs';

const { createAuthorityReader } = await import('../../src/wallet/authority-reader.mjs');
const [, , path, jobId, buyer, seller, decision, saved] = process.argv;
if (saved) writeFileSync(path, saved, { flush: true });
const owner = queuedOwner({ fetchImpl: scriptedNode().fetch });
const authority = api.createNodeAuthorityCapability({ owner, claim: () => buyer });
const readAuthority = createAuthorityReader({ authority, identityRecord: record, claim: authority.claim,
  purchases: { findByJobId: () => JSON.parse(readFileSync(path, 'utf8')) },
  listings: { isRegistered: () => false },
  participantImplementations: { entriesFor() { throw new Error('unexpected list read'); } } });
const local = owner.currentLocal();
const binding = await bindTp1Profile({ record, local, readAuthority });
const check = assertTp1Authority(binding, local, [buyer, seller], jobId);
if (decision === 'refuse') await assert.rejects(check, { code: 'tp1_participant_profile_mismatch' });
else await check;
if (saved) process.kill(process.pid, 'SIGKILL');
await owner.close();
