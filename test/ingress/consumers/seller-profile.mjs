import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { packageCase } from "../cases/package-readers.mjs";
import { answer, encode, refused, notAsked } from "./answers.mjs";

function config(dataDirectory, { profile, policyDigest }) {
  return {
    format: "dacs-seller-config/v1", dataDirectory, keyPath: join(dataDirectory, "seller-key.json"),
    rpcUrl: "https://rpc.example/", publicOrigin: "https://seller.example", directoryOrigin: null,
    listener: { mode: "proxy", host: "127.0.0.1", port: 8080 },
    listing: {
      listingId: "example", displayName: "Example", title: "Text", description: "Text",
      category: "test.text", tags: ["text"], priceDem: "1.00", deadlineSecAfterCommit: 3600,
    },
    service: { kind: "fixed-text", text: "example" }, sellerApproval: { mode: "policy" },
    profile: profile && {
      id: profile.id, revision: profile.revision, standardRevision: profile.base, documentVersions: profile.modules,
      chainIdentity: profile.chainIdentity, policyDigest, enabled: false,
    },
  };
}

export async function sellerProfile(doctor, { id, rule, input }) {
  if (rule !== "profile.local" && rule !== "profile.peer") return notAsked();
  const dataDirectory = mkdtempSync(join(tmpdir(), "seller-profile-"));
  try {
    writeFileSync(join(dataDirectory, "seller.json"), encode(config(dataDirectory, input.local)), { mode: 0o600 });
    const { context } = await doctor.runDoctor({ dataDirectory, stdout: { write() {} } }, {
      peerProfile: input.peer && encode(input.peer),
    });
    const check = context.checks[1];
    assert.equal(check.name, "profile");
    const code = packageCase("sdk-seller", id)?.code;
    if (code) assert.equal(check.code, code, id);
    if (check.status === "FAIL") return refused(check.evidence.cause);
    assert.equal(check.code, "profile_candidate");
    assert.equal(check.evidence.enabled, false);
    return answer({ scope: "offline-only" });
  } finally {
    rmSync(dataDirectory, { recursive: true, force: true });
  }
}
