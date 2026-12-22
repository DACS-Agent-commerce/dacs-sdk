// Unshipped `--import` preload for a `dacs-seller` child: any open or read of a path under the directory after `--data-dir`
// in the child's arguments throws an error coded TEST_data_directory_opened, which the dispatcher reports as
// seller_diagnostic_unknown. A child that reports its own refusal code therefore opened nothing there first.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { resolve } from 'node:path';

const directory = process.argv[process.argv.indexOf('--data-dir') + 1];
const inside = (path) => typeof path === 'string' && resolve(path).startsWith(directory);
for (const [target, names] of [[fs, ['open', 'openSync', 'readFile', 'readFileSync', 'createReadStream']], [fsp, ['open', 'readFile']]]) {
  for (const name of names) {
    const original = target[name];
    target[name] = (path, ...rest) => {
      if (inside(path)) throw Object.assign(new Error(`TEST ${path} was opened`), { code: 'TEST_data_directory_opened' });
      return original(path, ...rest);
    };
  }
}
syncBuiltinESMExports();
