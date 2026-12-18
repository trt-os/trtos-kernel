covers: `rootfs/image/sbin/init` `tools/test_init.js`

# Userland
Image layout: `/sbin/init`, `/bin/trtos_wm`, `/bin/trtos_hello`, `/lib/trtos/modules/`, `/etc`, `/tmp` (1777), `/root` (0700), mount points (see `docs/fs.md`). Built by tools/mkimage.mjs; new programs must be added there and in tools/build.py.

Reinstalling the rootfs erases all files. There is no in-place upgrade yet.

## Program formats (chosen by magic bytes; need the x bit)
- wasm: imports `env.memory` (shared) and `env.trtos_syscall`; exports `trtos_start`. Kernel memory is 4 MiB initial, 16 MiB max. Include `trtos_abi.h` (generated into build/); `user/trtos_sys.h` has the syscall import and `SYS`/`SYS4` wrappers.
- JS: body of an async function given `trtos_proc = { syscall(nr, ...args), str(s) -> pointer, alloc(n) -> pointer, memory, abi }`. `str`/`alloc` never free.

Returning from either exits with status 0.

## Programs
- `rootfs/image/sbin/init` (JS): fds 0-2 are the console. Spawns `/bin/trtos_wm` with stdio 0,1,2, reaps, then sleeps forever.
- `user/trtos_wm.c`, `user/trtos_hello.c`: the window manager and its demo client; see `docs/wm.md`.
- `tools/test_init.js`: replaces init in the test rootfs; exercises file, pipe, poll and spawn syscalls and permissions, and runs `trtos_hello` as a window client over pipes it creates.
