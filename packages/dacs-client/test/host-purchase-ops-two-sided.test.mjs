// The shipped operations adapter and the purchase operation id check, on the
// client's own schema and transaction store.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

test('a pending resume keeps the seller answer private across service and store restarts', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'TEST-purchase-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const child = fileURLToPath(new URL('./helpers/resume-store-child.mjs', import.meta.url));
  const session = ['TEST', 'session', randomUUID()].join('-'), signature = Buffer.from(randomUUID() + randomUUID()).toString('base64url');
  const answer = { error: session, message: [session, 'signature', signature].join(' ') };
  for (const step of ['create', 'transition', 'read']) {
    const run = spawnSync(process.execPath, [child, join(dir, 'purchase.sqlite'), step], { input: JSON.stringify(answer), encoding: 'utf8' });
    assert.equal(run.signal ?? run.status, step === 'read' ? 0 : 'SIGKILL', run.stderr);
    for (const word of ['refusedAnswer', session, signature]) assert.ok(!(run.stdout + run.stderr).includes(word), step);
  }
});

// One scripted purchase, run against an operations store; returns every result.

// Replaces each operation id by its order of first appearance, and its token and token hash by a label.

