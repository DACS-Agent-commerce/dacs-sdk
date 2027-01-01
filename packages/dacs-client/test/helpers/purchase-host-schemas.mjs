// From packages/dacs-client run node test/helpers/purchase-host-schemas.mjs /path/to/dacs-plugin
// to refresh both fixtures and print the buyer-start fingerprints. No plugin install or app startup.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { runInNewContext } from 'node:vm';
import { PURCHASE_STATE_SCHEMA } from '../../src/purchase-state-schema.mjs';

export const revision = 'c6f0ca7f6fcdf0767b51faedc0c70cd5719089d1';
const fixture = host => new URL('../fixtures/purchase-' + host + '.sql', import.meta.url);
export const schema = host => readFileSync(fixture(host), 'utf8');

export function extractSchemas(plugin) {
  const source = file => execFileSync('git', ['show', revision + ':' + file], { cwd: plugin, encoding: 'utf8' });
  const relay = source('http-mcp/src/wallet/relay-record.mjs');
  const web = source('http-mcp/src/store/database.mjs');
  const desktop = source('stdio-mcp/buyer/src/purchase-store.mjs');
  // Evaluate only the pinned declarations that build the SQL, including the generated triggers.
  const constants = relay.match(/^export const AUTH_(?:LIMIT|RETENTION_MS) = \d+;/gm).join('\n').replaceAll('export ', '');
  const tables = web.match(/const NATIVE_PROFILE =[\s\S]*?(?=class PurchaseStateSchemaError)/)[0];
  const triggers = web.match(/const NOW_MS =[\s\S]*?(?=function connect\()/)[0];
  const host = desktop.match(/const HOST_TABLES =[\s\S]*?(?=const openHandles)/)[0];
  return {
    web: runInNewContext([constants, tables, triggers, 'PLUGIN_SCHEMA'].join('\n')).join(';\n') + ';\n',
    desktop: runInNewContext(host + 'HOST_TABLES').trim() + '\n',
  };
}

if (import.meta.main) {
  for (const [host, sql] of Object.entries(extractSchemas(process.argv[2]))) {
    const db = new DatabaseSync(':memory:');
    db.exec(PURCHASE_STATE_SCHEMA);
    const names = () => db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name);
    const existing = new Set([...names(), 'meta', 'wallets', 'agents', 'oidc_models', 'used_link_nonces', 'secrets']);
    db.exec(sql);
    writeFileSync(fixture(host), sql);
    for (const name of names().filter(name => !existing.has(name))) {
      const objects = db.prepare('SELECT type, name, sql FROM sqlite_schema WHERE tbl_name = ? ORDER BY type, name').all(name);
      const digest = createHash('sha256').update(JSON.stringify(objects)).digest('hex');
      console.log(`  ${name}: '${digest}',`);
    }
    db.close();
  }
}
