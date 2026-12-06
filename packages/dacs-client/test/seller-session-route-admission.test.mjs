// The buyer's request records for the four seller session paths. The records keep a session request only for a path
// whose request policy row marks it as a session route; with no such row each path is an unknown route.
import assert from 'node:assert/strict';
import test from 'node:test';
import { storedWorld } from './helpers/stored-request-fixture.mjs';

const SESSION_PATHS = ['/dacs/v1/sessions/begin', '/dacs/v1/sessions/bootstrap', '/dacs/v1/sessions/identity', '/dacs/v1/sessions/commands'];

test('every session path is refused as an unknown route until its policy row exists', async (t) => {
  const s = await storedWorld(t);
  const records = s.records();
  for (const path of SESSION_PATHS) {
    const before = JSON.stringify(s.p.get());
    assert.throws(() => records.start(path, { requestId: 'TEST-request-1' }), { code: 'seller_request_unknown_route' }, path);
    assert.equal(JSON.stringify(s.p.get()), before, path);
    assert.equal(s.record(path), undefined);
    assert.equal(s.record('session:TEST-request-1'), undefined);
  }
});
