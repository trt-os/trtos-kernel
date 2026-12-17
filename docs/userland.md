covers: `rootfs/image/sbin/init` `user/trtos_hello.c` `tools/test_init.js`

# Userland
Image layout: `/sbin/init`, `/bin/trtos_hello`, `/lib/trtos/modules/`, `/etc`, `/tmp` (1777), `/root` (0700), mount points (see `docs/fs.md`). Built by tools/mkimage.mjs; new programs must be added there and in tools/build.py.

Reinstalling the rootfs erases all files. There is no in-place upgrade yet.

## Program formats (chosen by magic bytes; need the x bit)
- wasm: imports `env.memory` (shared) and `env.trtos_syscall`; exports `trtos_start`. Kernel memory is 4 MiB initial, 16 MiB max. Include `trtos_abi.h` (generated into build/).
- JS: body of an async function given `trtos_proc = { syscall(nr, ...args), str(s) -> pointer, alloc(n) -> pointer, memory, abi }`. `str`/`alloc` never free.

Returning from either exits with status 0.

## Programs
- `rootfs/image/sbin/init` (JS): fds 0-2 are the console. Spawns `/bin/trtos_hello`, reaps, then sleeps forever.
- `user/trtos_hello.c`: draws the "trtos!" box centred and scaled to the screen, with its own 5x7 glyphs, one row per write.
- `tools/test_init.js`: replaces init in the test rootfs; exercises file syscalls and permissions.
