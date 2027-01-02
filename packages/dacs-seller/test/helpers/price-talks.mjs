// The source keeps price talks off: `phaseOneWire` is false there. Only this process's copy in memory has it on. No check is replaced.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

const revision = new URL('../../../../dist/wire/revision.js', import.meta.url).href;
const relays = new URL('../../../../dist/wire/talkRelay.js', import.meta.url).href;
const NO_RELAY = 'export const installedRelays = deepFreeze([]);';

/** The made-up relay of `usePriceTalks({ relay: true })`. Its name leads nowhere. */
export const relay = { origin: 'wss://relay.example.invalid', nodeKey: 'ab'.repeat(32), l2psUid: 'dacs-p2-testnet' };
/** The `negotiation` group of a seller.json for that relay. */
export const negotiation = { relay, maxOpenTalks: 3, maxOpenPerBuyer: 2, settings: { answerMode: 'ask' } };

/** Call this at the top of a talk test, before the SDK or the seller is loaded. `relay` also installs the made-up relay, which the source leaves out. */
export function usePriceTalks({ relay: installed = false } = {}) {
  registerHooks({ load(url, context, next) {
    if (url === revision) return { format: 'module', source: 'export const phaseOneWire = true;', shortCircuit: true };
    const result = next(url, context);
    if (!installed || url !== relays) return result;
    const source = Buffer.from(result.source).toString();
    assert.ok(source.includes(NO_RELAY), 'the source installs no relay');
    return { ...result, source: source.replace(NO_RELAY, 'export const installedRelays = deepFreeze([{ chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, chainId: 1, relay: '
      + JSON.stringify(relay) + ' }]);') };
  } });
}
