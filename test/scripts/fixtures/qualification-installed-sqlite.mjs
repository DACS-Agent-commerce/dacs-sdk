import { statSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// Release preparation installs without build scripts. Keep the fixture seller's
// locks and journals on disk using the SQLite engine bundled with Node.
export default class SellerDatabase extends DatabaseSync {
  constructor(path, { readonly = false, fileMustExist = false } = {}) {
    if (fileMustExist) statSync(path);
    super(path, { readOnly: readonly });
  }

  get inTransaction() { return this.isTransaction; }

  pragma(source, { simple = false } = {}) {
    const statement = this.prepare("PRAGMA " + source);
    return simple ? statement.pluck().get() : statement.all();
  }

  prepare(sql) {
    const statement = super.prepare(sql);
    const first = row => row && Object.values(row)[0];
    statement.pluck = () => ({ get: (...args) => first(statement.get(...args)), all: (...args) => statement.all(...args).map(first) });
    return statement;
  }

  transaction(write) {
    return { immediate: () => {
      this.exec("BEGIN IMMEDIATE");
      try {
        const result = write();
        this.exec("COMMIT");
        return result;
      } catch (error) {
        if (this.isTransaction) this.exec("ROLLBACK");
        throw error;
      }
    } };
  }
}

export async function loadPurchaseWorld() {
  const seller = new URL("../../../packages/dacs-seller/", import.meta.url).href;
  const hook = registerHooks({ resolve(specifier, context, next) {
    if (specifier === "better-sqlite3" && context.parentURL?.startsWith(seller)) {
      return { url: import.meta.url, shortCircuit: true };
    }
    return next(specifier, context);
  } });
  try { return await import("./qualification-installed-purchase-world.mjs"); }
  finally { hook.deregister(); }
}

export function readPurchases(store, sql) {
  const db = new DatabaseSync(join(store, "purchases.sqlite"), { readOnly: true });
  try { return db.prepare(sql).all(); } finally { db.close(); }
}
