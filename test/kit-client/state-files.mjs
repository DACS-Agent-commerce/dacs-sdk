// What a folder holds, for tests that show a refusal or a read left it alone.
import { createHash } from 'node:crypto';
import { readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

/** Resolves every path below `dir` with its mode, change time and the hash of its bytes, or `folder` for a folder. */
export async function filesOf(dir) {
  const files = {};
  for (const name of (await readdir(dir, { recursive: true })).sort()) {
    const path = join(dir, name), info = await stat(path);
    files[name] = info.isDirectory() ? 'folder' : [info.mode, info.mtimeMs, createHash('sha256').update(await readFile(path)).digest('hex')].join(' ');
  }
  return files;
}
