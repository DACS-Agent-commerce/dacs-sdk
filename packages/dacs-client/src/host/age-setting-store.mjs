// Per-account credential check age setting stored in SQLite.
import { readAgeSetting } from '@kynesyslabs/dacs';

export const AGE_SETTING_TABLE = `CREATE TABLE IF NOT EXISTS credential_ages (account_id TEXT PRIMARY KEY,
  setting TEXT NOT NULL CHECK (length(CAST(setting AS BLOB)) <= 256), changed_at INTEGER NOT NULL)`;

/** One person's age setting. `read()` gives what is saved, unjudged, or undefined when this person never chose.
 *  `save(value, now)` judges it with `readAgeSetting` first and answers its Result; a refused value writes nothing. */
export function createAgeSettingStore({ db, accountId }) {
  if (!db || typeof db.prepare !== 'function') {
    throw new TypeError('db must provide prepare()');
  }
  if (typeof accountId !== 'string' || accountId.length === 0) {
    throw new TypeError('accountId must be a non-empty string');
  }

  const selectSetting = db.prepare('SELECT setting FROM credential_ages WHERE account_id = ?');
  const upsertSetting = db.prepare(
    'INSERT INTO credential_ages (account_id, setting, changed_at) VALUES (?, ?, ?) '
    + 'ON CONFLICT(account_id) DO UPDATE SET setting = excluded.setting, changed_at = excluded.changed_at',
  );

  function read() {
    const row = selectSetting.get(accountId);
    if (row === undefined) return undefined;
    const raw = row.setting;
    if (typeof raw !== 'string') return raw;
    try {
      const parsed = JSON.parse(raw);
      if (
        parsed === null ||
        typeof parsed !== 'object' ||
        Array.isArray(parsed) ||
        !Object.prototype.hasOwnProperty.call(parsed, 'all')
      ) {
        return raw;
      }
      const judged = readAgeSetting(parsed);
      if (!judged.ok || JSON.stringify(judged.value) !== raw) {
        return raw;
      }
      return judged.value;
    } catch {
      // Hand back damaged text unchanged so readAgeSetting refuses it instead of defaulting.
      return raw;
    }
  }

  function save(value, now) {
    const judged = readAgeSetting(value);
    if (!judged.ok) return judged;
    if (typeof now !== 'number' || !Number.isSafeInteger(now) || Object.is(now, -0) || now < 0) {
      throw new TypeError('now must be a non-negative safe integer');
    }
    upsertSetting.run(accountId, JSON.stringify(judged.value), now);
    return judged;
  }

  return Object.freeze({ read, save });
}
