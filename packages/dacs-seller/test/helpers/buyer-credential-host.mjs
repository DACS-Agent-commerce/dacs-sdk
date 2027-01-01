import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { wireTwoSidedHost, bindSellerProvider } from '../../src/dacs/two-sided-host.mjs';
import { twoSidedParts } from '../../src/dacs/two-sided-parts.mjs';
import { createContextWorkRegistry } from '../../src/dacs/context-work-registry.mjs';
import { openPartyVetStore } from '../../src/devnet-demo/party-vet-store.mjs';
import { FIXTURE_PROFILE } from './wire-authority-fixture.mjs';
import { seller, buyer, genesisHash, savedBlock, jobId, record, time } from './seller-checks-world.mjs';
import { sellerWorld, mark } from './buyer-credential-world.mjs';

export function host(directory, options = {}) {
  const path = join(directory, 'vet.sqlite');
  const vetStore = openPartyVetStore({ path, mode: existsSync(path) ? 'open' : 'create' });
  const control = new AbortController(), work = createContextWorkRegistry(), context = {};
  const w = sellerWorld(directory, { ...options, bind({ state, store, db, item, ports, now, admission }) {
    bindSellerProvider(context, { chain: { genesisHash }, chosen: [], policyDigest: ports.policyDigest, vetStore,
      nodeSource: {}, recordProof: { finalResultFrom: 'not-active' }, provider: { bindCounterparty() {} }, readIdentity: async () => record([]) });
    const wire = wireTwoSidedHost({ context, db, store, dataDirectory: directory, seller, listing: item,
      profile: FIXTURE_PROFILE, admission, stopped: () => false, signal: control.signal, now,
      track: work.track, log: () => {}, inspectWireOperation: () => ({ state: 'none' }),
      agent: { holdsRecordedPayment: () => state.paid, retainsCommitmentWork: () => state.committed, retainsPaymentWork: () => state.paid },
    }, { ...twoSidedParts, signing: { shardSize: 4, commitLock: true, widePoolFrom: null }, stored: async () => false,
      catchUp: ({ save }) => save(savedBlock(100)),
      recoverSellerVetAtStartup: async () => ({ finished: Promise.resolve([]) }),
      // Use the real store. Only the SDK verdict is supplied here, with its normal synchronous callback order.
      createOwnRecord(_direction, { rows, mark: marker }) {
        return { saved: (_, id) => rows.read(id), async decide(check, save) {
          const { body, ...input } = check;
          const row = await rows.update(body.jobId, old => {
            if (old) return;
            save(input);
            marker.keep(body.jobId, mark(body));
            return { body, operationId: mark(body) };
          });
          return { ok: true, row };
        } };
      },
    });
    return { ...wire, stop() { control.abort(); work.stop(); vetStore.close(); } };
  } });
  if (!w.db.prepare('SELECT 1 FROM own_list').get()) w.wire.agent.ownList.add(buyer, time);
  async function check(id = jobId) {
    const decision = await w.begin(id);
    await w.route.directedVet.decide(decision, w.route.credentials.save);
    return decision.body.bundleHash;
  }
  const warm = async () => { await w.wire.recover(); await work.drain(); };
  return { ...w, check, warm, drain: work.drain };
}
