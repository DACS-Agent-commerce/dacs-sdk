// Counts every SQLite database the process opens, through better-sqlite3 or node:sqlite. Start the process with `--import` of this
// file, so it runs before the program's imports are resolved: from then on `import 'better-sqlite3'` and `node:sqlite` (ESM or
// require) reach constructors that record each open.
import { createRequire, registerHooks } from 'node:module';
import { databaseOpens } from './counting-better-sqlite3.mjs';

const counting = new URL('./counting-better-sqlite3.mjs', import.meta.url).href;
registerHooks({ resolve: (specifier, context, nextResolve) => (specifier === 'better-sqlite3' ? { url: counting, shortCircuit: true } : nextResolve(specifier, context)) });

// Install once, before a consumer saves the constructor or an ESM import binds it. This keeps counting
// independent of whether a resolve hook sees require('node:sqlite').
const sqlite = createRequire(import.meta.url)('node:sqlite');
sqlite.DatabaseSync = class DatabaseSync extends sqlite.DatabaseSync {
  #entry;

  constructor(...args) {
    super(...args);
    this.#entry = { path: String(args[0]), readonly: args[1]?.readOnly === true };
    if (this.isOpen) databaseOpens.push(this.#entry);
  }

  open(...args) {
    const result = super.open(...args);
    databaseOpens.push(this.#entry);
    return result;
  }
};

export { databaseOpens };
