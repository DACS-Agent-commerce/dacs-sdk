/** The two texts a store may hold as the mark of the profile with this hash; a new store gets the first. */
export const acceptedMarks = (hash) => [`{"kind":"rig","hash":"${hash}"}`, `{"hash":"${hash}","kind":"rig"}`];

/** Texts no store accepts under the profile with this hash, each with what is wrong with it. */
export const refusedMarks = (hash) => {
  const [first, second] = acceptedMarks(hash);
  return [
    ['another hash', acceptedMarks('0'.repeat(64))[0]],
    ['another hash, other order', acceptedMarks('0'.repeat(64))[1]],
    ['the hash in capitals', acceptedMarks(hash.toUpperCase())[0]],
    ['another kind', `{"kind":"other","hash":"${hash}"}`],
    ['another kind, other order', `{"hash":"${hash}","kind":"other"}`],
    ['no kind', `{"hash":"${hash}"}`],
    ['no hash', '{"kind":"rig"}'],
    ['an extra member', `{"kind":"rig","hash":"${hash}","extra":1}`],
    ['an extra member, other order', `{"hash":"${hash}","kind":"rig","extra":1}`],
    ['the kind named twice', `{"kind":"rig","kind":"rig","hash":"${hash}"}`],
    ['the hash named twice', `{"kind":"rig","hash":"${hash}","hash":"${hash}"}`],
    ['a space between members', `{"kind":"rig", "hash":"${hash}"}`],
    ['a line end after the text', `${second}\n`],
    ['an escaped letter', `{"kind":"\\u0072ig","hash":"${hash}"}`],
    ['cut off text', first.slice(0, -1)],
    ['only the hash', hash],
    ['no text', ''],
  ];
};
