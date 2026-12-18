// Pipes. create() -> [readEnd, writeEnd]: file objects built like device files (see devices.js).
// Blocking only: a reader waits for data, a writer waits for room. Writes of at most PIPE_BUF bytes are all or nothing.
// There are no signals, so writing with no reader fails with EPIPE.
function init({ abi: { C }, base, fail }) {
  const CAPACITY = 65536, PIPE_BUF = 4096;
  function create() {
    const buf = new Uint8Array(CAPACITY), pipe = { start: 0, len: 0, readers: 1, writers: 1 };
    let listeners = new Set();
    const changed = () => { const l = listeners; listeners = new Set(); for (const f of l) f(); };
    const watch = cb => { listeners.add(cb); return () => listeners.delete(cb); };
    const next = () => new Promise(ok => watch(ok));
    const end = extra => base(0, {
      stat: () => ({ ino: 0, mode: 0o010600, nlink: 1, uid: 0, gid: 0, size: 0, mtime: 0, rdev: 0 }),
      watch, ...extra,
    });
    const reader = end({
      async read(len) {
        if (!len) return new Uint8Array(0);
        while (!pipe.len) {
          if (!pipe.writers) return new Uint8Array(0);
          await next();
        }
        const n = Math.min(len, pipe.len), out = new Uint8Array(n), first = Math.min(n, CAPACITY - pipe.start);
        out.set(buf.subarray(pipe.start, pipe.start + first));
        out.set(buf.subarray(0, n - first), first);
        pipe.start = (pipe.start + n) % CAPACITY;
        pipe.len -= n;
        changed();
        return out;
      },
      write: () => fail('EBADF'),
      poll: () => (pipe.len ? C.POLLIN : 0) | (pipe.writers ? 0 : C.POLLHUP),
      release() { pipe.readers--; changed(); },
    });
    const writer = end({
      read: () => fail('EBADF'),
      async write(bytes) {
        let done = 0;
        while (done < bytes.length) {
          if (!pipe.readers) fail('EPIPE');
          const left = bytes.length - done, space = CAPACITY - pipe.len;
          if (space < (left <= PIPE_BUF ? left : 1)) { await next(); continue; }
          const n = Math.min(space, left), at = (pipe.start + pipe.len) % CAPACITY, first = Math.min(n, CAPACITY - at);
          buf.set(bytes.subarray(done, done + first), at);
          buf.set(bytes.subarray(done + first, done + n), 0);
          pipe.len += n;
          done += n;
          changed();
        }
        return done;
      },
      // writable = room for a whole PIPE_BUF write, so a write after POLLOUT never blocks
      poll: () => pipe.readers ? (CAPACITY - pipe.len >= PIPE_BUF ? C.POLLOUT : 0) : C.POLLERR,
      release() { pipe.writers--; changed(); },
    });
    return [reader, writer];
  }
  return { create };
}
return { trtos_abi_version: 2, init };
