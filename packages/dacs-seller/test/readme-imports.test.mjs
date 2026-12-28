import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const packageUrl = new URL('../', import.meta.url);
const readme = readFileSync(new URL('README.md', packageUrl), 'utf8');
const PACKAGE = '@kynesyslabs/dacs-seller';

const namesIn = (list) => [...list.matchAll(/[A-Za-z_$][\w$]*/g)].map((match) => match[0]);
// The package exports only its root (src/index.mjs), package.json and PROFILE.json, so a code sample imports the root.
// A `node:` specifier names a built-in module and is imported as it is.
function moduleFor(specifier) {
  if (specifier.startsWith('node:')) return specifier;
  assert.equal(specifier, PACKAGE, `${specifier} must be the package root`);
  return new URL('src/index.mjs', packageUrl);
}

test('every import in the README names an export of the package root', async () => {
  const imports = [...readme.matchAll(/^import \{([^}]*)\} from '([^']+)';$/gm)];
  assert.ok(imports.some(([, , specifier]) => specifier === PACKAGE), 'the README shows an import of the package root');
  assert.deepEqual(readme.match(/^import .*$/gm).filter((line) => !/^import \{[^}]*\} from '[^']+';$/.test(line)), [], 'every README import names its bindings');
  for (const [, list, specifier] of imports) {
    const exported = await import(moduleFor(specifier));
    for (const name of namesIn(list)) assert.ok(name in exported, `${specifier} does not export ${name}`);
  }
});

test('the README lists exactly the exports of the package root', async () => {
  const sentence = readme.match(/The package root exports ([^.]*)\./)?.[1];
  assert.ok(sentence, 'the README states what the root exports');
  const listed = [...sentence.matchAll(/`([^`]+)`/g)].map((match) => match[1]).sort();
  const exported = Object.keys(await import(new URL('src/index.mjs', packageUrl))).sort();
  assert.deepEqual(listed, exported);
});

test('the package root exports the context routes a host mounts', async () => {
  const exported = await import(new URL('src/index.mjs', packageUrl));
  for (const name of ['createSellerContextRoute', 'createWireSellerContextRoute']) assert.equal(typeof exported[name], 'function', `the root exports ${name}`);
});

test('the package root does not export createSellerAgent', async () => {
  assert.equal('createSellerAgent' in (await import(new URL('src/index.mjs', packageUrl))), false);
});

test('the README and ADMISSION.md name the context route and how a host mounts it', () => {
  const admission = readFileSync(new URL('ADMISSION.md', packageUrl), 'utf8');
  assert.match(readme, /`context` option of `createSellerHttpHandler\(agent, \{ wire, context \}\)`/);
  assert.match(admission, /passes a context route \(`createSellerContextRoute`\s+and `createWireSellerContextRoute`, root exports\) as the `context` of `createSellerHttpHandler`/);
});
