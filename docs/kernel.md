covers: `rootfs/boot/trtos_kernel.js` `rootfs/image/lib/trtos/modules/fb.js` `rootfs/image/lib/trtos/modules/devices.js` `rootfs/image/lib/trtos/modules/proc.js` `rootfs/image/lib/trtos/modules/syscall.js` `rootfs/image/lib/trtos/modules/proc_worker.js`

# Kernel
Runs on the page's main thread. Processes and the root filesystem run in Workers. Display and devices are still kernel libraries, not servers.

## Two halves
1. Core, on plain OPFS in `/boot` (source `rootfs/boot/`): only what's needed to read the image. `rootfs/boot/trtos_kernel.js` plus `rootfs/boot/trtos_core/` (see `docs/fs.md`).
2. Modules, inside the image at `/lib/trtos/modules/` (source `rootfs/image/lib/trtos/modules/`).

A module file returns `{ trtos_abi_version: 1, init(ctx) }`; the stub rejects other versions. Bump `ABI_VERSION` in the stub and every module when the module interfaces change incompatibly. `ctx` always has `abi vfs fail`. Modules need mode 0755 (loaded via exec). New module: add the file, then load it in the stub.

| module (in order) | extra ctx | returns |
|---|---|---|
| fb | devices | `width height size open write destroy` |
| devices | devices, fb | registers `/dev/*` in the `devices` map |
| proc | workerSource | `boot spawn exit wait closeFile setHandler killAll` |
| syscall | proc | `handle(process, nr, args)`; number = reply, undefined = no reply |

`rootfs/image/lib/trtos/modules/proc_worker.js` is not a module: it is the source of every process Worker.

The stub resolves at init's first syscall; on failure it kills processes and the fs worker, then throws.

## Invariants
- Syscall: worker posts `trtos_syscall`, then `Atomics.wait` on ctl[0]; kernel stores result in ctl[1], sets ctl[0]=1, notifies. One syscall at a time per process.
- Process memory is shared: validate every user pointer, and copy before decoding.
- Syscalls take at most 5 args.
- Errors: call `fail('ENAME')`; syscall.js turns it into -errno (unknown errors = EIO).
- File objects are shared by parent and child and refcounted (`refs`); release through `proc.closeFile`.
- Exit status is a Linux wait status. Crash = 139. Init exiting = panic (console only).
- No signals, fork, pipes, cwd, preemption or orphan reparenting yet.

## Devices
- `/dev/console`: writes go to the browser console; reads return end of file.
- `/dev/fb0`: root only. bytes R,G,B,A. The canvas fills the window; resolution is fixed at first open (window size x devicePixelRatio), so programs must ask for it. A later resize only letterboxes: no resize events or mode change yet. write/lseek; each write repaints the rows it touched. `TRTOS_FBIOGET_SIZE` ioctl returns two u32: width, height.

## Adding a syscall
Add it to `abi/syscalls.json`, run tools/gen_abi.py, implement in syscall.js.
