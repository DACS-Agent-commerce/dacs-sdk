import { randomUUID } from 'node:crypto';
import { installedRelays, parseRelay, relayRuntime } from '@kynesyslabs/dacs/wire';
import { addressForClaim } from '../demos-claims.mjs';
import { normalizeDemAmount } from '../listing.mjs';
import { createSellerTalk } from '../negotiation.mjs';
import { createTalkAnswers } from './answering.mjs';
import { createSellerAuthority } from './authority.mjs';
import { createTalkCheckPorts } from './check-ports.mjs';
import { acceptedPresentation } from './closed-deal.mjs';
import { openTalkCommitment } from './commitment-ports.mjs';
import { admitEntry, handleEntry } from './entry.mjs';
import { createFirstRequest } from './first-request.mjs';
import { createTalkPlacePorts } from './place-ports.mjs';
import { createPrivateDeal } from './private-delivery.mjs';
import { createTalkStore } from './store.mjs';
import { createTalkReservations } from './reservations.mjs';

const unavailable = () => ({ ok: false, code: 'runtime' });

function validSetting([key, value]) {
  if (key === 'answerMode') return true;
  if (!['lowestPrice', 'aimPrice'].includes(key)) return false;
  try { return normalizeDemAmount(value).amount === value && value.split('.')[0].length <= 18; }
  catch { return false; } // Never include a private amount in the error.
}

// The factory carries the private group beside the Listing. A caller cannot
// supply a runtime, install a pin, or select a different seller or price mode.
export async function sellerNegotiation(listing, config, profile) {
  if (listing.pricing?.kind !== 'negotiable' || config == null) return null;
  const group = structuredClone(config);
  const { relay: value, settings, maxOpenTalks, maxOpenPerBuyer } = group;
  const relay = parseRelay(value);
  const pin = installedRelays.length === 1 && installedRelays[0];
  if (!relay || !pin || pin.chainIdentity !== profile.chainIdentity || !Number.isSafeInteger(pin.chainId) || pin.chainId < 0
      || Object.keys(relay).some(key => relay[key] !== pin.relay?.[key])
      || Object.keys(group).length !== 4 || !Number.isSafeInteger(maxOpenTalks)
      || !Number.isSafeInteger(maxOpenPerBuyer) || maxOpenPerBuyer < 1 || maxOpenPerBuyer > maxOpenTalks
      || !['ask', 'rules'].includes(settings?.answerMode)
      || !Object.entries(settings).every(validSetting)
      || !await relayRuntime()) throw new TypeError('seller negotiation unavailable');
  return { relay, settings, maxOpenTalks, maxOpenPerBuyer };
}

// All local state belongs to this seller lease. Unavailable admission, proof
// or relay ports never grant permission or prove that a reservation ended.
export async function openSellerNegotiation({ lease, config, wire, node, openPorts, saved, ordinary, cleanup, effectBoundary, capabilityOf, commitment }) {
  const { relay } = config;
  const account = addressForClaim(wire.signer.claim).slice(2);
  const { talk, lifecycle } = await createTalkStore(lease);
  if (!talk || !lifecycle || !wire.range) throw new Error('seller negotiation store unavailable');
  const stopped = () => lease.manualApprovalSignal.aborted || wire.stopped() !== false;
  // The host's own saved records answer for a place and its checks unless the caller supplies every port itself.
  const ports = await (openPorts ? openPorts({ talk, lifecycle, account, relay, signal: lease.manualApprovalSignal })
    : saved && { ...createTalkPlacePorts({ account, seller: wire.signer.claim, now: wire.now, lifecycle, ...saved }),
      ...(saved.facts && createTalkCheckPorts({ talk, wire, read: id => answers.read(id), ...saved })) }) ?? {};
  // The connection, the worker and the restart. A port of the caller takes the place of its own part.
  const answers = createTalkAnswers({ account, relay, chainIdentity: wire.binding.profile.chainIdentity, node, settings: config.settings, wall: wire.now,
    ports, talk, lifecycle, stopped, signal: lease.manualApprovalSignal, authority: () => talkAuthority, runtime: () => bound.value, capabilityOf,
    deal: ports.deal ?? (!openPorts && saved?.facts && { agent: saved.facts.agent, readSession: saved.readSession, lease: saved.lease,
      readPresentation: jobId => acceptedPresentation(wire.store.challenges, jobId) }) });
  const places = createTalkReservations(ordinary, {
    ...config, talk, now: wire.now, listing: saved?.facts?.listing ?? ports.listing, cleanup, settingsRevision: randomUUID(),
    readBinding: request => stopped() ? unavailable() : ports.readBinding?.(request) ?? unavailable(),
    inspect: row => stopped() ? unavailable() : ports.inspect?.(row) ?? unavailable(),
  });
  const jobs = async () => {
    if (stopped()) return [];
    const swept = await places.sweep();
    if (!swept.ok) {
      if (swept.code !== 'store') throw new Error('seller negotiation recovery unavailable');
      return [];
    }
    const inventory = await talk.inventory();
    if (!inventory.ok) {
      if (inventory.code !== 'store') throw new Error('seller negotiation inventory unavailable');
      return [];
    }
    const open = inventory.value.filter(row => !row.terminalCause && !row.purchase);
    for (const row of open) if (!row.admission) await admit(row.jobId);
    // An ended talk stays in the list only while it repeats its last receipt or its own stop. Its place does not depend on that.
    const listed = open.map(row => row.jobId);
    for (const row of inventory.value) if (!open.includes(row) && await answers.owes(row)) listed.push(row.jobId);
    return listed;
  };
  // The key, transport, admitted account and lease remain host-owned.
  const entryHost = {
    ...ports, account, relay, wire, talk, lifecycle, now: wire.now, effectBoundary, effectSigner: wire.signer,
    pinVersion: wire.binding.profile.pinVersion,
    get capabilityStore() { return capabilityOf(); },
    current: answers.current, read: ports.read ?? answers.read, authorize: ports.authorize ?? answers.authorize,
    queue: id => bound.value.wake(id),
  };
  const bound = createSellerTalk({
    account, nodeKey: relay.nodeKey, subnet: relay.l2psUid, talk, lifecycle,
    now: wire.now, setTimer: setTimeout, clearTimer: clearTimeout, listJobs: jobs,
    onError: ports.onError ?? (() => {}), clockCaughtUp: ports.clockCaughtUp,
    connectSocket: (...args) => stopped() ? unavailable() : (ports.connectSocket ?? answers.connectSocket)(...args),
    processJob: (...args) => stopped() ? unavailable() : (ports.processJob ?? answers.processJob)(...args),
    act: ports.act ?? answers.act, resume: ports.resume ?? answers.resume, entry: (input, command) => handleEntry(entryHost, input, command),
  });
  if (!bound.ok) throw new Error('seller negotiation unavailable');
  const authority = createSellerAuthority(entryHost);
  const talkAuthority = createSellerAuthority(Object.create(entryHost, { now: { value: answers.now } }));
  const admit = async id => !stopped() && await ports.refresh?.(id) !== false && admitEntry(entryHost, authority, id);
  const talkAllowed = id => bound.value.running() && !stopped() && authority.talkAllowed(id);
  const opened = openTalkCommitment({ talk, lifecycle, rows: answers.read, current: answers.current, renew: ports.renew, now: answers.now,
    talkAllowed, wire, effectBoundary, ...commitment });
  const commitTalk = ports.commitTalk ?? opened.commitTalk;
  // One run of the commitment for the wire. A refusal says `began: false` only when the saved talk shows that nothing was signed or sent.
  const commitDeal = async (jobId, asked) => {
    const done = await commitTalk(jobId, asked).catch(() => ({ ok: false, code: 'commitment' }));
    if (done?.ok === true) return done;
    const { status, record } = await talk.load('seller', jobId), intent = record?.commitmentIntent;
    return { ok: false, code: done?.code ?? 'commitment', began: status !== 'ok' || Boolean(intent && (intent.signingStarted !== false || intent.publishAsked !== false || intent.finalized)) };
  };
  // The buyer's first commitment request. The record of the deal, the reader of the saved Agreement and the commitment are other parts' ports.
  const { firstRequest } = createFirstRequest({ talk, lifecycle, now: answers.now, read: answers.read, current: answers.current, renew: ports.renew, talkAllowed,
    capabilities: capabilityOf, resolveAgreement: ports.resolveAgreement ?? answers.resolveAgreement, commits: () => typeof ports.commitTalk === 'function' || opened.ready === true,
    inspect: async row => stopped() ? unavailable() : ports.inspect?.(row) ?? unavailable(),
    deal: ports.deal ?? (!openPorts && saved?.facts && { agent: saved.facts.agent, readSession: saved.readSession, lease: saved.lease }) });
  // What the payment of a talked price needs of this host. The agent refuses while one of them is missing.
  const { agent } = saved?.facts ?? {};
  const payment = Object.freeze({ readKill: () => wire.stopped(), liveBinding: () => wire.binding.profile.chainIdentity, verifyCommitment: ports.verifyCommitment ?? opened.verifyCommitment,
    boundAgreementHashOf: agent?.boundAgreementHashOf, readTalk: async id => (await talk.load('seller', id)).record ?? null });
  const boundAgreementHashOf = id => (saved?.agent?.boundAgreementHashOf ?? saved?.facts?.agent?.boundAgreementHashOf)?.(id) ?? null;
  const resolveAgreement = saved?.resolveAgreement ?? opened.resolveAgreement;
  const privateDeal = ports.privateDeal ?? saved?.privateDeal
    ?? (resolveAgreement ? createPrivateDeal({ boundAgreementHashOf, resolveAgreement }) : null);
  return { places, jobs, admit, runtime: bound.value, talkAllowed, firstRequest, commitTalk, commitDeal, payment, privateDeal };
}
