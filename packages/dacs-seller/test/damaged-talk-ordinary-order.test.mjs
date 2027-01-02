// One damaged saved talk beside one ordinary fixed-price order, with the real talk store, transport store and
// place reader. The case with a whole paid delivery is in seller-host-native-delivery.test.mjs.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sha256Hex } from '@kynesyslabs/dacs';
import { talkReport } from '../src/cli/talk-approvals.mjs';
import { request, world } from './helpers/negotiation-places.mjs';

const folder = (w, jobId) => join(w.dataDirectory, 'seller', 'negotiation', sha256Hex('seller\0' + jobId));
const damage = {
  // Work had begun, so this is no first write that stopped halfway.
  missing: async (w, jobId) => {
    await mkdir(join(folder(w, jobId), 'lifecycle', 'records'), { recursive: true, mode: 0o700 });
    await unlink(join(folder(w, jobId), 'talk.json'));
  },
  unreadable: async (w, jobId) => writeFile(join(folder(w, jobId), 'talk.json'), '{"body":'),
  // A whole, correctly sealed record of another job in this job's folder.
  contradictory: async (w, jobId, other) => writeFile(join(folder(w, jobId), 'talk.json'),
    await readFile(join(folder(w, other), 'talk.json'))),
};
const filesOf = async (path) => Object.fromEntries(await Promise.all((await readdir(path, { withFileTypes: true }))
  .filter(entry => entry.isFile()).sort((a, b) => (a.name < b.name ? -1 : 1))
  .map(async entry => [entry.name, (await readFile(join(path, entry.name))).toString('hex')])));

for (const [position, place] of [['first', 0], ['last', 2]]) {
  for (const kind of Object.keys(damage)) {
    test(`a ${kind} talk ${position} in reading order leaves the ordinary order to its ordinary reader`, async t => {
      const w = await world(t);
      const talks = [1, 2, 3].map(index => request(index));
      for (const talk of talks) await w.begin(talk);
      // The inventory reads the folders by name.
      const ordered = [...talks].sort((a, b) => (folder(w, a.jobId) < folder(w, b.jobId) ? -1 : 1));
      const damaged = ordered[place], healthy = ordered[1];
      const fixed = { ...request(4), price: { amount: '5' } };
      w.allocate(fixed);
      await damage[kind](w, damaged.jobId, healthy.jobId);
      const kept = await filesOf(folder(w, damaged.jobId));
      const asked = [];
      let state = null;
      w.ordinary = ({ jobId }) => { asked.push(jobId); return state; };

      for (let round = 0; round < 2; round++) {
        await w.restart();
        assert.equal((await w.places.sweep()).ok, false, 'the damaged talk holds the talk places');
        asked.length = 0;
        // The ordinary order is open, then finished: each answer is the ordinary reader's own.
        for (state of [null, 'finalised']) assert.equal(w.places.sessionState({ jobId: fixed.jobId }), state);
        assert.deepEqual(asked, [fixed.jobId, fixed.jobId]);
        // No talk is ended by the ordinary reader, and nothing new enters beside the damaged one.
        for (const { jobId } of talks) assert.equal(w.places.sessionState({ jobId }), null);
        assert.deepEqual(asked, [fixed.jobId, fixed.jobId]);
        assert.equal(await w.places.reserveTalk(request(5)), false);
        for (const talk of talks) assert.equal(w.closure(talk), undefined);
        // Held, and shown to the seller beside the readable talks.
        assert.notEqual((await w.talk.load('seller', damaged.jobId)).status, 'ok');
        // A damaged talk still counts as open.
        const report = await talkReport(w.dataDirectory, w.time, { negotiation: {} });
        assert.deepEqual([report.state, report.held, report.open], ['ok', 1, 3]);
        assert.deepEqual(await filesOf(folder(w, damaged.jobId)), kept);
      }
    });
  }
}
