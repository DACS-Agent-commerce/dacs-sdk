import { lstatSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import Database from 'better-sqlite3';
import { DACS_STANDARD_PIN, parseDemosAgentClaimReference, sameCanonicalClaimIdentity } from '@kynesyslabs/dacs';
import { MODULE_NAMES, PHASE1_MODULE_VERSIONS, PHASE1_PROFILE_REVISION, checkClaim } from '@kynesyslabs/dacs/ingress/v1';
import { readEvidence } from '@kynesyslabs/dacs/rig';
import { assertKitDataFormat } from '../dacs/kit-data-format.mjs';
import { OWN_LIST_TABLE, createOwnListStore } from '../dacs/own-list-store.mjs';
import { createSellerTransportStore, sellerStoreInternals } from '../dacs/seller-transport-auth.mjs';
import { KIT_TP1_VET_MODE } from '../host.mjs';
import { isPrivateDirectory } from '../private-directory.mjs';
import { readBoundSellerConfig } from './config.mjs';
import { usageError } from './usage-error.mjs';

const sameVersion = ({ pin }) => pin.base === DACS_STANDARD_PIN && pin.revision === PHASE1_PROFILE_REVISION &&
  MODULE_NAMES.every(name => pin.modules[name] === PHASE1_MODULE_VERSIONS[name]);
const refuse = code => { throw Object.assign(new Error(code), { code }); };

const removed = 'Removed. An unpaid purchase of this buyer ends at its next step. A paid one goes on.\n';

function checkDuplicate(entries, party) {
  if (entries?.some(entry => sameCanonicalClaimIdentity(entry.party, party) && sameVersion(entry))) refuse('buyer_already_listed');
}

// Check without holding a transaction over the prompt. The write checks the current list again.
function beforePrompt(path, party) {
  const db = new Database(path, { readonly: true, fileMustExist: true, timeout: 1000 });
  try {
    if (db.prepare("SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name IN ('own_list', 'peer_meta')").pluck().get() !== 2) return;
    const config = db.prepare("SELECT value FROM peer_meta WHERE key = 'config'").get();
    if (config) {
      try { readEvidence(JSON.parse(config.value)); } catch { return; }
    }
    checkDuplicate(createOwnListStore({ db }).read(), party);
  } finally { db.close(); }
}

async function confirmBuyer(party, stdout) {
  const versions = MODULE_NAMES.map(name => `${name} ${PHASE1_MODULE_VERSIONS[name]}`).join(', ');
  stdout.write(`You are about to add ${party}, whole.\n`
    + 'Purchases work only between programs that run exactly the same version of the DACS Standard. '
    + `Yours runs ${DACS_STANDARD_PIN.slice(0, 8)}: ${versions}.\n`
    + "Add this buyer only if you know that it runs the same version. What it says about itself isn't enough.\n"
    + 'Type yes to add it: ');
  const lines = createInterface({ input: process.stdin, terminal: false });
  try {
    const answer = await lines[Symbol.asyncIterator]().next();
    if (answer.value !== 'yes') refuse('buyer_not_confirmed');
  } finally { lines.close(); }
}

function showList(entries, stdout) {
  if (!entries.length) {
    stdout.write(`Your list is empty. ${KIT_TP1_VET_MODE === 'counterparty' ? 'Nobody can buy from this seller yet.' : 'Ordinary purchases do not use this list.'}\n`);
  }
  for (const entry of entries) {
    const version = sameVersion(entry) ? 'same version' : 'made for another version: add it again';
    stdout.write(`${entry.party} ${new Date(entry.addedAt).toJSON() ?? 'unknown'} ${version}\n`);
  }
}

export async function runBuyers({ dataDirectory, stdout, operands: [action, party, ...rest] }) {
  if (rest.length || !(action === 'list' ? party === undefined : ['add', 'remove'].includes(action) && party !== undefined)) {
    throw usageError('buyers takes list, add <account claim> or remove <account claim>');
  }
  if (action !== 'list' && (!checkClaim(party).ok || parseDemosAgentClaimReference(party)?.canonicalIdentity !== party)) {
    refuse('buyer_claim_invalid');
  }
  const { commitOnSignature } = await readBoundSellerConfig(dataDirectory);
  const directory = join(dataDirectory, 'transport');
  const path = join(directory, 'transport.sqlite');
  let transport;
  try {
    if (action === 'add' && process.stdin.isTTY !== true) refuse('terminal_required');
    const parent = lstatSync(directory, { throwIfNoEntry: false });
    const file = parent && isPrivateDirectory(directory) ? lstatSync(path, { throwIfNoEntry: false }) : null;
    if (action === 'add') {
      if (file?.isFile() && file.uid === process.getuid?.() && (file.mode & 0o077) === 0) beforePrompt(path, party);
      await confirmBuyer(party, stdout);
      // `start` refuses a transport/ without the format marker, so a new directory gets the marker first, as in `start`.
      if (!parent) await assertKitDataFormat(dataDirectory, undefined, commitOnSignature);
      mkdirSync(directory, { recursive: true, mode: 0o700 });
    } else if (!parent || file === undefined) {
      if (action === 'list') showList([], stdout);
      else stdout.write(removed);
      return;
    }
    transport = createSellerTransportStore({ path });
    const { db, transaction } = sellerStoreInternals(transport);
    const list = createOwnListStore({ db });
    const entries = transaction(() => {
      db.exec(OWN_LIST_TABLE);
      if (action === 'remove') return list.remove(party);
      const current = list.read();
      if (!current) refuse('seller_store_unavailable');
      if (action === 'list') return current;
      checkDuplicate(current, party);
      list.add(party, Date.now());
    });
    if (action === 'list') showList(entries, stdout);
    if (action === 'remove') stdout.write(removed);
  } catch (error) {
    if (error.code === 'SQLITE_BUSY' || error.code === 'SQLITE_LOCKED') refuse('seller_store_busy');
    throw error;
  } finally { transport?.close(); }
}
