// The parent owns the directory and checks each saved fixture again in a fresh process.
import { writeSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { DACS_SELLER_SESSION_PATHS } from '@kynesyslabs/dacs/wire';
import { custodyWorld, jobOf, seller } from './delegated-custody-fixture.mjs';
import { fixtureListing } from '../fixtures/listings.mjs';
import { sellerCapabilityStore } from '../../src/dacs/seller-delegated-capabilities.mjs';
import { createDelegatedSessionRoutes } from '../../src/dacs/seller-delegated-sessions.mjs';
import { openCodes } from './request-place-rows.mjs';

const [dataDirectory, step] = process.argv.slice(2);
const { custody, close } = await custodyWorld({ after() {} }, { dataDirectory });
const { internals } = custody, { db, now } = internals;
const capabilityStore = sellerCapabilityStore(internals);
const jobId = jobOf(10_000);
const capability = createHash('sha256').update(jobId).digest('base64url');
const command = Buffer.from(JSON.stringify({ body: { jobId }, capability, delegation: { payload: { jobId } }, scope: { jobId } }));
const routes = createDelegatedSessionRoutes({ listing: fixtureListing(seller, { now: now() }), internals, now, maxStartsPerHour: 12, capabilityStore });
const changes = db.prepare('SELECT total_changes()').pluck();
const read = () => {
  const before = changes.get();
  const result = routes.jobOf(command, DACS_SELLER_SESSION_PATHS.commands);
  return [result?.stage ?? null, changes.get() - before];
};
const before = read();
if (step === 'open') openCodes(custody, 1);
if (step === 'signed') db.prepare('UPDATE seller_delegated_capabilities SET agreementHash = ? WHERE jobId = ?').run('a'.repeat(64), jobId);
if (step === 'ended') db.prepare('UPDATE seller_delegated_capabilities SET expiresAt = ? WHERE jobId = ?').run(now(), jobId);
writeSync(1, JSON.stringify([before, read()]));
if (step !== 'reopen') process.kill(process.pid, 'SIGKILL');
close();
