// Syscall dispatch. Return a number to reply, undefined to never reply (exit). Errors: fail('ENAME').
function init({ abi: { SYS, E, C }, vfs, proc, pipe, fail }) {
  function bytes(p, ptr, len) {
    const all = new Uint8Array(p.memory.buffer);
    return ptr >= 0 && len >= 0 && ptr + len <= all.length ? all.subarray(ptr, ptr + len) : fail('EFAULT');
  }
  function string(p, ptr) {
    const all = new Uint8Array(p.memory.buffer);
    const end = ptr >= 0 ? all.indexOf(0, ptr) : -1;
    return end < 0 ? fail('EFAULT') : new TextDecoder().decode(all.slice(ptr, end));
  }
  // every *at call: dirfd must be AT_FDCWD; relative paths resolve from / (no cwd yet)
  function path(p, dirfd, ptr) {
    if (dirfd !== C.AT_FDCWD) fail('EINVAL');
    const s = string(p, ptr);
    return s ? (s.startsWith('/') ? s : '/' + s) : fail('ENOENT');
  }
  const file = (p, fd) => p.fds[fd] || fail('EBADF');
  const pathOp = async (op, p, name, ...rest) => {
    const r = await vfs.at(op, p.cred, name, ...rest);
    return r.device ? fail('EPERM') : r.result;
  };
  function putStat(p, ptr, s) {
    bytes(p, ptr, 32);
    const v = new DataView(p.memory.buffer);
    [s.ino, s.mode, s.nlink, s.uid, s.gid, s.size, s.mtime, s.rdev || 0].forEach((x, i) => v.setUint32(ptr + i * 4, x, true));
    return 0;
  }
  // Linux linux_dirent64 records; the file position counts entries
  async function getdents(p, fd, buf, len) {
    const f = file(p, fd), list = await f.readdir(), out = bytes(p, buf, len);
    const v = new DataView(p.memory.buffer, buf, len);
    let used = 0;
    while (f.pos < list.length) {
      const e = list[f.pos], name = new TextEncoder().encode(e.name), size = (19 + name.length + 1 + 7) & ~7;
      if (used + size > len) return used || fail('EINVAL');
      out.fill(0, used, used + size);
      v.setBigUint64(used, BigInt(e.ino), true);
      v.setBigInt64(used + 8, BigInt(++f.pos), true);
      v.setUint16(used + 16, size, true);
      v.setUint8(used + 18, e.mode >> 12);
      out.set(name, used + 19);
      used += size;
    }
    return used;
  }

  // pollfd array: { i32 fd, i16 events, i16 revents }. Files without poll() are always ready.
  // Blocks (returns a promise) until some fd has events or the timeout passes. Watchers are one-shot, so every wake-up rescans.
  async function poll(p, fdsp, nfds, timeout) {
    if (nfds < 0 || nfds > 1024) fail('EINVAL');
    bytes(p, fdsp, nfds * 8);
    const deadline = timeout < 0 ? Infinity : Date.now() + timeout;
    for (;;) {
      const view = new DataView(p.memory.buffer, fdsp, nfds * 8), watching = [];
      let ready = 0;
      for (let i = 0; i < nfds; i++) {
        const fd = view.getInt32(i * 8, true), events = view.getInt16(i * 8 + 4, true), f = fd >= 0 && p.fds[fd];
        let revents = 0;
        if (fd >= 0) {
          if (!f) revents = C.POLLNVAL;
          else revents = (f.poll ? f.poll() : C.POLLIN | C.POLLOUT) & (events | C.POLLERR | C.POLLHUP);
        }
        view.setInt16(i * 8 + 6, revents, true);
        if (revents) ready++;
        else if (f && f.watch) watching.push(f);
      }
      if (ready || Date.now() >= deadline) return ready;
      let timer, unwatch = [];
      await new Promise(wake => {
        unwatch = watching.map(f => f.watch(wake));
        if (deadline !== Infinity) timer = setTimeout(wake, deadline - Date.now());
      });
      clearTimeout(timer);
      unwatch.forEach(off => off());
    }
  }

  const calls = {
    [SYS.openat]: async (p, dirfd, pathp, flags, mode) => {
      const f = await vfs.open(p.cred, path(p, dirfd, pathp), flags, mode);
      if (p.exited) return void await proc.closeFile(f);
      let fd = 0;
      while (p.fds[fd]) fd++;
      p.fds[fd] = f;
      return fd;
    },
    [SYS.close]: async (p, fd) => {
      const f = file(p, fd);
      p.fds[fd] = null;
      await proc.closeFile(f);
      return 0;
    },
    [SYS.read]: async (p, fd, buf, len) => {
      const f = file(p, fd);
      bytes(p, buf, len);
      const data = await f.read(len);
      bytes(p, buf, data.length).set(data);
      return data.length;
    },
    [SYS.write]: (p, fd, buf, len) => file(p, fd).write(bytes(p, buf, len).slice()),
    [SYS.lseek]: (p, fd, off, whence) => file(p, fd).lseek(off, whence),
    [SYS.ioctl]: (p, fd, request, argp) => file(p, fd).ioctl(request >>> 0, new DataView(p.memory.buffer), argp),
    [SYS.getdents64]: getdents,
    [SYS.fstat]: async (p, fd, statp) => putStat(p, statp, await file(p, fd).stat()),
    [SYS.fstatat]: async (p, dirfd, pathp, statp, flags) => {
      const r = await vfs.at('stat', p.cred, path(p, dirfd, pathp), !(flags & C.AT_SYMLINK_NOFOLLOW));
      const s = r.device ? { ino: 0, mode: 0o020600, nlink: 1, uid: 0, gid: 0, size: 0, mtime: 0 } : r.result;
      return putStat(p, statp, s);
    },
    [SYS.ftruncate]: async (p, fd, size) => { await file(p, fd).truncate(size); return 0; },
    [SYS.fsync]: async (p, fd) => { await file(p, fd).sync(); return 0; },
    [SYS.mkdirat]: async (p, dirfd, pathp, mode) => { await pathOp('mkdir', p, path(p, dirfd, pathp), mode); return 0; },
    [SYS.unlinkat]: async (p, dirfd, pathp, flags) => {
      await pathOp('unlink', p, path(p, dirfd, pathp), !!(flags & C.AT_REMOVEDIR));
      return 0;
    },
    [SYS.symlinkat]: async (p, targetp, dirfd, pathp) => {
      const name = path(p, dirfd, pathp);
      await vfs.rootOnly('symlink', p.cred, [name], string(p, targetp), name);
      return 0;
    },
    [SYS.readlinkat]: async (p, dirfd, pathp, buf, len) => {
      const target = new TextEncoder().encode(await pathOp('readlink', p, path(p, dirfd, pathp)));
      const n = Math.min(len, target.length);
      bytes(p, buf, n).set(target.subarray(0, n));
      return n;
    },
    [SYS.linkat]: async (p, d1, fromp, d2, top) => {
      const from = path(p, d1, fromp), to = path(p, d2, top);
      await vfs.rootOnly('link', p.cred, [from, to], from, to);
      return 0;
    },
    [SYS.renameat2]: async (p, d1, fromp, d2, top, flags) => {
      if (flags) fail('EINVAL');
      const from = path(p, d1, fromp), to = path(p, d2, top);
      await vfs.rootOnly('rename', p.cred, [from, to], from, to);
      return 0;
    },
    [SYS.fchmodat]: async (p, dirfd, pathp, mode) => {
      const name = path(p, dirfd, pathp);
      await vfs.rootOnly('chmod', p.cred, [name], name, mode);
      return 0;
    },
    [SYS.fchownat]: async (p, dirfd, pathp, uid, gid) => {
      const name = path(p, dirfd, pathp);
      await vfs.rootOnly('chown', p.cred, [name], name, uid, gid, true);
      return 0;
    },
    [SYS.pipe2]: (p, fdsp, flags) => {
      if (flags) fail('EINVAL');
      bytes(p, fdsp, 8);
      const ends = pipe.create(), fds = [];
      for (const f of ends) {
        let fd = 0;
        while (p.fds[fd] || fds.includes(fd)) fd++;
        fds.push(fd);
      }
      ends.forEach((f, i) => { p.fds[fds[i]] = f; });
      fds.forEach((fd, i) => new DataView(p.memory.buffer).setInt32(fdsp + i * 4, fd, true));
      return 0;
    },
    [SYS.trtos_poll]: (p, fdsp, nfds, timeout) => poll(p, fdsp, nfds, timeout),
    [SYS.getuid]: p => p.cred.uid,
    [SYS.getgid]: p => p.cred.gid,
    [SYS.setuid]: (p, uid) => {
      if (p.cred.uid && uid !== p.cred.uid) fail('EPERM');
      p.cred = { ...p.cred, uid };
      return 0;
    },
    [SYS.setgid]: (p, gid) => {
      if (p.cred.uid && gid !== p.cred.gid) fail('EPERM');
      p.cred = { ...p.cred, gid };
      return 0;
    },
    [SYS.exit]: (p, status) => { proc.exit(p, (status & 255) << 8); },
    [SYS.wait4]: (p, pid, statusp, options) => options & ~C.WNOHANG ? fail('EINVAL') : proc.wait(p, pid, statusp, options & C.WNOHANG),
    [SYS.trtos_spawn]: (p, pathp, ...stdio) => proc.spawn(path(p, C.AT_FDCWD, pathp), p, stdio.slice(0, 3).map(fd => fd < 0 ? null : file(p, fd))),
  };

  async function handle(p, nr, args) {
    if (!Object.hasOwn(calls, nr)) return -E.ENOSYS;
    try { return await calls[nr](p, ...args); }
    catch (e) {
      if (Object.hasOwn(E, e.trtos_errno)) return -E[e.trtos_errno];
      console.error('trtos_kernel:', e);
      return -E.EIO;
    }
  }
  return { handle };
}
return { trtos_abi_version: 2, init };
