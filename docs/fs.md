covers: `rootfs/boot/trtos_core/trtosfs.js` `rootfs/boot/trtos_core/trtos_fs_worker.js` `rootfs/boot/trtos_core/trtos_vfs.js` `rootfs/boot/trtos_core/trtos_opfsfs.js` `tools/fs_lib.mjs` `tools/mkimage.mjs` `tools/test_fs.mjs`

# Files
| path | backed by |
|---|---|
| `/` | trtosfs image, OPFS file `trtos_root.img` |
| `/boot` | plain OPFS `/boot` (kernel core) |
| `/mnt/opfs` | plain OPFS root |
| `/dev/console`, `/dev/fb0`, `/dev/input0` | devices |

Mount points need a placeholder in the image (tools/mkimage.mjs creates them). It also installs the libraries, the linker, the programs, and any extra programs named on its command line (the test image's static hello).

## Pieces
- `rootfs/boot/trtos_core/trtos_vfs.js`: `open at rootOnly exec`. Routes by path prefix; trtosfs returns `{redirect}` when a path or symlink crosses into a mount. Builds file objects (position, access mode). Paths with `..` always go through trtosfs for normalising.
- A backend is `(op, [cred, ...args]) -> Promise`. Ops: `open release read write fstat stat ftruncate fsync readdir mkdir unlink readlink`; root image only: `symlink link rename chmod chown exec`.
- `rootfs/boot/trtos_core/trtos_fs_worker.js`: owns the image through a sync access handle (exclusive, so one tab). Kernel messages: `{trtos_id, op, args}` -> `{trtos_id, value}` or `{trtos_id, errno, message}`. Compacts at mount when over 1 MiB and more than half dead.
- `rootfs/boot/trtos_core/trtosfs.js`: synchronous filesystem core over a `{size read write truncate flush}` disk. Also used by the image builder and tests in Node.
- `rootfs/boot/trtos_core/trtos_opfsfs.js`: plain OPFS. Everything reads as root-owned 0644/0755; only uid 0 writes; no links, modes, owners or rename (EPERM/EXDEV). Each write is committed separately (slow for many small writes).

## On-disk format
`TRTOSFS1`, then records `u32 0x54585254, u32 jsonLen, u32 dataLen, u32 crc32(json+data), json, data`. json = list of ops: `inode, link, unlink, chunk (4 KiB), trunc, free`. See `apply()`.
- Append-only; one record = one atomic change. Mount replays all records and cuts the file at the first bad one (so damage in the middle loses everything after it).
- Changes to the format must bump the magic.
- All validation happens before `commit`; live updates and replay share `apply()`.
- Durability against power loss is only requested on fsync.
- Metadata lives in memory; file data is read from the image on demand. Mount time grows with image size until compaction.
- Unlinked-but-open files survive until released; leftovers are dropped at mount.

## Not yet
cwd, atime/ctime, umask, supplementary groups, setuid bits on exec, renaming on OPFS mounts.
