// Test-only source of truth for the testnet binding (JS version of the wire's
// test/wire/authorityFixture.ts). Production installs an independently
// authenticated reader (P22); this fixture is never in the package `files`
// and never a production substitute.
import { PHASE1_PROFILE_REVISION } from '@kynesyslabs/dacs/ingress/v1';
import { DACS_SELLER_DISCOVERY_FORMAT, TESTNET_PROFILE_TP1, TP1_APPROVED_IDENTITY_RECORD, TP1_BASE_REVISION, TP1_PROFILE_ID, TP1_PROFILE_REVISION } from '@kynesyslabs/dacs/wire';

export const TEST_CONNECTION = Object.freeze({ endpoint: 'https://rpc.example.invalid/', transportAuthority: 'vector-authority', connectionId: 'vector-conn-1' });
const AUTHORITY_PROVENANCE = 'test-only-independent-authority/v1';

// The released profile is signed separately from the participant's module tuple.
export const PUBLIC_PROFILE = Object.freeze({ id: TP1_PROFILE_ID, revision: TP1_PROFILE_REVISION, base: TP1_BASE_REVISION,
  chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, pinVersion: TP1_APPROVED_IDENTITY_RECORD.pinVersion,
  ...(TP1_PROFILE_REVISION === 'TP-1' ? {} : { modules: TESTNET_PROFILE_TP1.tuple, recordWrites: TESTNET_PROFILE_TP1.recordWrites }) });
// An order's own profile carries its module tuple, its record rule and the private revision. No real order has the tuple with TP-1.
export const FIXTURE_PROFILE = Object.freeze({ modules: TESTNET_PROFILE_TP1.tuple, recordWrites: 'before-agreement/v1', ...PUBLIC_PROFILE, revision: PHASE1_PROFILE_REVISION });

/** The five fields an ordinary order was saved with, whatever this process's build is. */
export const ORDINARY_PROFILE = Object.freeze({ id: TP1_PROFILE_ID, revision: 'TP-1', base: TP1_BASE_REVISION,
  chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, pinVersion: TP1_APPROVED_IDENTITY_RECORD.pinVersion });

/** A reader that confirms `chainIdentity` (the approved record's by default) for exactly the connection and participants it is asked about.
 * With `ordinary` it names both parties of every job, but not discovery, under the ordinary profile. */
export function authorityReader({ chainIdentity = TP1_APPROVED_IDENTITY_RECORD.chainIdentity, ordinary = false } = {}) {
  const profile = { id: TP1_PROFILE_ID, revision: TP1_PROFILE_REVISION, base: TP1_BASE_REVISION, chainIdentity, pinVersion: TP1_APPROVED_IDENTITY_RECORD.pinVersion,
    ...(TP1_PROFILE_REVISION === 'TP-1' ? {} : { recordWrites: TESTNET_PROFILE_TP1.recordWrites }) };
  return (scope) => ({
    local: { ...scope.local }, chainIdentity, provenance: AUTHORITY_PROVENANCE, sessionId: scope.sessionId,
    participants: scope.participants.map((claim) => ({ claim, profile: ordinary && scope.sessionId !== DACS_SELLER_DISCOVERY_FORMAT ? ORDINARY_PROFILE : profile, modules: TESTNET_PROFILE_TP1.tuple })),
  });
}
