// The flip protocol's own check (K12 section 1): the index and the harness tests describe the same cases, and each flip names its PR.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { CASE_IDS, indexProblems, progressProblems, purchaseCaseOf } from './index-rules.mjs';

const HARNESS_DIRECTORY = new URL('./', import.meta.url);
const TITLE = /^test\((['"])(K12-.+?)\1,/gm;
const CASE_ID = /^K12-(H\d[a-z]?(?:-(?:wire|host))?)(?:\([ivx]+\))?(?: \/ A37)? (today|target|control)(?: \([^)]*\))?:/;
const CASES_WITHOUT_SEPARATE_CONTROL = new Set(['H6b', 'H7']);
// A target test with a plain title, found by the exact `target` text of its index record: that text, then the file and the title.
const PLAIN_TITLES = { 'the purchase passes from challenge to verified Deliverable': ['purchase.test.mjs', 'a purchase through the public entries on the fixture node reaches a verified Deliverable'] };

const index = JSON.parse(readFileSync(new URL('./harness-index.json', HARNESS_DIRECTORY), 'utf8'));
const harnessTitles = readdirSync(HARNESS_DIRECTORY).filter((name) => name.endsWith('.test.mjs'))
  .flatMap((name) => [...readFileSync(new URL(name, HARNESS_DIRECTORY), 'utf8').matchAll(TITLE)].map((match) => match[2]));
const parsed = harnessTitles.map((title) => { const match = CASE_ID.exec(title); return { title, id: match?.[1], kind: match?.[2] }; });
const count = (id, kind) => parsed.filter((entry) => entry.id === id && entry.kind === kind).length;

// Each change below breaks one binding of the flipped H7's progress rows; `problem` is what the check must name for it.
const progressBreaks = (rows) => {
  const final = rows.at(-1), { purchase, delivery } = final, other = '0'.repeat(64);
  const withFinal = (change) => [...rows.slice(0, -1), change(structuredClone(final))];
  return [
    ['a step out of order', [rows[1], rows[0], ...rows.slice(2)], /six steps once each, in order/],
    ['a duplicated step', [rows[0], rows[0], ...rows.slice(2)], /six steps once each, in order/],
    ['a missing step', rows.slice(1), /six steps once each, in order/],
    ['an absent receipt', withFinal((row) => { delete row.delivery.anchorReceipt; return row; }), /has no anchor receipt/],
    ['an absent reference', withFinal((row) => { delete row.delivery.deliverableRef; return row; }), /has no deliverable reference/],
    ['an absent source', withFinal((row) => { row.source = { ...row.source, authenticated: false }; return row; }), /no authenticated readback source/],
    ['a malformed receipt member', withFinal((row) => { row.delivery.anchorReceipt.state = 'included'; return row; }), /not a finalized established version 1 receipt/],
    ['a noncanonical hash', withFinal((row) => { row.purchase.payloadHash = purchase.payloadHash.toUpperCase(); return row; }), /lowercase 64-hex/],
    ['another job', withFinal((row) => { row.purchase.jobId = '01KSR49200VG6P2ARHHFV104M9'; return row; }), /deliverable address/],
    ['another Agreement', withFinal((row) => { row.purchase.agreementHash = other; return row; }), /report for this job and Agreement/],
    ['another seller', withFinal((row) => { row.purchase.seller = `did:demos:agent:${'1'.repeat(64)}`; return row; }), /writer is the purchased seller/],
    ['another Listing', withFinal((row) => { row.purchase.listing = { ...purchase.listing, version: purchase.listing.version + 1 }; return row; }), /names the purchased Listing/],
    ['another settlement', withFinal((row) => { row.purchase.settlementId = `demos:${other}`; return row; }), /names the verified settlement/],
    ['another address', withFinal((row) => { row.source.logicalAddress = `${delivery.deliverableRef.anchor.locator}x`; return row; }), /deliverable address/],
    ['another content hash', withFinal((row) => { row.delivery.deliverableRef.contentHash = other; return row; }), /content hashes are the report's/],
    ['a report of another producer', withFinal((row) => { row.delivery.report.producer = `did:demos:agent:${'1'.repeat(64)}`; return row; }), /purchased seller's report/],
  ];
};

test('K12 index: every case id has exactly one harness test, every harness test is indexed, and every flip names its PR', () => {
  for (const [target, [file, title]] of Object.entries(PLAIN_TITLES)) {
    const entry = index.find((record) => record.target === target);
    assert.ok(entry, `an index record has the target "${target}"`);
    assert.equal(readFileSync(new URL(file, HARNESS_DIRECTORY), 'utf8').split(`test('${title}',`).length, 2, `${file} has the test "${title}" once`);
    const plain = { title, id: entry.id.replace(/^K12-/, ''), kind: 'target' };
    harnessTitles.push(title);
    parsed.push(plain);
  }
  assert.deepEqual(indexProblems(index), []);
  const purchaseCase = purchaseCaseOf(index), { progress } = purchaseCase;
  for (const [label, rows, problem] of progressBreaks(progress)) assert.match(progressProblems(rows).join(), problem, `the progress check refuses ${label}`);
  const withProgress = (rows) => index.map((entry) => (entry === purchaseCase ? { ...entry, progress: rows } : entry));
  assert.match(indexProblems(withProgress(undefined)).join(), /flipped with no progress rows/);
  assert.match(indexProblems(withProgress([{ ...progress[0], counters: { sellerRoutes: -1 } }, ...progress.slice(1)])).join(), /counters are non-negative integers/, 'a malformed row is refused');
  assert.deepEqual(parsed.filter((entry) => entry.id === undefined).map((entry) => entry.title), [], 'every K12 test title names its case and kind');
  assert.equal(new Set(harnessTitles).size, harnessTitles.length, 'no test title repeats');
  const indexed = new Set(CASE_IDS.map((id) => id.replace(/^K12-/, '')));
  assert.deepEqual(parsed.filter((entry) => !indexed.has(entry.id)).map((entry) => entry.title), [], 'every harness test belongs to an indexed case');
  for (const entry of index) {
    const id = entry.id.replace(/^K12-/, '');
    const activeKind = entry.flippedBy === null ? 'today' : 'target';
    const activeTests = count(id, activeKind);
    assert.equal(activeTests, id === 'H3' ? 2 : 1, `${entry.id} has ${id === 'H3' ? 'one test per part' : 'exactly one test'} of its ${activeKind} behaviour`);
    assert.equal(count(id, activeKind === 'today' ? 'target' : 'today'), 0, `${entry.id} keeps no assertion of its ${activeKind === 'today' ? 'target' : 'today'} behaviour`);
    assert.equal(count(id, 'control'), CASES_WITHOUT_SEPARATE_CONTROL.has(id) ? 0 : activeTests, `${entry.id} has a positive control for each assertion`);
  }
});

test('split insertion preserves prior flips and attributes H7 current observations without a target flip', () => {
  const entry = (id, extra = {}) => ({ id, today: 'today', target: 'target', owner: 'P99', flippedBy: null, ...extra });
  const current = { step: 'plan', code: null, failureClass: 'SellerUnavailableError', layer: 'response-auth', counters: { context: 1 }, updatedBy: 'P06' };
  const withoutH7 = CASE_IDS.slice(0, -1);
  const flippedBefore = withoutH7.map((id) => entry(id, id === 'K12-H4-wire' ? { flippedBy: 'P99' } : {}));
  assert.deepEqual(indexProblems(flippedBefore, withoutH7), [], 'an index of the cases introduced so far, one already flipped, holds');
  assert.deepEqual(indexProblems([...flippedBefore, entry('K12-H7', { current })]), [], 'H7 inserted after a flip keeps the flip and records its observation, unflipped');
  assert.deepEqual(indexProblems([...flippedBefore, entry('K12-H7', { current: { ...current, updatedBy: 'P12b1' } })]), [], 'a later PR updates the observation without flipping');
  assert.match(indexProblems([...flippedBefore, entry('K12-H7', { current, flippedBy: 'P12b1' })]).join(), /K12-H7 is unflipped or flipped by its owner/, 'an update by another PR is not a flip');
  assert.match(indexProblems([...flippedBefore, entry('K12-H7')]).join(), /K12-H7 has no current observation/);
  assert.match(indexProblems([...flippedBefore, entry('K12-H7', { current: { ...current, counters: { context: -1 } } })]).join(), /non-negative integers/);
  assert.match(indexProblems([...flippedBefore, entry('K12-H7', { current: { ...current, failureClass: undefined } })]).join(), /error class of its failed context exchange/, 'an observation without its error class is refused');
  assert.match(indexProblems(flippedBefore).join(), /not exactly/, 'the full index requires every case');
});
