covers: `rootfs/boot/trtos_kernel.js` `rootfs/lib/trtos/kernel/fb.js` `rootfs/lib/trtos/kernel/vfs.js` `rootfs/lib/trtos/kernel/proc.js` `rootfs/lib/trtos/kernel/syscall.js` `rootfs/lib/trtos/kernel/proc_worker.js`

# Kernel
Runs on the page's main thread; processes run in Workers. Source lives under `rootfs/`, so it installs with the rootfs.
Libraries are loaded by the stub with `trtos_kctx` as their argument. Not yet a true microkernel: VFS and display are libraries in the kernel, not separate server workers.

| file | interface |
|---|---|
| `rootfs/boot/trtos_kernel.js` | stub; loads libraries, starts `/sbin/init`; resolves at init's first syscall, else cleans up and throws |
| `rootfs/lib/trtos/kernel/proc.js` | `boot spawn exit wait setHandler killAll`; process table |
| `rootfs/lib/trtos/kernel/syscall.js` | `handle(process, nr, args)`; number = reply, undefined = no reply, promise allowed |
| `rootfs/lib/trtos/kernel/vfs.js` | `open(path)` -> file object `{write, ioctl}` or null; `consoleFds()` |
| `rootfs/lib/trtos/kernel/fb.js` | `width height size open write destroy` |
| `rootfs/lib/trtos/kernel/proc_worker.js` | runs a wasm or JS image inside the Worker |

## Invariants
- Syscall: worker posts `trtos_syscall`, then `Atomics.wait` on ctl[0]; kernel stores result in ctl[1], sets ctl[0]=1, notifies. One syscall at a time per process.
- Process memory is shared: validate every user pointer, and copy before decoding.
- Syscalls take at most 5 args.
- Exit status is a Linux wait status. Crash = 139. Init exiting = panic (console only).
- No signals, fork, preemption or orphan reparenting yet.

## Devices
- `/dev/console`: write only, goes to the browser console.
- `/dev/fb0`: 640x480, bytes R,G,B,A. Write from the current position (starts at 0, no seek yet); each write repaints. `TRTOS_FBIOGET_SIZE` ioctl returns two u32: width, height.

## Adding a syscall
Add it to `abi/syscalls.json`, run tools/gen_abi.py, implement in syscall.js.
