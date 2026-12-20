// Routes paths to the root image (fs worker), OPFS mounts or devices, and builds file objects.
const { abi: { E, C }, rootfs, mounts, devices, fail } = trtos_ctx;
// mounts: { '/boot': backend, ... }; a backend is (op, args) -> Promise
const S_IFDIR = 0o040000, IFMT = 0o170000;

function route(path) {
  const clean = '/' + path.split('/').filter(p => p && p !== '.').join('/');
  // paths with '..' are left to the root image, which normalises them and redirects
  if (!clean.split('/').includes('..')) for (const m in mounts) if (clean === m || clean.startsWith(m + '/'))
    return { backend: mounts[m], rel: clean.slice(m.length) || '/' };
  return { backend: rootfs, rel: path };
}
// Run a path operation, following redirects from the root image into mounts.
async function at(op, cred, path, ...rest) {
  let target = route(path);
  let result = await target.backend(op, [cred, target.rel, ...rest]);
  if (result && result.redirect) {
    if (devices.has(result.redirect)) return { device: result.redirect };
    target = route(result.redirect);
    result = await target.backend(op, [cred, target.rel, ...rest]);
  }
  return { result, backend: target.backend };
}
// Two-path and root-only operations: paths inside mounts are refused.
async function rootOnly(op, cred, paths, ...rest) {
  for (const p of paths) if (route(p).backend !== rootfs || devices.has(p)) fail('EXDEV');
  return rootfs(op, [cred, ...rest]);
}

function fileObject(backend, cred, { handle, mode }, flags) {
  const acc = flags & 3;
  const f = {
    refs: 1, pos: 0,
    async read(len) {
      if (acc === C.O_WRONLY) fail('EBADF');
      const bytes = await backend('read', [cred, handle, f.pos, len]);
      f.pos += bytes.length;
      return bytes;
    },
    async write(bytes) {
      if (!acc) fail('EBADF');
      const r = await backend('write', [cred, handle, f.pos, bytes, !!(flags & C.O_APPEND)]);
      f.pos = r.pos;
      return r.count;
    },
    async lseek(off, whence) {
      const from = whence === C.SEEK_SET ? 0 : whence === C.SEEK_CUR ? f.pos
        : whence === C.SEEK_END ? (await f.stat()).size : fail('EINVAL');
      if (from + off < 0) fail('EINVAL');
      return (f.pos = from + off);
    },
    stat: () => backend('fstat', [cred, handle]),
    async readdir() {
      if ((mode & IFMT) !== S_IFDIR) fail('ENOTDIR');
      return backend('readdir', [cred, handle]);
    },
    async truncate(size) {
      if (!acc) fail('EBADF');
      await backend('ftruncate', [cred, handle, size]);
    },
    sync: () => backend('fsync', [cred, handle]),
    ioctl: () => fail('ENOTTY'),
    release: () => backend('release', [cred, handle]),
  };
  return f;
}

async function open(cred, path, flags, mode) {
  let dev = devices.has(path) ? path : null;
  if (!dev) {
    const r = await at('open', cred, path, flags, mode);
    if (!r.device) return fileObject(r.backend, cred, r.result, flags);
    dev = r.device;
  }
  if (cred.uid && dev !== '/dev/console') fail('EACCES');
  return devices.get(dev)();
}
return { open, at, rootOnly, exec: (cred, path) => rootfs('exec', [cred, path]) };
