import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { canonicalize } from '@kynesyslabs/dacs';
import { jobId } from './helpers/negotiation-store.mjs';

const hook = registerHooks({
  load(url, context, next) {
    if (url.endsWith('/packages/dacs-seller/src/dacs/negotiation/store.mjs')) {
      const source = readFileSync(new URL(url), 'utf8');
      return { format: 'module', shortCircuit: true, source: source + '\nexport { talkFiles as __testTalkFiles };\n' };
    }
    return next(url, context);
  },
});
const { __testTalkFiles: talkFiles } = await import('../src/dacs/negotiation/store.mjs');
hook.deregister();

const key = Buffer.alloc(32, 7);
const nest = (depth) => {
  let value = 1;
  for (let i = 0; i < depth; i++) value = { a: value };
  return value;
};
const expectedEnvelope = (kind, body) => {
  const mac = createHmac('sha256', key).update(`seller-talk:${kind}:v1:`).update(canonicalize(body)).digest('hex');
  return canonicalize({ body, mac });
};

for (const kind of ['record', 'secrets']) {
  for (const bodyDepth of [126, 127, 128, 129]) {
    test(`${kind} body depth ${bodyDepth} matches wrapped canonicalize({ body, mac })`, async (t) => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'TEST-store-depth-'));
      t.after(() => fs.rm(dir, { recursive: true, force: true }));
      const files = talkFiles(dir, key);
      const file = path.join(dir, kind === 'record' ? 'talk.json' : 'secrets.json');
      const candidate = kind === 'record'
        ? { jobId, extra: nest(bodyDepth - 2), signatureSlots: {} }
        : { jobId, secrets: { s: nest(bodyDepth - 2) }, signatureSlots: {} };
      const body = kind === 'record'
        ? { record: { jobId, extra: nest(bodyDepth - 2), signatureSlots: {} }, refs: [] }
        : { jobId, secrets: { s: nest(bodyDepth - 2) } };

      if (bodyDepth <= 127) {
        assert.equal((await files.save(candidate)).status, 'created');
        const written = await fs.readFile(file, 'utf8');
        assert.equal(written, expectedEnvelope(kind, body));
      } else {
        await assert.rejects(
          () => files.save(candidate),
          (error) => error.name === 'DacsError'
            && error.code === 'canonical.nesting_too_deep'
            && error.message === 'canonical form: nesting depth exceeds 128',
        );
        assert.deepEqual(await fs.readdir(dir), []);

        // Refused update leaves existing files untouched byte for byte.
        const prev = { jobId, revision: 0, secrets: {}, signatureSlots: {} };
        assert.equal((await files.save(prev)).status, 'created');
        const talkPath = path.join(dir, 'talk.json');
        const before = await fs.readFile(talkPath, 'utf8');
        const filesBefore = (await fs.readdir(dir)).sort();
        await assert.rejects(
          () => files.save({ ...candidate, revision: 1 }, prev),
          (error) => error.name === 'DacsError'
            && error.code === 'canonical.nesting_too_deep'
            && error.message === 'canonical form: nesting depth exceeds 128',
        );
        assert.equal(await fs.readFile(talkPath, 'utf8'), before);
        assert.deepEqual((await fs.readdir(dir)).sort(), filesBefore);
      }

      // A depth-128 file written by the unwrapped format is refused on read too.
      if (bodyDepth === 128) {
        const bodyText = canonicalize(body);
        const mac = createHmac('sha256', key).update(`seller-talk:${kind}:v1:`).update(bodyText).digest('hex');
        const raw = `{"body":${bodyText},"mac":"${mac}"}`;
        if (kind === 'secrets') {
          const validTalkBody = { record: { jobId, signatureSlots: {}, secretRef: 'x' }, refs: ['s'] };
          await fs.writeFile(path.join(dir, 'talk.json'), expectedEnvelope('record', validTalkBody), { mode: 0o600 });
        }
        await fs.writeFile(file, raw, { mode: 0o600 });
        assert.equal((await files.load(jobId)).status, 'corrupt');
      }
    });
  }
}

test('ordinary string containing braces at depth 127 stays encoded without throwing', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'TEST-store-depth-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const files = talkFiles(dir, key);
  const braces = '{'.repeat(200) + '"\\"' + '['.repeat(200);
  const candidate = { jobId, extra: nest(125), note: braces, signatureSlots: {} };
  assert.equal((await files.save(candidate)).status, 'created');
  const body = { record: candidate, refs: [] };
  assert.equal(await fs.readFile(path.join(dir, 'talk.json'), 'utf8'), expectedEnvelope('record', body));
});
