// Finds the transaction that made a storage program in its writer's own storage history, for a program read that names none.

// Rows asked for in one page, newest first, and the most pages read.
const PAGE_ROWS = 50;
const MAX_PAGES = 40;
/** Byte cap on one page of storage history: PAGE_ROWS storage writes of the largest signed CREATE fit. */
export const STORAGE_HISTORY_PAGE_BYTES = 4 * 1024 * 1024;
const HASH = /^[0-9a-f]{64}$/;
const ADDRESS = /^0x[0-9a-f]{64}$/;
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// True when the confirmed row wrote to `nativeAddress`, false for a failed row or another program, null for a malformed row.
// With `sender`, also false for any row of another valid address, whatever else it holds, and null for a row without its sender.
function touchesProgram(row, nativeAddress, sender) {
  const from = sender !== undefined && typeof row?.content?.from === 'string' ? row.content.from.toLowerCase() : '';
  if (ADDRESS.test(from) && from !== sender) return false;
  if (!object(row) || typeof row.hash !== 'string' || !HASH.test(row.hash)) return null;
  if (row.status === 'failed') return false;
  const { content } = row;
  if (row.status !== 'confirmed' || !object(content) || content.type !== 'storageProgram' || (sender !== undefined && content.from !== sender)) return null;
  const operation = Array.isArray(content.data) ? content.data[1] : undefined;
  if (content.to !== nativeAddress && operation?.storageAddress !== nativeAddress) return false;
  return content.to === operation?.storageAddress && typeof operation.operation === 'string' ? true : null;
}

/**
 * Resolves the hash of the CREATE that made the program at `nativeAddress`, from its writer's storage history.
 * `readRows({ start, limit })` resolves one page of that history, newest first. The history is read to its end, at most
 * PAGE_ROWS * MAX_PAGES rows, and its newest row must be the same afterwards. Exactly one confirmed row may write to the
 * program, and it must be the CREATE. The hash is only a pointer: the caller authenticates the transaction it names.
 * Otherwise calls `reject('indeterminate', message)`, which throws: the history is malformed, incomplete, over the bound,
 * changed during the read, without the program or with any other or further write to it. No row is authenticated here, so
 * none of them says that the program itself is invalid.
 *
 * With `sender`, the program's writer, rows of other valid addresses are skipped, a short page is not the end, and the search
 * stops after the page of the first write to the program, which must hold only the CREATE, or at an empty page. Nothing older can
 * touch the program: its address is made from the CREATE's wallet number. The caller's deadline is then the only bound.
 */
export async function findStorageCreateHash({ readRows, nativeAddress, sender, reject }) {
  const writes = [];
  let newest, start = 0, more = true;
  const page = async (options) => {
    const rows = await readRows(options);
    if (!Array.isArray(rows) || rows.length > options.limit) reject('indeterminate', 'malformed storage history');
    return rows;
  };
  for (let count = 0; more && (sender !== undefined || count < MAX_PAGES); count += 1) {
    const rows = await page({ start, limit: PAGE_ROWS });
    for (const row of rows) {
      const touches = touchesProgram(row, nativeAddress, sender);
      if (touches === null) reject('indeterminate', 'malformed storage history');
      if (touches) writes.push(row);
    }
    newest ??= rows[0]?.hash;
    start += rows.length;
    more = sender === undefined ? rows.length === PAGE_ROWS : rows.length > 0 && writes.length === 0;
  }
  if (sender === undefined && (await page({ start, limit: 1 })).length > 0) {
    if (start === PAGE_ROWS * MAX_PAGES) reject('indeterminate', `the storage history is over ${start} rows`);
    reject('indeterminate', 'incomplete storage history page');
  }
  if (sender === undefined && (await page({ start: 0, limit: 1 }))[0]?.hash !== newest) reject('indeterminate', 'the storage history changed while it was read');
  if (writes.length === 0) reject('indeterminate', 'the storage history does not hold the creating transaction');
  if (writes.length > 1 || writes[0].content.data[1].operation !== 'CREATE_STORAGE_PROGRAM') reject('indeterminate', 'the storage history holds another write to the program');
  return writes[0].hash;
}
