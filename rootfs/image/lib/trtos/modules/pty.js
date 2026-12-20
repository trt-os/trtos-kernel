// Pseudo-terminals, the POSIX way: open /dev/ptmx for a master, ioctl TIOCGPTN for its number N, TIOCSPTLCK (0) to unlock, then open
// /dev/pts/N for the slave. The slave is an ordinary terminal for a program (stdin/stdout/stderr, termios, TIOCGWINSZ); the master is
// what a terminal emulator reads (program output and echo) and writes (keys). The line discipline is in tty.js.
// Slave paths exist only as devices (no placeholder in the image), so they open but do not show up in directory listings.
// Master read fails with EIO once every slave end has closed and the output is drained, like Linux; no SIGWINCH (no signals):
// TIOCSWINSZ only changes what TIOCGWINSZ returns.
function init({ abi: { C }, devices, base, tty, fail }) {
  const MAX = 16, ptys = new Map();                      // N -> { n, tty, locked }
  const ioctls = (p, request, view, ptr) => {
    const t = p.tty;
    switch (request) {
      case C.TCGETS: return t.get(view, ptr);
      case C.TCSETS: case C.TCSETSW: return t.set(view, ptr, 'now');
      case C.TCSETSF: return t.set(view, ptr, 'flush');
      case C.TCFLSH: return t.flush(ptr);
      case C.TIOCGWINSZ: return t.winsize(view, ptr, false);
      case C.TIOCSWINSZ: return t.winsize(view, ptr, true);
      case C.FIONREAD: t.span(view, ptr, 4); view.setInt32(ptr, t.pending(), true); return 0;
      default: return fail('ENOTTY');
    }
  };
  const drop = p => {
    if (p.tty.masterOpen || p.tty.slaves) return;
    devices.delete('/dev/pts/' + p.n);
    ptys.delete(p.n);
  };

  function master(p) {
    const t = p.tty;
    return base(0x502, {
      read: len => len ? t.toMaster(len) : new Uint8Array(0),
      write: bytes => { t.fromMaster(bytes); return bytes.length; },
      poll: () => (t.out.length ? C.POLLIN : 0) | C.POLLOUT | (t.opened && !t.slaves ? C.POLLHUP : 0),
      watch: t.watch,
      ioctl: (request, view, ptr) => {
        if (request === C.TIOCGPTN) { t.span(view, ptr, 4); view.setUint32(ptr, p.n, true); return 0; }
        if (request === C.TIOCSPTLCK) { t.span(view, ptr, 4); p.locked = view.getInt32(ptr, true) !== 0; return 0; }
        return ioctls(p, request, view, ptr);
      },
      release() { t.masterOpen = false; t.changed(); drop(p); },
    });
  }
  function slave(p) {
    const t = p.tty;
    if (p.locked || !t.masterOpen) fail('EIO');
    t.slaves++;
    t.opened = true;
    return base(0x8800 + p.n, {
      read: len => t.read(len),
      write: bytes => t.write(bytes),
      poll: () => (t.readable() ? C.POLLIN : 0) | (t.room() ? C.POLLOUT : 0) | (t.masterOpen ? 0 : C.POLLHUP),
      watch: t.watch,
      ioctl: (request, view, ptr) => ioctls(p, request, view, ptr),
      release() { t.slaves--; t.changed(); drop(p); },
    });
  }
  devices.set('/dev/ptmx', () => {
    let n = 0;
    while (ptys.has(n)) n++;
    if (n >= MAX) fail('ENOSPC');
    const p = { n, tty: tty.create(), locked: true };
    ptys.set(n, p);
    devices.set('/dev/pts/' + n, () => slave(p));
    return master(p);
  });
  return {};
}
return { trtos_abi_version: 2, init };
