// The kit's one private-directory rule, shared by the host and seller key custody, and the creator `init`, the approval channel
// and `approvals abort` make their private directories with.
import { lstatSync, realpathSync } from 'node:fs';
import { chmod, lstat, mkdir, realpath } from 'node:fs/promises';
import { dirname, isAbsolute } from 'node:path';

const PRIVATE_DIRECTORY_MODE = 0o700;
const GROUP_AND_OTHER_BITS = 0o077;

/**
 * True only for an existing directory (not a symbolic link) owned by this user
 * with mode exactly 0700, whose given path is its own canonical real path.
 * Any failure to inspect it answers false.
 */
export function isPrivateDirectory(path) {
  try {
    const stat = lstatSync(path);
    return stat.isDirectory() && !stat.isSymbolicLink() && (stat.mode & 0o777) === 0o700 && stat.uid === process.getuid?.() && realpathSync(path) === path;
  } catch {
    return false;
  }
}

const refusal = (code, detail, cause) => Object.assign(new Error(detail === undefined ? code : `${code}{${detail}}`, { cause }), { code, detail });
const unavailable = (cause) => refusal('seller_data_directory_unavailable', undefined, cause);

async function lstatOrNull(path) {
  try { return await lstat(path); } catch (cause) {
    if (cause.code === 'ENOENT') return null;
    throw unavailable(cause);
  }
}

// An owner without full access leaves group and other with none: the mode of a creator stopped before its chmod.
const lacksOwnerAccess = (stat) => stat.isDirectory() && stat.uid === process.getuid?.() && (stat.mode & GROUP_AND_OTHER_BITS) === 0 && (stat.mode & PRIVATE_DIRECTORY_MODE) !== PRIVATE_DIRECTORY_MODE;

async function assertPrivateDirectory(path) {
  if (isPrivateDirectory(path)) return;
  const stat = await lstatOrNull(path);
  throw refusal('data_directory_unsafe', stat !== null && lacksOwnerAccess(stat) ? 'owner-permissions' : 'not-private');
}

async function assertParentExists(parent) {
  let real;
  try { real = await realpath(parent); } catch (cause) {
    throw cause.code === 'ENOENT' ? refusal('data_directory_parent_missing', undefined, cause) : unavailable(cause);
  }
  if (real !== parent) throw refusal('data_directory_unsafe', 'not-canonical');
}

// Only the directory this run creates is ever chmod-ed. EEXIST means a concurrent creator made it: validate it like any existing one.
/**
 * Creates `path` private (0700), or checks that an existing one is; its parent must exist and be canonical. It does not sync the
 * parent. Throws data_directory_unsafe (detail not-canonical, not-private or owner-permissions), data_directory_parent_missing, or
 * seller_data_directory_unavailable with the filesystem error as `cause`.
 */
export async function createPrivateDirectory(path) {
  if (!isAbsolute(path)) throw refusal('data_directory_unsafe', 'not-canonical');
  if (await lstatOrNull(path) !== null) return assertPrivateDirectory(path);
  await assertParentExists(dirname(path));
  try { await mkdir(path, PRIVATE_DIRECTORY_MODE); } catch (cause) {
    if (cause.code === 'EEXIST') return assertPrivateDirectory(path);
    throw unavailable(cause);
  }
  try { await chmod(path, PRIVATE_DIRECTORY_MODE); } catch (cause) { throw unavailable(cause); }
}
