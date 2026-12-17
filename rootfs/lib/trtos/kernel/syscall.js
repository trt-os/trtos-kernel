// Syscall dispatch. Return a number to reply; return undefined to never reply (exit).
const { abi: { SYS, E, C }, vfs, proc } = trtos_kctx;

function bytes(p, ptr, len) {
  const all = new Uint8Array(p.memory.buffer);
  return ptr >= 0 && len >= 0 && ptr + len <= all.length ? all.subarray(ptr, ptr + len) : null;
}
function string(p, ptr) {
  const all = new Uint8Array(p.memory.buffer);
  const end = ptr >= 0 ? all.indexOf(0, ptr) : -1;
  return end < 0 ? null : new TextDecoder().decode(all.slice(ptr, end));
}

const calls = {
  [SYS.openat]: (p, dirfd, pathp) => {
    const path = string(p, pathp);
    if (path === null) return -E.EFAULT;
    if (dirfd !== C.AT_FDCWD) return -E.EINVAL;
    const file = vfs.open(path);
    if (!file) return -E.ENOENT;
    let fd = 0;
    while (p.fds[fd]) fd++;
    p.fds[fd] = file;
    return fd;
  },
  [SYS.close]: (p, fd) => {
    if (!p.fds[fd]) return -E.EBADF;
    p.fds[fd] = null;
    return 0;
  },
  [SYS.write]: (p, fd, buf, len) => {
    if (!p.fds[fd]) return -E.EBADF;
    const data = bytes(p, buf, len);
    return data ? p.fds[fd].write(data.slice()) : -E.EFAULT;
  },
  [SYS.ioctl]: (p, fd, request, argp) =>
    p.fds[fd] ? p.fds[fd].ioctl(request, new DataView(p.memory.buffer), argp) : -E.EBADF,
  [SYS.exit]: (p, status) => { proc.exit(p, (status & 255) << 8); },
  [SYS.wait4]: (p, pid, statusp, options) => options ? -E.EINVAL : proc.wait(p, pid, statusp),
  [SYS.trtos_spawn]: async (p, pathp) => {
    const path = string(p, pathp);
    if (path === null) return -E.EFAULT;
    try { return await proc.spawn(path, p.fds, p.pid); }
    catch (e) { if (e.trtos_errno === 'ENOENT') return -E.ENOENT; throw e; }
  },
};

return { handle: (p, nr, args) => Object.hasOwn(calls, nr) ? calls[nr](p, ...args) : -E.ENOSYS };
