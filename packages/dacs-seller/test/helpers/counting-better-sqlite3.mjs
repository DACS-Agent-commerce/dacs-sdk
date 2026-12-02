// better-sqlite3 with its constructor counted. count-database-opens.mjs routes every later `import 'better-sqlite3'` here.
import { createRequire } from 'node:module';

const Real = createRequire(import.meta.url)('better-sqlite3');
/** One entry per `new Database(...)` in this process: the path and whether it was opened read-only. */
export const databaseOpens = [];
export default new Proxy(Real, {
  construct(target, args) {
    databaseOpens.push({ path: String(args[0]), readonly: args[1]?.readonly === true });
    return Reflect.construct(target, args, target);
  },
});
