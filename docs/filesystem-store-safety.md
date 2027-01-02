# Durable filesystem safety

Filesystem-backed DACS stores share one admission and publication boundary.
On POSIX hosts the boundary:

- walks every existing path component with `lstat` and rejects
  application-controlled symbolic links;
- requires the configured root and persisted files to be owned by the current
  user, permits only root-owned system ancestors, and rejects group/world
  writable components (except a root-owned sticky scratch ancestor). In a
  rootless container `/` can show an unmapped owner such as uid 65534, and every
  store is then refused: map the owner of `/` to root in the container, or run
  where `/` is owned by root or by the current user;
- rejects known network/distributed filesystem types and common consumer-sync
  directory locations;
- opens directories and files without following the endpoint, and compares
  device/inode identity before and after each directory open and each
  publication;
- checks a file it reads on the open descriptor (type, owner, mode and link
  count, before and after the bytes are read); when that file is replaced or
  removed during the read, the read returns the complete version it opened
  instead of refusing it;
- requires a published file to have exactly one link, so a record cannot remain
  mutable through another hard-link name; a read also accepts an open file with
  no link left, which is a version that was replaced or removed meanwhile;
- finishes a hard-link publication that was interrupted before it removed its
  temporary name, as described below, and rejects every other file with two or
  more links;
- writes through a cryptographically random `O_EXCL` temporary, fsyncs the
  file, atomically renames or hard-links it, then fsyncs the containing
  directory; and
- never changes an unsafe pre-existing path into an accepted one with `chmod`.

The root-owned macOS `/var`, `/tmp`, and `/etc` compatibility aliases are
normalized to their immutable `/private/...` targets before inspection. This
exception does not resolve an application-controlled symlink.

Windows fails closed for these stores until a platform adapter can verify the
owner and effective ACL with equivalent guarantees. A deployment must not
weaken that failure into a warning.

Local-filesystem admission combines `statfs` magic checks with the host mount
table and a deny-list of known network/distributed filesystem types. Failure to
read or match the mount table fails closed. An unfamiliar filesystem type is
currently admitted when neither check identifies it as remote, so this is a
conservative detector rather than a proof that every future filesystem has
local-disk durability semantics. Expanding this into a platform-specific local
filesystem allow-list remains part of the wider #286 follow-up.

The exported read and publication primitives repeat local-filesystem admission
on every operation; callers cannot bypass it by omitting directory preparation,
and a mount replaced between operations is re-evaluated. Node does not expose
an `fstatfs` binding, so a privileged mount replacement in the interval between
that check and a pathname operation remains a host-level race.

## Interrupted publications

A hard-link publication gives a finished, synced file its final name and then
removes the temporary name. In between, the file has two links. A process killed
there leaves a complete file with both names.

A read that finds an otherwise safe file with exactly two links looks again for
up to 315 ms in total. If both links remain, it looks for the temporary name and
removes it only when all of these hold:

- it is in the same directory and has exactly the form the writer gives to this
  file: `.<file name>.<48 lowercase hexadecimal digits>.tmp`;
- it names the same inode on the same device as the published file;
- it is a regular file with exactly two links, owned by the current user, with
  mode `0600`.

The two links are then the published name and this temporary name, so the file
has no third name. In every other case the read removes nothing and rejects the
file. It never removes the published name.

The read syncs the directory before the removal, because the killed writer may
not have synced its link, and again after it. If the read is itself killed
before the removal, the next read starts over. If it is killed after the
removal, the file has one link and needs nothing more; if the machine then loses
power before the second sync, the temporary name can return, and the next read
removes it again.

The writer may be slow rather than dead. The removal is safe then too: after the
link, the writer uses the temporary name only to remove it, and a name that is
already gone counts as removed. Writers from releases without this rule report
`ENOENT` in that case, although the file is complete, so do not run them on a
store together with newer readers.

## Limits of pathname operations

Node.js does not expose portable `openat(2)`/`renameat(2)` operations. A
publication, and a read that finishes one, holds and revalidates a directory
descriptor and detects that the directory was swapped, but it cannot make every
pathname operation relative to the held descriptor. An ordinary read checks the
file it opened and does not detect a directory swapped between the path check
and the open. Temporary cleanup verifies the endpoint against the expected
inode before unlinking, but the final pathname unlink has the same narrow
same-UID race. Deploy each role under a separate OS user with a private store
root; do not grant another actor write access to any ancestor. A future native
host adapter should bind every operation to directory descriptors on platforms
that expose the required primitives.

The generation-fenced session store's lock publishes complete owner metadata,
refuses to evict a live PID, rechecks its unique token before release, and
rechecks the observed owner before dead-owner recovery. That check-to-pathname
interval is not an atomic compare-and-delete operation. It is safe against
other OS users under the required private-root policy, but it does not claim
protection from a malicious process running as the same UID. Eliminating the
residual same-UID race requires a descriptor-relative native lock adapter.
