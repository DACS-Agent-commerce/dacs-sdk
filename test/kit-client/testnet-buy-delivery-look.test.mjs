import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { PURCHASE_STATE_SCHEMA } from '../../packages/dacs-client/src/purchase-state-schema.mjs';
import {
  DELIVERY_LOOK_SCHEMA,
  EXIT_OK,
  EXIT_REFUSAL,
  EXIT_USAGE,
  runDeliveryLook,
} from '../../scripts/testnet-buy-delivery-look.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../..');
const SCRIPT_PATH = join(REPO_ROOT, 'scripts/testnet-buy-delivery-look.mjs');

function makeTempDir(prefix = 'dacs-dlook-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeOutput() {
  let text = '';
  return {
    stream: { write(chunk) { text += String(chunk); } },
    read: () => text,
  };
}

function runInProcess(argv) {
  const out = makeOutput();
  const err = makeOutput();
  const exitCode = runDeliveryLook({ argv, stdout: out.stream, stderr: err.stream });
  return { exitCode, stdout: out.read(), stderr: err.read() };
}

function snapshotDir(dir) {
  const entries = {};
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    const bytes = readFileSync(full);
    const st = statSync(full);
    entries[name] = {
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      mtimeMs: st.mtimeMs,
    };
  }
  return entries;
}

function createPurchaseDb(dir, rows = [], { schema = PURCHASE_STATE_SCHEMA, wal = false } = {}) {
  const dbPath = join(dir, 'purchases.sqlite');
  const db = new DatabaseSync(dbPath);
  if (wal) db.exec('PRAGMA journal_mode = WAL');
  if (schema) db.exec(schema);
  const hasAccounts = schema && schema.includes('CREATE TABLE IF NOT EXISTS accounts');
  if (hasAccounts && rows.length > 0) {
    db.prepare(
      'INSERT OR IGNORE INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES (?, ?, ?, ?)',
    ).run('acct-1', 'local-wallet', 'buyer-subject', '2026-12-25T10:00:00.000Z');
  }
  const insertOp = db.prepare(
    `INSERT INTO operations (
      id, account_id, kind, idempotency_key, request_hash, status,
      terms, terms_hash, state, handoff_token_hash, expires_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  rows.forEach((row, index) => {
    insertOp.run(
      row.id ?? `pur_${index + 1}`,
      row.accountId ?? 'acct-1',
      row.kind ?? 'purchase',
      row.idempotencyKey ?? `idem-${index + 1}`,
      row.requestHash ?? `req-${index + 1}`,
      row.status ?? 'settled_verified',
      JSON.stringify(row.terms ?? {}),
      row.termsHash ?? `terms-${index + 1}`,
      typeof row.state === 'string' ? row.state : JSON.stringify(row.state ?? {}),
      row.handoffTokenHash ?? `tok-${index + 1}`,
      row.expiresAt ?? '2026-12-25T10:15:00.000Z',
      row.createdAt ?? '2026-12-25T10:00:00.000Z',
      row.updatedAt ?? '2026-12-25T10:05:00.000Z',
    );
  });
  return db;
}

function deliveredState({
  stage = 'delivered',
  delivery = {
    status: stage,
    fulfilmentId: 'ful-1',
    deliverableRef: {
      anchor: { kind: 'storage-program', locator: 'dacs4:deliverable:job-fixture-1' },
      contentHash: 'a'.repeat(64),
    },
    report: { body: 'PRIVATE-REPORT-SENTINEL-DO-NOT-PRINT' },
  },
  preparedAt = Date.now() - 2 * 60 * 60 * 1000,
} = {}) {
  return {
    protocol: {
      stage,
      preparedAt,
      ...(delivery === undefined ? {} : { delivery }),
    },
  };
}

function withDir(fn) {
  const dir = makeTempDir();
  try {
    return fn(dir);
  } finally {
    try { chmodSync(dir, 0o700); } catch {}
    for (const name of (() => { try { return readdirSync(dir); } catch { return []; } })()) {
      try { chmodSync(join(dir, name), 0o600); } catch {}
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

test('reads a paid verified delivery past the 14-minute token window without modifying disk or leaking secrets', () => {
  withDir((dir) => {
    const secretSentinel = 'HANDOFF-SECRET-SENTINEL-0123456789abcdef';
    writeFileSync(join(dir, 'handoff-secret'), secretSentinel, { mode: 0o600 });
    const db = createPurchaseDb(dir, [{
      id: 'pur_paid_1',
      accountId: 'acct-1',
      status: 'settled_verified',
      state: deliveredState({ stage: 'delivered' }),
    }]);
    db.close();

    const before = snapshotDir(dir);
    const res = runInProcess(['--state-dir', dir]);
    const after = snapshotDir(dir);

    assert.equal(res.exitCode, EXIT_OK);
    assert.equal(res.stderr, '');
    assert.equal(res.stdout.includes(secretSentinel), false);
    assert.equal(res.stdout.includes('PRIVATE-REPORT-SENTINEL-DO-NOT-PRINT'), false);

    const parsed = JSON.parse(res.stdout.trim());
    assert.deepEqual(parsed, {
      schema: DELIVERY_LOOK_SCHEMA,
      operationId: 'pur_paid_1',
      accountId: 'acct-1',
      status: 'settled_verified',
      stage: 'delivered',
      paid: true,
      delivery: {
        present: true,
        status: 'delivered',
        fulfilmentId: 'ful-1',
        deliverableRef: 'dacs4:deliverable:job-fixture-1',
        evidenceVerified: true,
        holdStatus: null,
      },
    });
    assert.equal(Object.hasOwn(parsed, 'enrollmentQuestionsSent'), false);
    assert.equal(Object.hasOwn(parsed, 'startBlockChecks'), false);
    assert.deepEqual(after, before);
  });
});

test('accepts delivery-ready without an evidenceHold as verified', () => {
  withDir((dir) => {
    const db = createPurchaseDb(dir, [{
      id: 'pur_ready_1',
      status: 'settled_verified',
      state: deliveredState({ stage: 'delivery-ready' }),
    }]);
    db.close();

    const res = runInProcess(['--state-dir', dir]);
    assert.equal(res.exitCode, EXIT_OK);
    const parsed = JSON.parse(res.stdout.trim());
    assert.equal(parsed.paid, true);
    assert.equal(parsed.delivery.present, true);
    assert.equal(parsed.delivery.evidenceVerified, true);
    assert.equal(parsed.delivery.holdStatus, null);
  });
});

test('refuses payment-unknown, missing-delivery, rejected, and held delivery-ready purchases with exit code 1', () => {
  const cases = [
    {
      name: 'prepared without settlement',
      status: 'agreement_pending',
      state: { protocol: { stage: 'prepared' } },
      paid: 'unknown',
      present: false,
      verified: false,
      holdStatus: null,
    },
    {
      name: 'committed without settlement',
      status: 'awaiting_approval',
      state: { protocol: { stage: 'committed' } },
      paid: 'unknown',
      present: false,
      verified: false,
      holdStatus: null,
    },
    {
      name: 'delivered stage without settled_verified status',
      status: 'payment_handoff',
      state: deliveredState({ stage: 'delivered' }),
      paid: 'unknown',
      present: true,
      verified: true,
      holdStatus: null,
    },
    {
      name: 'payment-evidenced without delivery',
      status: 'settled_verified',
      state: { protocol: { stage: 'payment-evidenced' } },
      paid: true,
      present: false,
      verified: false,
      holdStatus: null,
    },
    {
      name: 'delivery-rejected',
      status: 'settled_verified',
      state: { protocol: { stage: 'delivery-rejected' } },
      paid: true,
      present: false,
      verified: false,
      holdStatus: null,
    },
    {
      name: 'delivery-ready with rejected evidenceHold',
      status: 'settled_verified',
      state: deliveredState({
        stage: 'delivery-ready',
        delivery: {
          status: 'delivery-ready',
          fulfilmentId: 'ful-r',
          deliverableRef: { anchor: { kind: 'storage-program', locator: 'dacs4:deliverable:job-r' } },
          evidenceHold: { status: 'rejected', reason: 'secret-reason-do-not-print' },
        },
      }),
      paid: true,
      present: true,
      verified: false,
      holdStatus: 'rejected',
    },
    {
      name: 'delivery-ready with pending evidenceHold',
      status: 'settled_verified',
      state: deliveredState({
        stage: 'delivery-ready',
        delivery: {
          status: 'delivery-ready',
          fulfilmentId: 'ful-p',
          deliverableRef: { anchor: { kind: 'storage-program', locator: 'dacs4:deliverable:job-p' } },
          evidenceHold: { status: 'pending', reason: 'pending-reason-do-not-print' },
        },
      }),
      paid: true,
      present: true,
      verified: false,
      holdStatus: 'pending',
    },
  ];

  for (const tc of cases) {
    withDir((dir) => {
      const db = createPurchaseDb(dir, [{ status: tc.status, state: tc.state }]);
      db.close();
      const before = snapshotDir(dir);
      const res = runInProcess(['--state-dir', dir]);
      const after = snapshotDir(dir);

      assert.equal(res.exitCode, EXIT_REFUSAL, tc.name);
      assert.equal(res.stderr, '', tc.name);
      assert.equal(res.stdout.includes('do-not-print'), false, tc.name);
      const parsed = JSON.parse(res.stdout.trim());
      assert.equal(parsed.paid, tc.paid, tc.name);
      assert.equal(parsed.delivery.present, tc.present, tc.name);
      assert.equal(parsed.delivery.evidenceVerified, tc.verified, tc.name);
      assert.equal(parsed.delivery.holdStatus, tc.holdStatus, tc.name);
      assert.deepEqual(after, before, tc.name);
    });
  }
});

test('treats awaiting-countersignature and completed as verified only without an evidenceHold', () => {
  for (const stage of ['awaiting-countersignature', 'completed']) {
    withDir((dir) => {
      const db = createPurchaseDb(dir, [{ status: 'settled_verified', state: deliveredState({ stage }) }]);
      db.close();
      const res = runInProcess(['--state-dir', dir]);
      assert.equal(res.exitCode, EXIT_OK, stage);
      const parsed = JSON.parse(res.stdout.trim());
      assert.equal(parsed.paid, true, stage);
      assert.equal(parsed.delivery.present, true, stage);
      assert.equal(parsed.delivery.evidenceVerified, true, stage);
    });

    withDir((dir) => {
      const db = createPurchaseDb(dir, [{
        status: 'settled_verified',
        state: deliveredState({
          stage,
          delivery: {
            status: stage,
            fulfilmentId: `ful-hold-${stage}`,
            deliverableRef: { anchor: { kind: 'storage-program', locator: `dacs4:deliverable:job-${stage}` } },
            evidenceHold: { status: 'pending' },
          },
        }),
      }]);
      db.close();
      const res = runInProcess(['--state-dir', dir]);
      assert.equal(res.exitCode, EXIT_REFUSAL, `${stage} with hold`);
      const parsed = JSON.parse(res.stdout.trim());
      assert.equal(parsed.paid, true, `${stage} with hold`);
      assert.equal(parsed.delivery.evidenceVerified, false, `${stage} with hold`);
      assert.equal(parsed.delivery.holdStatus, 'pending', `${stage} with hold`);
    });

    withDir((dir) => {
      const db = createPurchaseDb(dir, [{
        status: 'settled_verified',
        state: deliveredState({
          stage,
          delivery: {
            status: stage,
            fulfilmentId: `ful-empty-hold-${stage}`,
            deliverableRef: { anchor: { kind: 'storage-program', locator: `dacs4:deliverable:job-eh-${stage}` } },
            evidenceHold: {},
          },
        }),
      }]);
      db.close();
      const res = runInProcess(['--state-dir', dir]);
      assert.equal(res.exitCode, EXIT_REFUSAL, `${stage} with empty hold`);
      const parsed = JSON.parse(res.stdout.trim());
      assert.equal(parsed.delivery.evidenceVerified, false, `${stage} with empty hold`);
      assert.equal(parsed.delivery.holdStatus, null, `${stage} with empty hold`);
    });

    withDir((dir) => {
      const db = createPurchaseDb(dir, [{
        status: 'settled_verified',
        state: { protocol: { stage } },
      }]);
      db.close();
      const res = runInProcess(['--state-dir', dir]);
      assert.equal(res.exitCode, EXIT_REFUSAL, `${stage} without delivery`);
      const parsed = JSON.parse(res.stdout.trim());
      assert.equal(parsed.delivery.present, false, `${stage} without delivery`);
      assert.equal(parsed.delivery.evidenceVerified, false, `${stage} without delivery`);
    });

    withDir((dir) => {
      const db = createPurchaseDb(dir, [{ status: 'payment_pending', state: deliveredState({ stage }) }]);
      db.close();
      const res = runInProcess(['--state-dir', dir]);
      assert.equal(res.exitCode, EXIT_REFUSAL, `${stage} payment pending`);
      const parsed = JSON.parse(res.stdout.trim());
      assert.equal(parsed.paid, 'unknown', `${stage} unpaid`);
      assert.equal(parsed.delivery.evidenceVerified, true, `${stage} unpaid`);
    });
  }

  withDir((dir) => {
    const db = createPurchaseDb(dir, [{
      status: 'settled_verified',
      state: { protocol: { stage: 'delivered' } },
    }]);
    db.close();
    const res = runInProcess(['--state-dir', dir]);
    assert.equal(res.exitCode, EXIT_REFUSAL);
    const parsed = JSON.parse(res.stdout.trim());
    assert.equal(parsed.delivery.present, false);
    assert.equal(parsed.delivery.evidenceVerified, false);
  });

  withDir((dir) => {
    const db = createPurchaseDb(dir, [{
      status: 'settled_verified',
      state: deliveredState({
        stage: 'delivery-ready',
        delivery: {
          status: 'delivery-ready',
          fulfilmentId: 'ful-empty-hold',
          deliverableRef: { anchor: { kind: 'storage-program', locator: 'dacs4:deliverable:job-eh' } },
          evidenceHold: {},
        },
      }),
    }]);
    db.close();
    const res = runInProcess(['--state-dir', dir]);
    assert.equal(res.exitCode, EXIT_REFUSAL);
    const parsed = JSON.parse(res.stdout.trim());
    assert.equal(parsed.delivery.evidenceVerified, false);
    assert.equal(parsed.delivery.holdStatus, null);
  });

  for (const holdStatus of ['pending', 'rejected']) {
    withDir((dir) => {
      const db = createPurchaseDb(dir, [{
        status: 'settled_verified',
        state: deliveredState({
          stage: 'delivered',
          delivery: {
            status: 'delivered',
            fulfilmentId: `ful-h-${holdStatus}`,
            deliverableRef: { anchor: { kind: 'storage-program', locator: `dacs4:deliverable:job-h-${holdStatus}` } },
            evidenceHold: { status: holdStatus },
          },
        }),
      }]);
      db.close();
      const res = runInProcess(['--state-dir', dir]);
      assert.equal(res.exitCode, EXIT_REFUSAL, `delivered with ${holdStatus} hold`);
      const parsed = JSON.parse(res.stdout.trim());
      assert.equal(parsed.delivery.evidenceVerified, false, `delivered with ${holdStatus} hold`);
      assert.equal(parsed.delivery.holdStatus, holdStatus, `delivered with ${holdStatus} hold`);
    });
  }

  for (const [label, badHold] of [['string', 'pending'], ['boolean false', false], ['empty string', ''], ['array', []]]) {
    withDir((dir) => {
      const db = createPurchaseDb(dir, [{
        status: 'settled_verified',
        state: deliveredState({
          stage: 'delivered',
          delivery: {
            status: 'delivered',
            fulfilmentId: 'ful-bad-hold',
            deliverableRef: { anchor: { kind: 'storage-program', locator: 'dacs4:deliverable:job-bad-hold' } },
            evidenceHold: badHold,
          },
        }),
      }]);
      db.close();
      const res = runInProcess(['--state-dir', dir]);
      assert.equal(res.exitCode, EXIT_REFUSAL, `delivered with ${label} hold`);
      assert.equal(res.stdout, '', `delivered with ${label} hold`);
      assert.deepEqual(JSON.parse(res.stderr.trim()), { ok: false, code: 'state_invalid' }, `delivered with ${label} hold`);
    });
  }
});

test('marks settled_verified as paid for any stage or missing protocol part while keeping delivery evidence separate', () => {
  const cases = [
    { label: 'prepared', state: deliveredState({ stage: 'prepared' }), stage: 'prepared', present: true, status: 'prepared', fulfilmentId: 'ful-1', deliverableRef: 'dacs4:deliverable:job-fixture-1' },
    { label: 'payment-observed', state: deliveredState({ stage: 'payment-observed' }), stage: 'payment-observed', present: true, status: 'payment-observed', fulfilmentId: 'ful-1', deliverableRef: 'dacs4:deliverable:job-fixture-1' },
    { label: 'native-payment-evidence-held', state: deliveredState({ stage: 'native-payment-evidence-held' }), stage: 'native-payment-evidence-held', present: true, status: 'native-payment-evidence-held', fulfilmentId: 'ful-1', deliverableRef: 'dacs4:deliverable:job-fixture-1' },
    { label: 'unknown-stage', state: deliveredState({ stage: 'unknown-stage' }), stage: 'unknown-stage', present: true, status: 'unknown-stage', fulfilmentId: 'ful-1', deliverableRef: 'dacs4:deliverable:job-fixture-1' },
    { label: 'no protocol part', state: {}, stage: null, present: false, status: null, fulfilmentId: null, deliverableRef: null },
  ];
  for (const tc of cases) {
    withDir((dir) => {
      const db = createPurchaseDb(dir, [{ id: 'pur_sv', accountId: 'acct-1', status: 'settled_verified', state: tc.state }]);
      db.close();
      const res = runInProcess(['--state-dir', dir]);
      assert.equal(res.exitCode, EXIT_REFUSAL, tc.label);
      assert.equal(res.stderr, '', tc.label);
      assert.deepEqual(JSON.parse(res.stdout.trim()), {
        schema: DELIVERY_LOOK_SCHEMA,
        operationId: 'pur_sv',
        accountId: 'acct-1',
        status: 'settled_verified',
        stage: tc.stage,
        paid: true,
        delivery: {
          present: tc.present,
          status: tc.status,
          fulfilmentId: tc.fulfilmentId,
          deliverableRef: tc.deliverableRef,
          evidenceVerified: false,
          holdStatus: null,
        },
      }, tc.label);
    });
  }
});

test('marks every other saved purchase status as paid unknown and exits 1 even when delivery is verified', () => {
  const savedNonSettledStatuses = [
    'agreement_pending',
    'agreement_rejected',
    'awaiting_approval',
    'approved',
    'payment_handoff',
    'broadcast_reported',
    'payment_uncertain',
    'payment_mismatch',
    'expired',
    'terms_changed',
    'cancelled',
    'superseded',
  ];
  for (const status of savedNonSettledStatuses) {
    withDir((dir) => {
      const db = createPurchaseDb(dir, [{ id: 'pur_other', accountId: 'acct-1', status, state: deliveredState({ stage: 'delivered' }) }]);
      db.close();
      const res = runInProcess(['--state-dir', dir]);
      assert.equal(res.exitCode, EXIT_REFUSAL, status);
      assert.equal(res.stderr, '', status);
      assert.deepEqual(JSON.parse(res.stdout.trim()), {
        schema: DELIVERY_LOOK_SCHEMA,
        operationId: 'pur_other',
        accountId: 'acct-1',
        status,
        stage: 'delivered',
        paid: 'unknown',
        delivery: {
          present: true,
          status: 'delivered',
          fulfilmentId: 'ful-1',
          deliverableRef: 'dacs4:deliverable:job-fixture-1',
          evidenceVerified: true,
          holdStatus: null,
        },
      }, status);
    });
  }
});

test('refuses missing database, missing table, older schema, corrupt file, and symlink with distinct codes', () => {
  withDir((dir) => {
    const res = runInProcess(['--state-dir', dir]);
    assert.equal(res.exitCode, EXIT_REFUSAL);
    assert.equal(res.stdout, '');
    assert.deepEqual(JSON.parse(res.stderr.trim()), { ok: false, code: 'database_missing' });
  });

  withDir((dir) => {
    const db = new DatabaseSync(join(dir, 'purchases.sqlite'));
    db.exec('CREATE TABLE other (id TEXT PRIMARY KEY)');
    db.close();
    const res = runInProcess(['--state-dir', dir]);
    assert.equal(res.exitCode, EXIT_REFUSAL);
    assert.deepEqual(JSON.parse(res.stderr.trim()), { ok: false, code: 'schema_missing' });
  });

  withDir((dir) => {
    const olderSchema = `CREATE TABLE operations (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      state TEXT NOT NULL
    )`;
    const db = new DatabaseSync(join(dir, 'purchases.sqlite'));
    db.exec(olderSchema);
    db.close();
    const res = runInProcess(['--state-dir', dir]);
    assert.equal(res.exitCode, EXIT_REFUSAL);
    assert.deepEqual(JSON.parse(res.stderr.trim()), { ok: false, code: 'schema_migration_required' });
  });

  withDir((dir) => {
    const db = new DatabaseSync(join(dir, 'purchases.sqlite'));
    db.exec(PURCHASE_STATE_SCHEMA.replace(/^\s*withdrawn_at TEXT,\n/m, ''));
    db.close();
    const res = runInProcess(['--state-dir', dir]);
    assert.equal(res.exitCode, EXIT_REFUSAL);
    assert.deepEqual(JSON.parse(res.stderr.trim()), { ok: false, code: 'schema_migration_required' });
  });

  withDir((dir) => {
    writeFileSync(join(dir, 'purchases.sqlite'), 'not a sqlite database');
    const res = runInProcess(['--state-dir', dir]);
    assert.equal(res.exitCode, EXIT_REFUSAL);
    assert.deepEqual(JSON.parse(res.stderr.trim()), { ok: false, code: 'database_unreadable' });
  });

  withDir((dir) => {
    withDir((other) => {
      const db = createPurchaseDb(other, [{ state: deliveredState() }]);
      db.close();
      symlinkSync(join(other, 'purchases.sqlite'), join(dir, 'purchases.sqlite'));
      const res = runInProcess(['--state-dir', dir]);
      assert.equal(res.exitCode, EXIT_REFUSAL);
      assert.equal(res.stderr.includes(other), false);
      assert.deepEqual(JSON.parse(res.stderr.trim()), { ok: false, code: 'database_unreadable' });
    });
  });
});

test('refuses zero purchases, multiple purchases, damaged rows, and oversized or malformed state JSON', () => {
  withDir((dir) => {
    const db = createPurchaseDb(dir, []);
    db.close();
    const res = runInProcess(['--state-dir', dir]);
    assert.equal(res.exitCode, EXIT_REFUSAL);
    assert.deepEqual(JSON.parse(res.stderr.trim()), { ok: false, code: 'purchase_missing' });
  });

  withDir((dir) => {
    const db = createPurchaseDb(dir, [
      { id: 'pur_1', state: deliveredState() },
      { id: 'pur_2', state: deliveredState() },
    ]);
    db.close();
    const res = runInProcess(['--state-dir', dir]);
    assert.equal(res.exitCode, EXIT_REFUSAL);
    assert.deepEqual(JSON.parse(res.stderr.trim()), { ok: false, code: 'multiple_purchases' });
  });

  withDir((dir) => {
    const prefix = '{"protocol":{"stage":"delivered","delivery":{"status":"delivered","fulfilmentId":"f","deliverableRef":{"anchor":{"locator":"dacs4:deliverable:j"}}},"pad":"';
    const suffix = '"}}';
    const exact = `${prefix}${'x'.repeat(1_048_576 - prefix.length - suffix.length)}${suffix}`;
    assert.equal(Buffer.byteLength(exact, 'utf8'), 1_048_576);
    const db = createPurchaseDb(dir, [{ state: exact }]);
    db.close();
    const res = runInProcess(['--state-dir', dir]);
    assert.equal(res.exitCode, EXIT_OK);
  });

  withDir((dir) => {
    const prefix = '{"protocol":{"stage":"delivered","pad":"';
    const suffix = '"}}';
    const big = `${prefix}${'x'.repeat(1_048_577 - prefix.length - suffix.length)}${suffix}`;
    assert.equal(Buffer.byteLength(big, 'utf8'), 1_048_577);
    const db = createPurchaseDb(dir, [{ state: big }]);
    db.close();
    const res = runInProcess(['--state-dir', dir]);
    assert.equal(res.exitCode, EXIT_REFUSAL);
    assert.equal(res.stderr.includes('xxxxx'), false);
    assert.deepEqual(JSON.parse(res.stderr.trim()), { ok: false, code: 'state_json_oversized' });
  });

  for (const [label, raw] of [
    ['duplicate keys', '{"protocol":{"stage":"delivered"},"protocol":{"stage":"prepared"}}'],
    ['invalid json', '{"SECRET-PAYLOAD":'],
    ['bom prefix', '\uFEFF{"protocol":{"stage":"delivered"}}'],
  ]) {
    withDir((dir) => {
      const db = createPurchaseDb(dir, [{ state: raw }]);
      db.close();
      const res = runInProcess(['--state-dir', dir]);
      assert.equal(res.exitCode, EXIT_REFUSAL, label);
      assert.equal(res.stderr.includes('SECRET-PAYLOAD'), false, label);
      assert.deepEqual(JSON.parse(res.stderr.trim()), { ok: false, code: 'state_json_invalid' }, label);
    });
  }

  for (const [label, badState] of [
    ['array root', '[]'],
    ['non-object protocol', '{"protocol":"bad"}'],
    ['non-string stage', '{"protocol":{"stage":42}}'],
    ['non-object delivery', '{"protocol":{"stage":"delivered","delivery":"bad"}}'],
    ['non-object evidenceHold', '{"protocol":{"stage":"delivery-ready","delivery":{"evidenceHold":"pending"}}}'],
  ]) {
    withDir((dir) => {
      const db = createPurchaseDb(dir, [{ state: badState }]);
      db.close();
      const res = runInProcess(['--state-dir', dir]);
      assert.equal(res.exitCode, EXIT_REFUSAL, label);
      assert.deepEqual(JSON.parse(res.stderr.trim()), { ok: false, code: 'state_invalid' }, label);
    });
  }

  withDir((dir) => {
    const db = createPurchaseDb(dir, [{ id: '', state: deliveredState() }]);
    db.close();
    const res = runInProcess(['--state-dir', dir]);
    assert.equal(res.exitCode, EXIT_REFUSAL);
    assert.deepEqual(JSON.parse(res.stderr.trim()), { ok: false, code: 'row_invalid' });
  });
});

test('refuses bad or missing CLI arguments with exit code 2 before touching disk', () => {
  const absentDir = join(tmpdir(), 'dacs-dlook-must-not-be-touched-does-not-exist');
  assert.equal(existsSync(absentDir), false);

  const cases = [
    [[], 'missing_state_dir'],
    [['--unknown', absentDir], 'unknown_option'],
    [[absentDir], 'unexpected_argument'],
    [['--state-dir', absentDir, '--state-dir', absentDir], 'duplicate_state_dir'],
    [['--state-dir'], 'missing_state_dir_value'],
    [['--state-dir', '--other'], 'missing_state_dir_value'],
    [['--state-dir', 'relative/path'], 'relative_state_dir'],
  ];

  for (const [argv, code] of cases) {
    const res = runInProcess(argv);
    assert.equal(res.exitCode, EXIT_USAGE, JSON.stringify(argv));
    assert.equal(res.stdout, '');
    assert.equal(res.stderr.includes('relative/path'), false);
    assert.equal(res.stderr.includes(absentDir), false);
    assert.deepEqual(JSON.parse(res.stderr.trim()), { ok: false, code });
  }
});

test('direct imports have no write, signing, network, or secret APIs and reads succeed on a 0500 folder with fetch disabled', () => {
  const source = readFileSync(SCRIPT_PATH, 'utf8');
  const codeOnly = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  for (const forbidden of [
    'writeFile',
    'appendFile',
    'unlink',
    'rename',
    'mkdir',
    'rmdir',
    'createWriteStream',
    'handoff-secret',
    'purchase-policy.json',
    'keystore',
    'node:http',
    'node:https',
    'node:net',
    'node:crypto',
    'fetch(',
  ]) {
    assert.equal(codeOnly.includes(forbidden), false, `unexpected token: ${forbidden}`);
  }
  assert.match(codeOnly, /new DatabaseSync\(dbPath,\s*\{\s*readOnly:\s*true\s*\}\)/);

  withDir((dir) => {
    const db = createPurchaseDb(dir, [{ status: 'settled_verified', state: deliveredState() }]);
    db.close();
    chmodSync(join(dir, 'purchases.sqlite'), 0o400);
    chmodSync(dir, 0o500);

    const before = snapshotDir(dir);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = () => {
      throw new Error('fetch must never be called');
    };
    try {
      const res = runInProcess(['--state-dir', dir]);
      assert.equal(res.exitCode, EXIT_OK);
    } finally {
      globalThis.fetch = originalFetch;
    }

    const cliStdout = execFileSync(process.execPath, [SCRIPT_PATH, '--state-dir', dir], {
      encoding: 'utf8',
    });
    const after = snapshotDir(dir);
    assert.equal(JSON.parse(cliStdout.trim()).schema, DELIVERY_LOOK_SCHEMA);
    assert.deepEqual(after, before);
  });
});

test('reads WAL-mode database in a 0500 folder without altering db, wal, or shm bytes while owner lives or after SIGKILL', async () => {
  const dir = makeTempDir('dacs-dlook-wal-');
  const dbPath = join(dir, 'purchases.sqlite');
  let child;
  try {
    child = spawn(
      process.execPath,
      [
        '-e',
        `
          const { DatabaseSync } = require('node:sqlite');
          const db = new DatabaseSync(${JSON.stringify(dbPath)});
          db.exec('PRAGMA journal_mode = WAL');
          db.exec(${JSON.stringify(PURCHASE_STATE_SCHEMA)});
          db.prepare('INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES (?, ?, ?, ?)').run('acct-1', 'local-wallet', 'buyer', '2026-12-25T10:00:00.000Z');
          db.prepare('INSERT INTO operations (id, account_id, kind, idempotency_key, request_hash, status, terms, terms_hash, state, handoff_token_hash, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
            'pur_wal', 'acct-1', 'purchase', 'k', 'r', 'settled_verified', '{}', 't',
            ${JSON.stringify(JSON.stringify(deliveredState()))},
            'h', '2026-12-25T10:15:00.000Z', '2026-12-25T10:00:00.000Z', '2026-12-25T10:05:00.000Z'
          );
          process.stdout.write('READY\\n');
          setInterval(() => {}, 1000);
        `,
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );

    await new Promise((res, rej) => {
      child.stdout.once('data', res);
      child.once('exit', (code) => rej(new Error(`writer exited early: ${code}`)));
    });

    const beforeLive = snapshotDir(dir);
    for (const name of readdirSync(dir)) chmodSync(join(dir, name), 0o400);
    chmodSync(dir, 0o500);

    const outLive = execFileSync(process.execPath, [SCRIPT_PATH, '--state-dir', dir], { encoding: 'utf8' });
    assert.equal(JSON.parse(outLive.trim()).operationId, 'pur_wal');
    const afterLive = snapshotDir(dir);
    assert.deepEqual(afterLive, beforeLive);

    const killed = new Promise((res) => child.once('exit', res));
    child.kill('SIGKILL');
    await killed;

    const beforeDead = snapshotDir(dir);
    const outDead = execFileSync(process.execPath, [SCRIPT_PATH, '--state-dir', dir], { encoding: 'utf8' });
    assert.equal(JSON.parse(outDead.trim()).operationId, 'pur_wal');
    const afterDead = snapshotDir(dir);
    assert.deepEqual(afterDead, beforeDead);
  } finally {
    if (child && child.exitCode === null) child.kill('SIGKILL');
    try { chmodSync(dir, 0o700); } catch {}
    for (const name of (() => { try { return readdirSync(dir); } catch { return []; } })()) {
      try { chmodSync(join(dir, name), 0o600); } catch {}
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
