// A purchase that the released client 0.1.0-alpha.2 began, as that client saved it (released-purchase.json.br, made by
// released-purchase-maker.mjs; released-purchase.md says how). `releasedPurchase` puts it into the files of a kit world, so a test opens
// a program of this checkout over rows that the released client wrote.
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { brotliDecompressSync } from 'node:zlib';
import { createSessionAdmissionFixture } from '../../packages/dacs-seller/test/helpers/session-admission-fixture.mjs';
import { NOW, completedWorldBuyer, completedWorldFixture, worldPaths } from './client-purchase.mjs';
import { sharedPurchaseNode } from './shared-purchase-node.mjs';

export const FIXTURE = new URL('./released-purchase.json.br', import.meta.url);
/** The states of the one purchase, in the order it reached them. In the second its payment is on the chain and was not read back; in the third it was, and the seller's answer to the report was lost. */
export const RELEASED_STATES = Object.freeze(['awaiting approval', 'handed out', 'paid']);

const PRAGMAS = ['user_version', 'application_id'], isTable = (sql) => /^CREATE TABLE/i.test(sql);
const toJson = (value) => (value instanceof Uint8Array ? { base64: Buffer.from(value).toString('base64') } : value);
const toSql = (value) => (value !== null && typeof value === 'object' ? Buffer.from(value.base64, 'base64') : value);

/** Every row of the SQLite database at `path`, with its schema, as plain JSON. */
export function readRows(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const made = db.prepare("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY rowid").all();
    const rows = made.filter(({ type }) => type === 'table').map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all().map((row) => Object.values(row).map(toJson))]);
    return { pragmas: PRAGMAS.map((name) => db.prepare(`PRAGMA ${name}`).get()[name]), schema: made.map(({ sql }) => sql), rows: Object.fromEntries(rows.filter(([, all]) => all.length > 0)) };
  } finally { db.close(); }
}

/** Writes what `readRows` returned as a new database at `path`. */
export function writeRows(path, { pragmas, schema, rows }) {
  writeFileSync(path, '', { mode: 0o600, flag: 'wx' });
  const db = new DatabaseSync(path);
  try {
    PRAGMAS.forEach((name, i) => db.exec(`PRAGMA ${name} = ${Number(pragmas[i])}`));
    db.exec('BEGIN');
    schema.filter(isTable).forEach((sql) => db.exec(sql));
    for (const [name, all] of Object.entries(rows)) for (const row of all) db.prepare(`INSERT INTO "${name}" VALUES (${row.map(() => '?').join()})`).run(...row.map(toSql));
    schema.filter((sql) => !isTable(sql)).forEach((sql) => db.exec(sql));
    db.exec('COMMIT');
  } finally { db.close(); }
}

// What a closed seller host leaves behind but for what names its own process: its lock and the holders of its files.
const OWN_PROCESS = /^(?:holders|seller-state\.lock)/;
/** The files under `directory` of a closed seller host as plain JSON, a database as its rows. */
export const readFiles = (directory) => Object.fromEntries(readdirSync(directory, { withFileTypes: true }).filter(({ name }) => !OWN_PROCESS.test(name)).map((entry) => {
  const path = join(directory, entry.name);
  return [entry.name, entry.isDirectory() ? { files: readFiles(path) } : entry.name.endsWith('.sqlite') ? readRows(path) : readFileSync(path, 'utf8')];
}));

/** Writes what `readFiles` returned as the new directory `directory`. */
export function writeFiles(directory, files) {
  mkdirSync(directory, { mode: 0o700 });
  for (const [name, content] of Object.entries(files)) {
    const path = join(directory, name);
    if (typeof content === 'string') writeFileSync(path, content, { mode: 0o600 });
    else if (content.files) writeFiles(path, content.files);
    else writeRows(path, content);
  }
}

/**
 * The files, chain and seller of the released client's purchase in `state`, as `firstProgram` has them for a closed program:
 * `{ node, started, fixture, paths, options, purchase }`. The paid purchase has the seller host that got its report, opened again.
 */
export async function releasedPurchase(t, state) {
  const { purchase, chain, seller, states } = JSON.parse(brotliDecompressSync(readFileSync(FIXTURE))), { nonces, transactions, database, journal } = states[state];
  t.mock.method(Date, 'now', () => NOW);
  const applied = chain.slice(0, transactions), node = sharedPurchaseNode({ initialState: { nonces, applied, hashes: applied.map(({ hash }) => hash) } });
  t.after(() => node.close());
  const paths = worldPaths(t), host = { listing: JSON.parse(database.rows.operations[0][9]).protocol.listing };
  writeRows(paths.dbPath, database);
  writeRows(paths.journalPath, journal);
  if (state === 'paid') {
    // The host keeps its files; the records it checked both parties with were kept beside it, by the kit.
    const admission = createSessionAdmissionFixture({ seller: { claim: '' }, buyer: { claim: '' }, now: () => NOW });
    admission.restore(seller.vetRecords);
    Object.assign(host, { dataDirectory: join(paths.directory, 'seller'), journalMode: 'open', sessionAdmission: admission.sessionAdmission });
    writeFiles(host.dataDirectory, seller.files);
  }
  const started = await node.startSellerHost(t, host);
  node.buyerJobs.set(purchase.jobId, purchase.address);
  return { node, started, fixture: completedWorldFixture(started, await completedWorldBuyer()), paths, options: {}, purchase };
}
