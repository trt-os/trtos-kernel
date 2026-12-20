covers: `rootfs/boot/trtos_kernel.js` `rootfs/image/lib/trtos/modules/fb.js` `rootfs/image/lib/trtos/modules/devices.js` `rootfs/image/lib/trtos/modules/input.js` `rootfs/image/lib/trtos/modules/pipe.js` `rootfs/image/lib/trtos/modules/tty.js` `rootfs/image/lib/trtos/modules/pty.js` `rootfs/image/lib/trtos/modules/proc.js` `rootfs/image/lib/trtos/modules/syscall.js` `rootfs/image/lib/trtos/modules/proc_worker.js`

# Kernel
Runs on the page's main thread. Processes and the root filesystem run in Workers. Display and devices are still kernel libraries, not servers.

## Two halves
1. Core, on plain OPFS in `/boot` (source `rootfs/boot/`): only what's needed to read the image. `rootfs/boot/trtos_kernel.js` plus `rootfs/boot/trtos_core/` (see `docs/fs.md`).
2. Modules, inside the image at `/lib/trtos/modules/` (source `rootfs/image/lib/trtos/modules/`).

A module file returns `{ trtos_abi_version: 2, init(ctx) }`; the stub rejects other versions. Bump `ABI_VERSION` in the stub and every module when the module interfaces change incompatibly. `ctx` always has `abi vfs fail`. Modules need mode 0755 (loaded via exec). New module: add the file, then load it in the stub.

| module (in order) | extra ctx | returns |
|---|---|---|
| fb | devices | `width height size open write point destroy` |
| devices | devices, fb | registers `/dev/*` in the `devices` map; returns `{ base }`, the builder for device-like file objects |
| input | devices, fb, base | registers `/dev/input0`; `destroy` |
| pipe | base | `create() -> [readEnd, writeEnd]` |
| tty | | `create()` -> one terminal line discipline (termios, echo, editing), see "Terminals" |
| pty | devices, base, tty | registers `/dev/ptmx`; opening it adds `/dev/pts/N` |
| proc | workerSource | `boot spawn exit wait closeFile setHandler killAll` |
| syscall | proc, pipe | `handle(process, nr, args)`; number = reply, undefined = no reply |

`rootfs/image/lib/trtos/modules/proc_worker.js` is not a module: it is the source of every process Worker. It runs wasm (handing files with a `dylink.0` section to the dynamic linker, see `docs/userland.md`) and JS programs.

The stub resolves at init's first syscall; on failure it kills processes and the fs worker, then throws.

## Invariants
- Syscall: worker posts `trtos_syscall`, then `Atomics.wait` on ctl[0]; kernel stores result in ctl[1], sets ctl[0]=1, notifies. One syscall at a time per process.
- Process memory is shared: validate every user pointer, and copy before decoding.
- Syscalls take at most 5 args.
- Errors: call `fail('ENAME')`; syscall.js turns it into -errno (unknown errors = EIO).
- File objects are shared by parent and child and refcounted (`refs`); release through `proc.closeFile`.
- Exit status is a Linux wait status. Crash = 139. Init exiting = panic (console only).
- Spawn gives the child exactly fds 0-2, chosen by the parent (`trtos_spawn path, stdin, stdout, stderr`); nothing else is inherited, so a pipe end is only open where it was handed out and end of file works.
- Waiting: a file object may have `poll() -> POLL* bits` and `watch(cb) -> unwatch` (cb runs once on the next change). `trtos_poll` rescans after every wake-up; without `poll()` a file is always ready.
- No signals, fork, cwd, preemption or orphan reparenting yet. Writing to a pipe with no reader fails with EPIPE.

## Devices
- `/dev/console`: writes go to the browser console; reads return end of file.
- `/dev/fb0`: root only. bytes R,G,B,A. The canvas fills the window; resolution is fixed at first open (window size x devicePixelRatio), so programs must ask for it. A later resize only letterboxes: no resize events or mode change yet. write/lseek only fill a back buffer: nothing is shown until the `TRTOS_FBIO_PRESENT` ioctl, which paints every row written since the last present in one `putImageData` in the next animation frame (a 100 ms timer covers hidden tabs) and returns after that, so presenting once per frame paces a program to the display and the screen never shows half a frame. `TRTOS_FBIOGET_SIZE` ioctl returns two u32: width, height.

- `/dev/input0`: root only. Read returns whole 16-byte events `{ i32 type, x, y, code }` (`TRTOS_EV_*`, see `abi.md` in the `trtos-abi` repo), blocking while there are none; use `trtos_poll` to wait with other fds. Pointer x,y are framebuffer pixels (letterboxing undone by `fb.point`); pointer events are dropped until `/dev/fb0` has been opened. Consecutive motion events are merged; the queue holds 256. Key code = Unicode code point, ASCII for Enter/Tab/Backspace/Escape/Delete, `TRTOS_KEY_*` for arrows; other keys are dropped. Right-click's browser menu is suppressed.
- The canvas hides the browser's mouse cursor: a program that wants one draws it.

## Terminals (pty)
POSIX pseudo-terminals, so programs written for a tty run unchanged. `posix_openpt`: open `/dev/ptmx` (root only, 16 at most; ENOSPC after that) for the master; ioctl `TRTOS_TIOCGPTN` (u32 N) and `TRTOS_TIOCSPTLCK` (int 0 unlocks); open `/dev/pts/N` for the slave. Slave paths exist only as devices: they open, but are not in the image and not in directory listings. N is the lowest free number and is freed when both ends are closed.
- Master read returns what the program wrote plus echo (blocks while empty; after every slave end has closed and the output is read, it fails with EIO like Linux); master write is what was typed. Master poll: POLLIN, POLLOUT always, POLLHUP once all slaves closed.
- Slave: stdin/stdout/stderr of a program. Ioctls on either end: `TCGETS`, `TCSETS`/`TCSETSW` (same), `TCSETSF` (also flushes input), `TCFLSH` (argument is the value, not a pointer), `TIOCGWINSZ`/`TIOCSWINSZ` (four u16: rows, cols, xpixel, ypixel), `FIONREAD`; others ENOTTY. `struct termios` is the Linux kernel's, 36 bytes: u32 iflag, oflag, cflag, lflag, u8 c_line, `c_cc[19]` (indices `TRTOS_V*`; 0 = disabled). Defaults as on Linux (ICRNL, OPOST|ONLCR, ISIG|ICANON|ECHO|ECHOE|ECHOK|ECHOCTL|ECHOKE|IEXTEN, VMIN 1, ^C ^\ DEL ^U ^D ^Z ^W ^V); window 24x80. The `trtos-sdk` header `trtos_term.h` wraps this in the POSIX functions.
- Line discipline (`tty.js`): canonical mode edits a line (ERASE, WERASE, KILL, LNEXT, EOF, EOL; an erase takes a whole UTF-8 character) and a read returns at most one line; non-canonical honours VMIN/VTIME (VMIN>0 waits for VMIN bytes; VMIN=0 returns at once, or after VTIME tenths of a second; VMIN>0 with VTIME>0 is treated as VMIN only). Input flags ISTRIP IGNCR ICRNL INLCR, output OPOST with ONLCR and OCRNL, echo with ECHOCTL (`^C`) and ECHOE/ECHOK/ECHOKE/ECHONL.
- Not there: signals (with ISIG, INTR/QUIT/SUSP are echoed and flush input but signal nobody; there is no SIGWINCH either, a program asks `TIOCGWINSZ` again), IXON/IXOFF flow control (stored, no effect), baud and parity, column tracking (erasing a tab erases one cell), sessions, controlling terminals, job control.
- Limits: 64 KiB of output queued for the master (a slave write blocks beyond that) and 64 KiB of input (more is dropped), 4095 bytes in an edited line.

## Pipes
`pipe2` (flags must be 0): 64 KiB, blocking only. A read returns what is there and blocks only while empty; a write of at most 4096 bytes is all or nothing, a bigger one blocks until everything is in. Write end is writable (POLLOUT) when 4096 bytes fit, so a write after POLLOUT never blocks. When all write ends are closed a reader gets end of file (POLLHUP).

## Adding a syscall
Add it to `syscalls.json` in the `trtos-abi` repo, run its generator (`gen_abi.py`), implement it in `syscall.js` here, then update the pinned versions in `trtos-image`.
