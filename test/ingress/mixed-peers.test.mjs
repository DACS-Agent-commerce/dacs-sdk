import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const zero = { sign: 0, send: 0, persist: 0, fetch: 0 };
const calls = { ...zero };
globalThis.fetch = () => {
  calls.fetch++;
  throw new Error("unexpected network call");
};
const wire = await import("@kynesyslabs/dacs/wire");
const ingress = await import("@kynesyslabs/dacs/ingress/v1");
const { canonicalize } = await import("@kynesyslabs/dacs/canonical");
const { createDemosPublicChainReader } = await import("@kynesyslabs/dacs-client/substrate/demos");
const core = new URL("../../", import.meta.resolve("@kynesyslabs/dacs/wire"));
const sellerRoot = new URL("../", import.meta.resolve("@kynesyslabs/dacs-seller"));
const clientRoot = new URL("../", import.meta.resolve("@kynesyslabs/dacs-client"));
const { evaluateDoctorProfile } = await import(new URL("dist/cli/doctor.js", core));
if (new URL("../../", import.meta.url).href === core.href) await import("./consumers/source-client.mjs");
const { verifyPackagedProfile } = await import(new URL("src/cli/config.mjs", sellerRoot));
const { profileGate: gate } = ingress;
const record = wire.TP1_APPROVED_IDENTITY_RECORD;
const fixture = wire.TP1_REFUSED_FIXTURE_CHAIN_IDENTITIES[0];
const endpoint = "https://rpc.peer.invalid/";
const jobId = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const buyer = "did:demos:agent:" + "1".repeat(64);
const seller = "did:demos:agent:" + "2".repeat(64);
const modules = { CORE: "0.3", "DACS-1": "0.7", "DACS-2": "0.6", "DACS-3": "0.5", "DACS-4": "0.8", "DACS-5": "0.5" };
const pin = { base: "d45c0a292006b2fd2e40d2dbe0cd7ed518ad0f20", revision: ingress.PHASE1_PROFILE_REVISION, modules };
const versions = { id: wire.TP1_PROFILE_ID, ...pin, recordWrites: "before-agreement/v1" };
const profile = { ...versions, chainIdentity: record.chainIdentity, pinVersion: record.pinVersion };
const policy = {
  versions, jobIds: "JID-1", maxClockError: null, maxFutureSkewMs: null, signing: null,
  maxEncodedWriteBytes: null, finalResultFrom: null,
  sellerRequirement: {
    requirementVersion: "1", required: [{ scheme: "did", verificationRequired: false }],
    preferredPresentation: "any", primaryClaimSelector: "did",
  },
};
const checked = result => {
  assert.ok(result.ok, result.error?.code);
  return result.value;
};
const p1 = checked(ingress.onePolicy([policy]));
const p2 = checked(ingress.onePolicy([{ ...policy, maxClockError: 1 }]));
const capture = payload => checked(ingress.capture(Buffer.from(canonicalize({ payload }))));

function refused(result, code, cause, next = "stop") {
  assert.equal(result.ok, false, code);
  const error = result.error;
  assert.deepEqual([error.code, error.cause, error.effect, error.next], [code, cause, "none", next]);
  assert.deepEqual(calls, zero);
}

async function side(role) {
  const local = { endpoint, transportAuthority: "test", connectionId: role };
  const party = role === "buyer" ? seller : buyer;
  const ask = { jobId, party, role: role === "buyer" ? "seller" : "buyer" };
  const list = [{ party, pin, addedAt: 1 }];
  const expected = checked(ingress.expectParticipant(list, pin, ask));
  const admission = checked(ingress.admitParticipant(expected, ask, 2));
  const state = { modules, silent: false };
  const readAuthority = scope => {
    if (state.silent) return null;
    return {
      ...scope, provenance: "test", chainIdentity: record.chainIdentity,
      participants: scope.participants.map(claim => ({
        claim, profile: binding.profile, modules: claim === party ? state.modules : modules,
      })),
    };
  };
  const bind = supplied => wire.bindTp1Profile({ record: supplied, local, readAuthority });
  const binding = await bind(record);
  const authority = () => wire.assertTp1Authority(binding, local, [buyer, seller], jobId);
  const signer = { sign() { calls.sign++; } };
  const transport = { send() { calls.send++; } };
  const store = { persist() { calls.persist++; } };
  const verify = (peer, changes = {}) => {
    const result = gate.verify({
      role, jobId, buyer, seller, jobSaved: false, saved: null, payment: { started: null, proof: null },
      local: { profile, policyDigest: p1.digest }, admission, peer, ...changes,
    });
    if (result.ok && result.value.scope === "admit" && gate.enable(result.value).ok) {
      signer.sign();
      transport.send();
      store.persist();
    }
    return result;
  };
  function mismatch(other, ...problem) {
    const peer = capture({ profile: other });
    refused(gate.checkPeer(peer, profile), ...problem);
    refused(verify(peer), ...problem);
  }
  return { ask, state, bind, binding, authority, verify, mismatch };
}

for (const role of ["buyer", "seller"]) {
  test(role + " checks each document version and the package versions independently", async () => {
    const { state, authority, mismatch } = await side(role);
    const version = root => JSON.parse(readFileSync(new URL("package.json", root))).version;
    assert.equal(version(core), version(sellerRoot));
    assert.equal(version(core), version(clientRoot));
    assert.deepEqual(wire.TESTNET_PROFILE_TP1.tuple, modules);
    assert.deepEqual(ingress.PHASE1_MODULE_VERSIONS, modules);
    for (const [name, value] of Object.entries(modules)) {
      for (const delta of [-1, 1]) {
        state.modules = { ...modules, [name]: "0." + (Number(value.split(".")[1]) + delta) };
        await assert.rejects(authority(), { code: "tp1_participant_profile_mismatch" });
        mismatch({ ...profile, modules: state.modules }, ...(delta < 0
          ? ["PROFILE-PEER-OLDER", "conflict"] : ["PROFILE-PEER-NEWER", "unsupported"]));
      }
    }
  });

  test(role + " checks the revision, base, network, chain and parties", async () => {
    const { binding, state, bind, authority, mismatch, verify } = await side(role);
    for (const revision of ["TP-2", undefined, "tp-1", "TP-1 ", "TP-1"]) {
      const changed = { ...profile, revision };
      const received = { ...binding.profile, revision };
      if (revision === undefined) {
        delete changed.revision;
        delete received.revision;
      }
      if (revision !== binding.profile.revision) {
        await assert.rejects(wire.assertPeerProfile(received, binding),
          { code: revision === undefined ? "tp1_profile_revision_missing" : "tp1_profile_revision_unknown" });
        await assert.rejects(wire.assertPurchaseProfile(received, binding), { code: "tp1_purchase_profile_mismatch" });
      }
      if (revision === undefined) mismatch(changed, "PROFILE-PEER-MISSING", "missing");
      else mismatch(changed, revision === "TP-1" ? "PROFILE-PEER-REVISION-OLD" : "PROFILE-PEER-UNKNOWN", "unsupported");
    }
    const base = "0".repeat(40);
    await assert.rejects(wire.assertPeerProfile({ ...binding.profile, base }, binding), { code: "tp1_profile_mismatch" });
    mismatch({ ...profile, base }, "PROFILE-PEER-UNKNOWN", "unsupported");
    for (const chainIdentity of ["a".repeat(64), fixture]) {
      await assert.rejects(bind({ ...record, chainIdentity }),
        { code: chainIdentity === fixture ? "tp1_identity_fixture" : "tp1_identity_unapproved" });
      await assert.rejects(wire.assertPeerProfile({ ...binding.profile, chainIdentity }, binding), { code: "tp1_profile_mismatch" });
      mismatch({ ...profile, chainIdentity }, "PROFILE-CHAIN-MISMATCH", "conflict");
    }
    assert.throws(() => createDemosPublicChainReader({ network: "mainnet", rpcUrl: endpoint, pinnedIdentity: profile.chainIdentity }),
      { code: "invalid_configuration" });
    const peer = capture({ profile });
    refused(verify(peer, { local: { profile: { ...profile, chainIdentity: fixture }, policyDigest: p1.digest } }),
      "PROFILE-LOCAL-CONTRADICTORY", "conflict", "operator");
    refused(verify(peer, { seller: buyer }), "PROFILE-PARTIES-INVALID", "invalid");
    await assert.rejects(wire.assertPeerProfile(undefined, binding), { code: "tp1_profile_missing" });
    state.silent = true;
    await assert.rejects(authority(), { code: "tp1_connection_unverified" });
    refused(verify(undefined), "PROFILE-PEER-MISSING", "missing");
  });

  test(role + " checks local policy and the other party against its own list", async () => {
    const { ask, mismatch, verify } = await side(role);
    const peer = capture({ profile });
    const saved = capture({ jobId, buyer, seller, profile });
    assert.notEqual(p1.digest, p2.digest);
    refused(verify(peer, {
      jobSaved: true, local: { profile, policyDigest: p2.digest },
      saved: { bytes: saved.original(), hash: saved.originalHash, policyDigest: p1.digest },
    }), "PROFILE-JOB-POLICY-CHANGED", "conflict", "new-unpaid-job");
    refused(ingress.onePolicy([policy, policy]), "POLICY-SECOND", "conflict");
    refused(ingress.onePolicy([{ ...policy, versions: { ...versions, revision: "TP-1" } }]), "POLICY-OTHER-VERSIONS", "conflict");
    refused(ingress.approvedPolicy(p1), "POLICY-NOT-APPROVED", "unsupported");
    mismatch({ ...profile, trustSource: seller }, "PROFILE-PEER-UNKNOWN", "unsupported");
    refused(ingress.expectParticipant([], pin, ask), "ADMISSION-NOT-LISTED", "denied");
    refused(verify(peer, { admission: null }), "ADMISSION-MISSING", "missing", "new-unpaid-job");
  });

  test(role + " admits matching versions for offline use", async () => {
    const { authority, binding, verify } = await side(role);
    await authority();
    await wire.assertPeerProfile(binding.profile, binding);
    await wire.assertPurchaseProfile(binding.profile, binding);
    const peer = capture({ profile });
    assert.deepEqual(checked(gate.checkPeer(peer, profile)), profile);
    const session = checked(verify(peer));
    assert.equal(session.scope, "offline-only");
    refused(gate.enable(session), "PROFILE-CANDIDATE-NOT-ENABLED", "denied");
  });
}

test("the command line checks local digests and the seller's packaged tuple", async t => {
  const result = evaluateDoctorProfile({ localPolicyDigests: [p1.digest, p2.digest] });
  assert.equal(result.passed, false);
  assert.equal(result.summary.refusal.code, "profile_policy_mismatch");
  assert.equal(await verifyPackagedProfile(), null);
  const dir = mkdtempSync(join(tmpdir(), "peer-profile-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "PROFILE.json");
  writeFileSync(path, JSON.stringify({ standardRevision: pin.base, documentVersions: { ...modules, CORE: "0.2" } }));
  assert.equal((await verifyPackagedProfile(path)).code, "profile_versions_mismatch");
  assert.deepEqual(calls, zero);
});
