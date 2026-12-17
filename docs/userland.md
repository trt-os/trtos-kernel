covers: `rootfs/sbin/init` `user/trtos_hello.c`

# Userland
Rootfs: `/boot/trtos_kernel.js`, `/lib/trtos/kernel/*.js`, `/sbin/init`, `/bin/trtos_hello`. No regular file IO from processes yet (only `/dev/console`, `/dev/fb0`).

## Program formats (chosen by magic bytes)
- wasm: imports `env.memory` (shared) and `env.trtos_syscall`; exports `trtos_start`. Kernel memory is 4 MiB initial, 16 MiB max. Include `trtos_abi.h` (generated into build/).
- JS: body of an async function given `trtos_proc = { syscall(nr, ...args), str(s) -> pointer, abi }`. `str` never frees; don't call it in a loop.

Returning from either exits with status 0.

## Programs
- `rootfs/sbin/init` (JS): fds 0-2 are the console. Spawns `/bin/trtos_hello`, reaps, then sleeps forever.
- `user/trtos_hello.c`: draws the "trtos!" box with its own 5x7 glyphs. New programs must be added to tools/build.py.
