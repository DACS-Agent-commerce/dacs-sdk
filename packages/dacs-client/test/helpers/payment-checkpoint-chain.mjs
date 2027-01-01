import { createHash } from 'node:crypto';
import { nodeJcs } from '@kynesyslabs/dacs/evidence';
import { checkpoint } from './payment-proof-world.mjs';

export const chain = { genesisHash: 'b'.repeat(64) };
export const signing = { shardSize: 1, commitLock: true, widePoolFrom: 2880 };
export const txHash = 'a'.repeat(64);
export const target = 2882;
const first = '1'.repeat(64), second = '2'.repeat(64), third = '3'.repeat(64);
const hashOf = bytes => createHash('sha256').update(bytes).digest('hex');
const rows = (...ids) => ids.map(identity => ({ identity, stake: '1', status: '2', validAt: 0 }));
const validatorLists = [rows(first), rows(second, third), rows(second)];
const headers = new Map();

function add(content) {
  const contentBytes = JSON.stringify(content);
  const header = { number: content.number, hash: hashOf(contentBytes), contentBytes };
  headers.set(header.number, header);
  return header;
}

// At 2880 only the earlier peer lists identify the second validator in the new set.
const samples = [2160, 1440, 720].map(number => add({ number, peerlist: [second] }));
for (let number = 2876; number <= target; number++) {
  const validators = validatorLists[number < 2879 ? 0 : number === 2879 ? 1 : 2];
  const signer = number < 2880 ? first : second;
  const header = add({
    number, previousHash: headers.get(number - 1)?.hash ?? chain.genesisHash, timestamp: number,
    native_tables_hashes: { native_storage_programs: chain.genesisHash }, validator_set_hash: hashOf(nodeJcs(validators)),
    peerlist: [signer], ordered_transactions: number === target ? [txHash] : [],
  });
  header.round = 1;
  header.signedMessage = 'demos-precommit:' + number + ':1:' + header.hash;
  header.signatures = { [signer]: '01'.repeat(64) };
}

const pair = ({ number, hash }) => ({ height: number, hash });
export function saved(height) {
  const window = height < 2880 ? samples : [headers.get(2880), ...samples.slice(0, 2)];
  return checkpoint(height, headers.get(height).hash, window.map(pair));
}

export function walk(from, to) {
  const blocks = Array.from({ length: to - from + 1 }, (_, index) => headers.get(from + index));
  return { blocks, validatorLists, refreshBlocks: samples };
}

export const proof = { txHash, ...pair(headers.get(target)) };

// Only the isolated worker interprets the synthetic signatures.
export function fixtureVerifier(mock) {
  mock.method(crypto.subtle, 'importKey', (_, bytes) => Buffer.from(bytes).toString('hex'));
  mock.method(crypto.subtle, 'verify', (_, id, signature, message) => {
    const text = Buffer.from(message).toString();
    const header = headers.get(Number(text.split(':')[1]));
    return header?.signedMessage === text && header.signatures[id] === Buffer.from(signature).toString('hex');
  });
}
