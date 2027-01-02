// Values for the same-text comparison. One seed and one index always build the same value, in the same way.
// Only code points that have been assigned for many years are used, so the text does not depend on the host's Unicode version.
import vm from 'node:vm';

export const SEED = 20270101;
const realm = vm.createContext({});
const fromRealm = vm.runInContext('(json => JSON.parse(json))', realm);

function random(seed, index) {
  let state = (Math.imul(seed ^ 0x9e3779b9, 0x85ebca6b) + Math.imul(index + 1, 0xc2b2ae35)) >>> 0;
  return (limit) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) % limit;
  };
}

const LETTERS = 'abcXYZ019 _-."\\/';
const LATIN = ['\u00e9', 'e\u0301', '\u212b', '\u00c5', '\u1e9b\u0323', '\ufb01', '\u00df', '\u0130'];
const WIDE = ['\u4e2d', '\uac00', '\u1100\u1161\u11a8', '\u05d0', '\u0627\u0655', '\u{1f600}', '\u{1d11e}', '\u{10400}', '\u2028', '\u2029', '\ufeff', '\ufffd'];
const MARKS = ['\u0301', '\u0323', '\u0308', '\u0345', '\u05b0', '\u0651', '\u093c', '\u3099', '\u{1d165}'];
const SURROGATES = ['\ud800', '\udbff', '\udc00', '\udfff', '\udc00\ud800'];

const pick = (next, list) => list[next(list.length)];
const words = (next, list, most = 6) => Array.from({ length: next(most + 1) }, () => pick(next, list)).join('');
const plain = (next) => words(next, [...LETTERS], 8);
const scalar = (next) => pick(next, [plain(next), next(1000), -next(1000), next(1000) / 8, true, false, null, words(next, LATIN, 3)]);

function tree(next, depth = 2, leaf = scalar) {
  const shape = depth ? next(4) : 0;
  if (shape < 2) return leaf(next);
  if (shape === 2) return Array.from({ length: next(4) }, () => tree(next, depth - 1, leaf));
  return Object.fromEntries(Array.from({ length: next(4) }, (_, i) => [plain(next) + i, tree(next, depth - 1, leaf)]));
}

// Put the value somewhere in an ordinary document.
const inside = (next, value) => pick(next, [() => value, () => [tree(next, 1), value], () => ({ b: value, a: tree(next, 1) }),
  () => ({ a: { z: [value] }, 'e\u0301': 1 })])();

const text = (list) => (next) => {
  const value = plain(next) + words(next, list, 5) + plain(next) + pick(next, list);
  return inside(next, next(3) ? value : { [value]: plain(next) });
};

function nested(next) {
  // Counted from the outermost container: 127, 128 or 129 levels.
  const levels = 127 + next(3);
  let value = scalar(next);
  for (let i = 0; i < levels; i++) value = next(2) ? [value] : { k: value };
  return value;
}

function watched(next, log, value) {
  const note = (name) => (...args) => {
    log.push(name + ' ' + (typeof args[1] === 'symbol' ? args[1].toString() : typeof args[1] === 'string' ? args[1] : ''));
    return Reflect[name](...args);
  };
  return new Proxy(value, Object.fromEntries(
    ['get', 'has', 'ownKeys', 'getOwnPropertyDescriptor', 'getPrototypeOf', 'isExtensible'].map(name => [name, note(name)])));
}

export const KINDS = {
  'plain documents': next => tree(next, 3),
  unicode: text([...LATIN, ...WIDE]),
  'lone surrogates': text(SURROGATES),
  'combining marks': next => inside(next, plain(next) + 'a' + Array.from({ length: 1 + next(40) }, () => pick(next, MARKS)).join('')),
  'control characters': next => text(Array.from({ length: 32 }, (_, i) => String.fromCharCode(i)))(next),
  'code point 0x7f': text(['\u007f', '\u0080', '\u009f']),
  // U+E000 to U+FFFF sort after a surrogate pair by code unit and before it by code point.
  'keys in code unit order': next => inside(next, Object.fromEntries(Array.from({ length: 2 + next(5) }, () =>
    [pick(next, ['\uff61', '\ue000', '\ufffd', '\u{1f600}', '\u{10000}', '\u{10ffff}', 'z', 'Z', '', '10', '9']) + plain(next), next(9)]))),
  'keys that meet after NFC': next => inside(next, { '\u00e9': 1, ['e' + (next(2) ? '\u0301' : '\u0300')]: 2, [plain(next)]: 3 }),
  'depth 127 to 129': nested,
  cycles: next => {
    const value = { a: tree(next, 1), list: [1] };
    if (next(2)) value.list.push(value); else value.self = { value };
    return inside(next, value);
  },
  'shared values': next => { const same = tree(next, 2); return { a: same, b: [same, same] }; },
  holes: next => {
    const list = [1, , plain(next)]; // eslint-disable-line no-sparse-arrays
    if (next(2)) list.length += 2;
    if (!next(4)) list.named = 1;
    return inside(next, list);
  },
  getters: (next, log) => {
    const value = { a: 1 };
    Object.defineProperty(value, 'b' + next(3), { enumerable: next(4) > 0, configurable: true,
      get() { log.push('getter ' + next(1)); return next(3) ? plain(next) : log.length; } });
    if (next(2)) value.c = tree(next, 1);
    return inside(next, value);
  },
  symbols: next => inside(next, next(2) ? { a: 1, [Symbol('s')]: 2 } : Object.assign([1], { [Symbol.iterator]: undefined, v: Symbol('v') })),
  proxies: (next, log) => inside(next, watched(next, log, pick(next, [{ a: plain(next), b: 2 }, [1, plain(next)], { a: { b: 1 } }, {}, []]))),
  'other realm': next => {
    const value = fromRealm(JSON.stringify(tree(next, 2)));
    return inside(next, next(4) ? { v: value } : vm.runInContext('new Map([[1, 2]])', realm));
  },
  'null prototype': next => inside(next, Object.assign(Object.create(null), { b: plain(next), a: tree(next, 1) })),
  'numbers and other types': next => inside(next, pick(next, [NaN, Infinity, -0, 1e21, 1e-7, 5e-324, 2 ** 53, 2 ** 53 - 1, 0.1 + 0.2, 10n,
    undefined, () => 1, new Date(0), new Map(), new Uint8Array(2), /x/, new String('s'), new (class Named { a = 1; })(), { u: undefined }])),
  'read-only fields': next => {
    const value = { a: plain(next), b: [1] };
    return inside(next, next(2) ? Object.freeze(value) : Object.defineProperty(value, 'hidden', { value: 1, enumerable: next(2) > 0 }));
  },
};
export const KIND_NAMES = Object.keys(KINDS);

/** The value of one index, with the list that its proxies and getters write their reads into. */
export function buildValue(seed, index) {
  const kind = KIND_NAMES[index % KIND_NAMES.length];
  const reads = [];
  return { kind, value: KINDS[kind](random(seed, index), reads), reads };
}

function shape(value, out = []) {
  if (value === null || typeof value !== 'object') {
    out.push(typeof value, typeof value === 'string' ? JSON.stringify(value) : Object.is(value, -0) ? '-0' : String(value));
  } else {
    const proto = Object.getPrototypeOf(value);
    out.push(Array.isArray(value) ? '[' : '{', proto === null ? 'null' : proto === Object.prototype || proto === Array.prototype ? 'own' : 'other',
      Object.isFrozen(value) ? 'frozen' : 'open');
    for (const key of Reflect.ownKeys(value)) {
      const field = Object.getOwnPropertyDescriptor(value, key);
      out.push(String(key), [field.enumerable, field.writable, field.configurable].join());
      if ('value' in field) shape(field.value, out);
    }
    out.push(']');
  }
  return out;
}

const failure = (error) => ['threw', error?.name, error?.code, error?.message, error?.cause?.code, error?.cause?.message].map(String).join('|');

/** Each call gets a fresh value from `make`. The answer holds the text or the error, and the reads. */
export function answers(library, make) {
  const calls = {
    canonicalize: value => library.canonicalize(value),
    snapshot: value => shape(library.snapshotCanonicalJson(value, 'value')).join(' '),
    config: value => shape(library.snapshotCanonicalJsonConfig(value, 'value')).join(' '),
    read: value => shape(library.snapshotCanonicalJsonRead(value, 'value')).join(' '),
    wire: value => shape(library.snapshotWireJsonRead(value, 'value')).join(' '),
    object: value => shape(library.snapshotCanonicalJsonObject(value, 'value')).join(' '),
    newText: value => String(library.assertNewText(value)),
  };
  return Object.entries(calls).map(([name, call]) => {
    const { value, reads = [] } = make();
    let result;
    try { result = call(value); } catch (error) { result = failure(error); }
    return name + '\n' + result + '\n' + reads.join(',');
  });
}
