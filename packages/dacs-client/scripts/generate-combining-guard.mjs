// The browser modules must also work as standalone scripts.
import { readFileSync, writeFileSync } from 'node:fs';
import ts from 'typescript';

const read = name => readFileSync(new URL('../../../src/canonical/' + name + '.ts', import.meta.url), 'utf8');
const data = read('combiningData').replace('export const ranges: readonly [number, string][]', 'const ranges');
const source = read('combining').split('export function normalizeNfc')[0]
  .replace(/^import .*$/gm, '').replace('export function', 'function').replaceAll('new DacsError', 'new Error');
const check = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
const begin = '// Begin generated combining guard';
const end = '// End generated combining guard';
const block = [begin, data, check, end].join('\n');

for (const name of ['portal-intent/intent', 'portal/embedded-wallet/sdk-provider']) {
  const url = new URL('../src/public/' + name + '.mjs', import.meta.url);
  const text = readFileSync(url, 'utf8');
  const start = text.indexOf(begin);
  const stop = text.indexOf(end);
  if (start < 0 || stop < start) throw new Error('Missing combining guard markers');
  writeFileSync(url, text.slice(0, start) + block + text.slice(stop + end.length));
}
