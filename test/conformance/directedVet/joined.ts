import { generateKeyPairSync, type KeyObject } from "node:crypto";

import { aggregateCompositeVerification } from "../../../src/agent/compositeVerification.js";
import { readDirectedPair, resultKind, type DirectedResult } from "../../../src/agent/directedVet/contract.js";
import { decidePair, type OneSide, type RecordCopy } from "../../../src/agent/directedVet/decide.js";
import {
  createOwnRecord, signedRecord, vetKey, type OwnRecordPorts, type OwnRecordRow, type VetRows,
} from "../../../src/agent/directedVet/ownRecord.js";
import { otherSide, type CopyList } from "../../../src/agent/directedVet/recordCopies.js";
import { advancePartyVetPlan, createPartyVetPlan, partyVetCompositeAddress } from "../../../src/agent/partyVetPlan.js";
import { signComponentArtifact } from "../../../src/artifacts/signatures.js";
import type { AnchorReceipt, CompositeVerificationRecord } from "../../../src/artifacts/types.js";
import { contentHash, sha256Hex } from "../../../src/canonical/index.js";
import { ed25519Sign, ed25519Verify, rawPublicKey, signedBytes } from "../../../src/crypto/index.js";
import { identityBundleHash } from "../../../src/identity/bundle.js";
import { sameCanonicalClaimIdentity as same } from "../../../src/identity/claimReference.js";
import {
  CHECK_OUTCOMES, DIRECTIONS, challengeDigest, evaluationDigest, expectedEvaluations, judgeAnswer, presentedRefusal,
  type Direction, type Evaluation, type Presented,
} from "../../../src/identity/presentationContract.js";
import { sessionRegistry } from "../../agent/inCodeSession.js";
import {
  BUNDLES, BUYER, JOB_DEADLINE, LEI_ASKED, NONCES, NOTHING_ASKED, OTHER_JOB, SELLER, SESSION, STRANGER, UNTIL,
} from "../../identity/presentationCases.js";
import type { Event, Outcome, Party, Records, Run, Vet } from "./oracle.js";

const separator = "dacs-composite:v1:";
const time = { now: 700_000, uncertainty: 0 };
const registry = await sessionRegistry(SESSION.job);
const keys = new Map<string, KeyObject>();
function party() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const claim = "did:demos:agent:" + Buffer.from(rawPublicKey(publicKey)).toString("hex");
  keys.set(claim, publicKey);
  return { claim, privateKey };
}
const parties = { buyer: party(), seller: party(), stranger: party() };
const signatures: OwnRecordPorts<KeyObject>["signatures"] = {
  resolvePublicKey: ({ signer }) => keys.get(signer) ?? null,
  verify: ({ signedBytes, signature, publicKey }) =>
    ed25519Verify(signedBytes, Buffer.from(signature.value, "base64url"), publicKey),
};
const role = (claim: string): Party => {
  if (claim === parties.buyer.claim || claim === BUYER) return "buyer";
  if (claim === parties.seller.claim || claim === SELLER) return "seller";
  if (claim === parties.stranger.claim || claim === STRANGER) return "stranger";
  throw new Error("unknown matrix signer");
};

function presentation(direction: Direction, evaluation: Evaluation, withClaim: boolean): Presented {
  const nonce = NONCES[direction];
  const refs = [evaluation.subject];
  if (withClaim) refs.push("lei:5493001KJTIIGC8Y1R12");
  return {
    for: evaluation, challenge: challengeDigest({ for: evaluation, nonce, until: UNTIL }),
    bundle: {
      ...BUNDLES[direction], presentedBy: evaluation.subject, claims: refs.map(ref => ({ ref })),
      presentation: { kind: "per-claim", signatures: refs.map(ref => ({ ref, signature: "A".repeat(86) })) },
    },
  };
}

function answer(event: Extract<Event, { answer: string }>, presented: Presented) {
  const code = event.answer;
  const nonce = presented.bundle.sessionNonce!;
  const challenge = { for: presented.for, nonce, until: UNTIL };
  const outcome = judgeAnswer({ challenge, state: "issued" }, {
    job: presented.for.session.job, nonce: code === "no-issued-nonce" ? "another" : nonce,
    sender: code === "wrong-sender" ? parties.stranger.claim : presented.for.subject,
  }, code === "late" ? { ...time, now: UNTIL } : time, !!event.replaced);
  if (outcome.refusal !== null) return outcome;
  if (code === "wrong-presenter") {
    const wrong = { ...presented, bundle: { ...presented.bundle, presentedBy: parties.stranger.claim } };
    if (presentedRefusal(wrong, presented.for) !== "wrong-presenter") throw new Error("presenter accepted");
    return CHECK_OUTCOMES.failed;
  }
  if (code === "unsupported-kind") return CHECK_OUTCOMES.unsupported;
  if (code === "control-failed") return CHECK_OUTCOMES.failed;
  if (code === "check-lost") return CHECK_OUTCOMES.lost;
  return CHECK_OUTCOMES.proved;
}

/** One store across restarts. Stop only after the indicated update or write has taken effect. */
function writer(run: Run, direction: Direction, evaluation: Evaluation) {
  const saved = new Map<string, unknown>();
  const { evaluator, session: { job } } = evaluation;
  const key = vetKey(evaluator, job);
  const count = { checks: 0, signed: 0, writes: 0, starts: 0 };
  const stopped = new Error("process stopped");
  const answers = new Map<string, Uint8Array>();
  let mark: string | null = null;
  let stop: Extract<Event, { check: string }>["stopsAfter"];
  let open = true;
  function after(step: typeof stop) {
    if (stop === step) {
      stop = undefined;
      throw stopped;
    }
  }
  const rows: VetRows = {
    read<T>(id: string) { return structuredClone(saved.get(id) ?? null) as T | null; },
    entries: () => [...saved],
    update<T>(id: string, change: (previous: T | null) => T | undefined) {
      const previous = structuredClone(saved.get(id) ?? null) as T | null;
      const next = change(previous);
      if (next === undefined) return previous;
      const before = saved.get(id) as OwnRecordRow | undefined;
      saved.set(id, structuredClone(next));
      if (id === key) {
        const current = saved.get(key) as OwnRecordRow;
        if (!before) after("save");
        else if (!before.signature && current.signature) after("sign");
      }
      return next;
    },
  };
  const start = () => createOwnRecord<KeyObject>(direction, {
    rows, signatures, now: () => 600_000,
    mark: { read: () => mark, keep: (_job, id) => { if (mark) throw new Error("second mark"); mark = id; } },
    jobOpen: () => { if (!open) throw new Error("job closed"); },
    allowed: () => {},
    sign: async ({ bytes, operationId, lastCheck }) => {
      const earlier = answers.get(operationId);
      if (earlier) return earlier;
      lastCheck();
      count.signed++;
      const signature = ed25519Sign(bytes, parties[run.view].privateKey);
      answers.set(operationId, signature);
      return signature;
    },
    write: async ({ lastCheck }) => {
      lastCheck();
      count.writes++;
      after("write");
      return null; // Only a subsequent receipt event establishes inclusion.
    },
    recover: async () => null,
  });
  let own = start();
  return {
    count, rows,
    close() { open = false; },
    read: () => own.saved(evaluator, job),
    start,
    async resume(active: boolean) {
      own = start();
      if (active) await own.finish(evaluator, job);
    },
    async check(body: OwnRecordRow["body"], at: typeof stop, presented: Presented,
      requirements: Parameters<typeof own.decide>[0]["requirements"]) {
      stop = at;
      try {
        if (body.overallDecision === "fail" && !run.events.some(e => "claim" in e)) {
          const decision = await own.decide({ session: evaluation.session, requirements, presented, registry }, () => {
            count.checks++;
          });
          if (!decision.ok || contentHash({ ...decision.row.body }) !== contentHash({ ...body })) {
            throw new Error("saved check differs from completed check");
          }
        } else {
          if (requirements[direction].required.length === 0) {
            // The matrix's empty check is an ordinary check. An in-code DID check
            // has a different decision and must never be substituted here.
            const plan = createPartyVetPlan({
              jobId: job, evaluatedParty: evaluation.subject, identityBundle: presented.bundle,
              verifier: { algorithm: "ed25519", signer: evaluator }, requirement: requirements[direction],
              attempts: [], presentedClaimControlled: true,
            });
            const result = advancePartyVetPlan(plan, []);
            if (result.status !== "complete" || result.overallDecision !== body.overallDecision ||
                plan.bundleHash !== body.bundleHash || plan.requirementHash !== body.requirementHash) {
              throw new Error("ordinary check differs from completed check");
            }
          }
          // The table supplies an already completed Vet result, including decisions for
          // which its illustrative CVRs have no recipe or VerifyResult attachments.
          await rows.update<OwnRecordRow>(key, previous => {
            if (previous) throw new Error("second decision");
            count.checks++;
            mark = "vet-signature-" + sha256Hex(signedBytes(separator, contentHash({ ...body })));
            return { evaluator, body, evaluation: evaluationDigest(evaluation), operationId: mark,
              signature: null, writing: false, receipt: null };
          });
        }
        const first = own.finish(evaluator, job);
        if (run.events.some(e => "happens" in e && e.happens === "second process")) {
          await Promise.all([first, start().finish(evaluator, job)]);
        } else await first;
      } catch (error) {
        if (error !== stopped) throw error;
      }
    },
  };
}

function materialize(records: Records, shown: Record<Direction, Presented>) {
  const subjects = new Map([[BUYER, parties.buyer.claim], [SELLER, parties.seller.claim]]);
  const hashes = new Map([
    [identityBundleHash(BUNDLES.buyerAboutSeller), identityBundleHash(shown.buyerAboutSeller.bundle)],
    [identityBundleHash(BUNDLES.sellerAboutBuyer), identityBundleHash(shown.sellerAboutBuyer.bundle)],
  ]);
  return (name: string) => {
    const { signature, ...body } = records[name]!;
    const subject = body.evaluatedParty;
    const claim = subject.split("?")[0]!;
    return {
      signer: parties[role(signature.signer)],
      body: { ...body, evaluatedParty: subject.replace(claim, subjects.get(claim)!), bundleHash: hashes.get(body.bundleHash)! },
    };
  };
}

function receiptFor(event: Extract<Event, { receipt: string }>, body: OwnRecordRow["body"]): AnchorReceipt {
  return {
    receiptVersion: "1", substrate: "demos", finalityProfile: "test",
    logicalAddress: partyVetCompositeAddress(body.jobId, body.evaluatedParty),
    nativeAddress: "stor-" + "a".repeat(40), contentHash: contentHash({ ...body }),
    transactionRef: { kind: "test", value: event.receipt }, writer: parties[event.writer].claim,
    state: event.counts ? "finalized" : "submitted", observationDisposition: "established",
    observedAt: 650_000, blockRef: { id: "block" }, evidence: { kind: "test", value: "proof" },
  };
}

function stopped(reason: string): Outcome {
  return {
    stopped: reason, kinds: ["absent", "absent"], why: [null, null], by: [null, null], records: [0, 0],
    checked: [null, null], gate: "closed", job: "waits", starts: 0, checks: 0, signed: 0, writes: 0,
  };
}

/** The matrix supplies completed check verdicts and chain observations. Never read a run's expected answer. */
export const joined: Vet = async (run, records) => {
  const session = {
    ...SESSION, parties: {
      buyer: run.session === "one party" ? parties.seller.claim : parties.buyer.claim,
      seller: parties.seller.claim,
      orchestrator: run.session === "separate orchestrator" ? parties.stranger.claim : parties.seller.claim,
    },
  };
  const requirements = {
    buyerAboutSeller: run.buyerAsks === "nothing" ? NOTHING_ASKED
      : run.buyerAsks === "lei" ? LEI_ASKED : { ...LEI_ASKED, primaryClaimSelector: "lei" },
    sellerAboutBuyer: LEI_ASKED,
  };
  const expected = expectedEvaluations(session, requirements);
  if (!expected.ok) return stopped(expected.refusal);
  const { evaluations } = expected;
  const own = run.view === "buyer" ? "buyerAboutSeller" : "sellerAboutBuyer";
  const shown = {
    buyerAboutSeller: presentation("buyerAboutSeller", evaluations.buyerAboutSeller, false),
    sellerAboutBuyer: presentation("sellerAboutBuyer", evaluations.sellerAboutBuyer, run.events.some(e => "claim" in e)),
  };
  const recordOf = materialize(records, shown);
  const store = writer(run, own, evaluations[own]);
  const arrivals: Record<Direction, { name: string; record: CompositeVerificationRecord | null }[]> = {
    buyerAboutSeller: [], sellerAboutBuyer: [],
  };
  const receipts = new Map<string, AnchorReceipt>();
  const unavailable = new Set<Direction>();
  const facts = new Set<Extract<Event, { happens: string }>["happens"]>();
  let refused: Extract<DirectedResult, { state: "refused" }>["why"] | null = null;
  let accepted = false;
  let local: string | null = null;
  for (const event of run.events) {
    if ("savedPairOf" in event) {
      const field = event.savedPairOf === "another chain" ? { chain: "3".repeat(64) }
        : event.savedPairOf === "another profile" ? { profile: "4".repeat(64) } : { job: OTHER_JOB.job };
      const previous = expectedEvaluations({ ...session, ...field }, requirements);
      if (!previous.ok) throw new Error(previous.refusal);
      const pair = readDirectedPair({
        buyerAboutSeller: { state: "absent", for: previous.evaluations.buyerAboutSeller },
        sellerAboutBuyer: { state: "absent", for: previous.evaluations.sellerAboutBuyer },
      }, evaluations, requirements);
      if (!pair.ok) return stopped(pair.refusal);
    } else if ("answer" in event) {
      const result = answer(event, shown[own]);
      if (result.state === "accepted") accepted = true;
      if (result.job === "ends-if-unpaid" && result.refusal !== "already-used" && result.refusal !== "no-issued-nonce") {
        refused = result.refusal;
      }
    } else if ("check" in event || "claim" in event) {
      if (!accepted || facts.has("job taken by another buyer")) continue;
      if ("claim" in event) {
        const verdict = aggregateCompositeVerification([], requirements[own]);
        local = run.view + (verdict === "pass" ? "Pass" : "Fail");
      } else local = event.check;
      await store.check(recordOf(local).body, "check" in event ? event.stopsAfter : undefined, shown[own], requirements);
    } else if ("arrives" in event) {
      const { signer, body } = recordOf(event.arrives);
      let record = await signComponentArtifact(body, separator, {
        algorithm: "ed25519", signer: signer.claim, sign: bytes => ed25519Sign(bytes, signer.privateKey),
      });
      if (event.signature === "damaged") {
        const text = record.signature.value;
        record = { ...record, signature: { ...record.signature,
          value: (text[0] === "A" ? "B" : "A") + text.slice(1) } };
      }
      arrivals[event.for].push({ name: event.arrives, record: event.signature === "missing" ? null : record });
    } else if ("receipt" in event) {
      receipts.set(event.receipt, receiptFor(event, recordOf(event.receipt).body));
    } else if ("unreadable" in event) unavailable.add(event.unreadable);
    else {
      facts.add(event.happens);
      if (event.happens === "job closed") store.close();
      if (event.happens === "restart") await store.resume(run.view === "seller");
      if (event.happens === "the buyer acts") await store.resume(true);
    }
  }

  const row = await store.read();
  const record = row && signedRecord(row);
  if (record && local) arrivals[own].push({ name: local, record });
  const retained = { buyerAboutSeller: 0, sellerAboutBuyer: 0 };
  const raw: Partial<Record<Direction, OneSide>> = {};
  async function side(direction: Direction): Promise<OneSide> {
    const evaluation = evaluations[direction];
    if (unavailable.has(direction)) return { for: evaluation, state: "unavailable" };
    if (direction === own && refused) return { for: evaluation, state: "refused", why: refused };
    if (direction === own && row?.signature === null && row.body.overallDecision === "fail") {
      return { for: evaluation, state: "failed-unsigned" };
    }
    // Count only the contents retained by the SDK, even for an invalid but genuinely signed CVR.
    const offered = arrivals[direction];
    const byHash = new Map<string, AnchorReceipt>();
    for (const { name } of offered) {
      const receipt = receipts.get(name);
      if (receipt) byHash.set(receipt.contentHash, receipt);
    }
    const observed = await otherSide<KeyObject>(store.rows,
      offered.map(({ record }) => ({ from: "evaluator", record: { ...record } })), {
        evaluation, requirement: requirements[direction], presented: shown[direction],
        sessionRecipeRegistrySnapshotHash: registry.snapshotHash,
      }, {
        ...signatures, nowMs: () => time.now, resolve: async () => null, resolveRecipe: async () => null,
        isRecipeSignerAuthorized: () => false, isVerifyResultSignerAuthorized: () => false,
        verifyAuthorityAttestation: () => "unresolved",
        isSessionRecipeRegistrySnapshotAuthenticated: hash => hash === registry.snapshotHash,
        verifyIdentityPresentation: ({ bundleHash }) => bundleHash === identityBundleHash(shown[direction].bundle),
        isPresentedClaimControlled: ({ claim }) => claim.ref === evaluation.subject,
      }, async value => {
        const receipt = byHash.get(contentHash({ ...value }));
        return receipt ? { from: "chain", receipt } : null;
      });
    const list = await store.rows.read<CopyList>(vetKey(evaluation.evaluator, session.job) + "/copies");
    retained[direction] = list?.proven.length ?? 0;
    if (observed.state !== "fetched") return observed;
    const copies: RecordCopy[] = [];
    for (const copy of observed.copies) {
      if (!copy.signed || copy.verification.status !== "invalid" ||
          copy.verification.code !== "aggregation-mismatch") {
        copies.push(copy);
        continue;
      }
      // These named examples model a completed check. Their empty result lists
      // cannot reproduce LEI verification. Require the exact signed fixture and
      // its original bindings before supplying the fixture's check verdict.
      const digest = contentHash({ ...copy.signed });
      // The hash leaves out the signature: a stranger can have signed the same text.
      const candidate = offered.find(({ record }) => record && contentHash({ ...record }) === digest &&
        same(record.signature.signer, evaluation.evaluator))?.record;
      if (!candidate || candidate.requirementHash !== evaluation.requirement ||
          candidate.bundleHash !== identityBundleHash(shown[direction].bundle) ||
          candidate.evaluatedParty !== evaluation.subject || !same(candidate.signature.signer, evaluation.evaluator)) {
        copies.push(copy);
        continue;
      }
      raw[direction] = observed;
      copies.push({ verification: { status: "valid", record: candidate, freshness: [], dealSpecific: [],
        freshnessRecipes: [], dealSpecificRecipes: [] }, signed: null, receipt: copy.receipt });
    }
    return { state: "fetched", copies, presented: shown[direction] };
  }
  const sides = { buyerAboutSeller: await side("buyerAboutSeller"), sellerAboutBuyer: await side("sellerAboutBuyer") };
  const question = { session, requirements, time, deadline: JOB_DEADLINE, sides };
  if (Object.keys(raw).length) {
    // At the actual reader boundary a signature alone cannot establish a missing check.
    const strict = decidePair({ ...question, sides: { ...sides, ...raw } });
    if (strict.mutual || strict.job === "goes-on") throw new Error("incomplete evidence opened the gate");
    for (const direction of DIRECTIONS) {
      if (!raw[direction]) continue;
      const state = retained[direction] > 1 ? "undecided" : "unavailable";
      if (strict.pair?.[direction].state !== state) throw new Error(run.title + ": incomplete " + direction);
    }
  }
  const decision = decidePair(question);
  if (decision.pair === null) throw new Error(run.title + ": " + decision.refusal);
  const { pair, mutual, job } = decision;
  if (job === "held") throw new Error("unexpected hold");
  const both = <T>(read: (result: DirectedResult) => T) =>
    [read(pair.buyerAboutSeller), read(pair.sellerAboutBuyer)] as const;
  if (mutual && facts.has("version matched") && !facts.has("left the own list")) store.count.starts++;
  return {
    ...store.count, stopped: null, kinds: both(resultKind), gate: mutual ? "open" : "closed",
    records: [retained.buyerAboutSeller, retained.sellerAboutBuyer],
    by: both(result => result.state === "recorded" ? role(result.record.signature.signer) : null),
    checked: both(result => result.state === "recorded" ? result.checked : null),
    why: both(result => result.state === "refused" ? result.why : null),
    job: job === "ends-if-unpaid" && facts.has("payment asked") ? "stays-open" : job,
  };
};

/** Exercise the plan builder separately from the table's already completed verdict. */
export function unqualifiedClaim(run: Run) {
  const session = { ...SESSION, parties: { buyer: parties.buyer.claim, seller: parties.seller.claim } };
  const requirements = { buyerAboutSeller: NOTHING_ASKED, sellerAboutBuyer: LEI_ASKED };
  const expected = expectedEvaluations(session, requirements);
  if (!expected.ok) throw new Error(expected.refusal);
  const evaluation = expected.evaluations.sellerAboutBuyer;
  const presented = presentation("sellerAboutBuyer", evaluation, true);
  const store = writer(run, "sellerAboutBuyer", evaluation);
  return {
    attempt: () => store.start().decide({ session, requirements, presented, registry }),
    saved: store.read, count: store.count,
  };
}
