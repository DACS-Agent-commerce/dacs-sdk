// Counts every database the process opens, at the better-sqlite3 constructor. Start the process with `--import` of this file, so it runs
// before the program's imports are resolved: from then on `import 'better-sqlite3'` reaches a constructor that records each open.
import { registerHooks } from 'node:module';
import { databaseOpens } from './counting-better-sqlite3.mjs';

const counting = new URL('./counting-better-sqlite3.mjs', import.meta.url).href;
registerHooks({ resolve: (specifier, context, nextResolve) => (specifier === 'better-sqlite3' ? { url: counting, shortCircuit: true } : nextResolve(specifier, context)) });

export { databaseOpens };
