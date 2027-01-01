#!/usr/bin/env node
import { writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { canonicalize } from '@kynesyslabs/dacs/canonical';
import { parseDemosAgentClaimReference } from '@kynesyslabs/dacs/identity';
import { withRigProfile, RigProfileError } from '@kynesyslabs/dacs/rig';
import { TESTNET_PROFILE_TP1, TP1_BASE_REVISION, TP1_PROFILE_ID, TP1_PROFILE_REVISION } from '@kynesyslabs/dacs/wire';

// Local operator approval for the buyer's one seller. The node still has to
// attest the buyer to the seller under the profile's enrollment key.
/** Write a canonical 0600 local seller enrollment file bound to a verified rig profile. Refuses to overwrite existing files. */
export function makeEnrollment({ file, claim, out }, stderr = process.stderr) {
  return withRigProfile(file, async rig => {
    if (typeof claim !== 'string' || parseDemosAgentClaimReference(claim)?.canonicalIdentity !== claim) throw new Error('invalid seller');
    if (typeof out !== 'string' || out.length === 0) throw new Error('invalid out');
    const profile = { id: TP1_PROFILE_ID, revision: TP1_PROFILE_REVISION, base: TP1_BASE_REVISION,
      chainIdentity: rig.record.chainIdentity, pinVersion: rig.record.pinVersion,
      ...(TP1_PROFILE_REVISION === 'TP-1' ? {} : { recordWrites: TESTNET_PROFILE_TP1.recordWrites }) };
    const entry = { claim, profile, modules: TESTNET_PROFILE_TP1.tuple, evidence: 'rig/' + rig.hash, revoked: false };
    await writeFile(out, canonicalize({ entries: [entry] }), { flag: 'wx', mode: 0o600 });
  }, stderr);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: { 'network-profile': { type: 'string' }, 'seller-claim': { type: 'string' }, out: { type: 'string' } } });
    await makeEnrollment({ file: values['network-profile'], claim: values['seller-claim'], out: values.out });
  } catch (error) {
    if (error instanceof RigProfileError) process.stderr.write(error.message + '\n');
    else if (error?.code === 'EEXIST') process.stderr.write('Rig enrollment refused (EEXIST).\n');
    else process.stderr.write('Rig enrollment refused. Expected --network-profile <absolute file> --seller-claim <Demos claim> --out <new file>\n');
    process.exitCode = 1;
  }
}
