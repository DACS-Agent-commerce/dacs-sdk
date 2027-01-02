// Offline publication uses the same checked relay as the enabled parser cases.
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
export * from '@kynesyslabs/dacs/wire';

const relay = { origin: 'wss://relay.example.invalid', nodeKey: 'ab'.repeat(32), l2psUid: 'dacs-p2-testnet' };
export const installedRelays = [{ chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, chainId: 1, relay }];
export const negotiation = { relay, maxOpenTalks: 4, maxOpenPerBuyer: 2, settings: { answerMode: 'ask' } };
