// Plain OPFS as a mount. Same operations as trtosfs; no links, owners or modes. Only root may write.
const { fail } = trtos_ctx;
const handles = new Map();
let next = 1;
const isDir = h => h.kind === 'directory';
const names = { NotFoundError: 'ENOENT', TypeMismatchError: 'ENOTDIR', NoModificationAllowedError: 'EBUSY',
  InvalidModificationError: 'ENOTEMPTY', QuotaExceededError: 'ENOSPC', TypeError: 'ENOENT' };

async function parentOf(base, path) {
  const parts = [...base, ...path.split('/').filter(Boolean)], name = parts.pop();
  let dir = await navigator.storage.getDirectory();
  for (const p of parts) dir = await dir.getDirectoryHandle(p);
  return { dir, name };
}
async function lookup(base, path) {
  const { dir, name } = await parentOf(base, path);
  if (name === undefined) return dir;
  try { return await dir.getFileHandle(name); }
  catch (e) { if (e.name !== 'TypeMismatchError') throw e; return dir.getDirectoryHandle(name); }
}
async function info(h) {
  const file = isDir(h) ? null : await h.getFile();
  return { ino: 0, mode: isDir(h) ? 0o040755 : 0o100644, nlink: 1, uid: 0, gid: 0,
    size: file ? file.size : 0, mtime: file ? Math.floor(file.lastModified / 1000) : 0 };
}
const writable = cred => { if (cred.uid) fail('EACCES'); };
const get = id => handles.get(id) || fail('EBADF');
async function change(h, fn) {
  const w = await h.createWritable({ keepExistingData: true });
  try { await fn(w); await w.close(); }
  catch (e) { await w.abort().catch(() => {}); throw e; }
}

return function mount(base) {       // base: path parts inside OPFS
  const ops = {
    async open(cred, path, flags) {
      const acc = flags & 3;
      if (acc || flags & 0o100) writable(cred);
      let h;
      try {
        h = await lookup(base, path);
        if (flags & 0o100 && flags & 0o200) fail('EEXIST');
      } catch (e) {
        if (e.name !== 'NotFoundError' || !(flags & 0o100)) throw e;
        const { dir, name } = await parentOf(base, path);
        h = await dir.getFileHandle(name, { create: true });
      }
      if (isDir(h) && acc) fail('EISDIR');
      if (!isDir(h) && flags & 0o200000) fail('ENOTDIR');
      if (flags & 0o1000 && acc) await change(h, w => w.truncate(0));
      handles.set(next, h);
      return { handle: next++, mode: isDir(h) ? 0o040755 : 0o100644 };
    },
    release(cred, id) { handles.delete(id); },
    async read(cred, id, off, len) {
      const h = get(id);
      if (isDir(h)) fail('EISDIR');
      return new Uint8Array(await (await h.getFile()).slice(off, off + len).arrayBuffer());
    },
    async write(cred, id, off, bytes, append) {
      const h = get(id), pos = append ? (await h.getFile()).size : off;
      await change(h, w => w.write({ type: 'write', position: pos, data: bytes }));
      return { count: bytes.length, pos: pos + bytes.length };
    },
    fstat: (cred, id) => info(get(id)),
    async stat(cred, path) { return info(await lookup(base, path)); },
    ftruncate: (cred, id, size) => change(get(id), w => w.truncate(size)),
    fsync() {},
    async readdir(cred, id) {
      const h = get(id);
      if (!isDir(h)) fail('ENOTDIR');
      const out = [{ name: '.', ino: 0, mode: 0o040755 }, { name: '..', ino: 0, mode: 0o040755 }];
      for await (const [name, c] of h.entries()) out.push({ name, ino: 0, mode: isDir(c) ? 0o040755 : 0o100644 });
      return out;
    },
    async mkdir(cred, path) {
      writable(cred);
      const { dir, name } = await parentOf(base, path);
      if (name === undefined || await lookup(base, path).then(() => true, () => false)) fail('EEXIST');
      await dir.getDirectoryHandle(name, { create: true });
    },
    async unlink(cred, path, rmdir) {
      writable(cred);
      if (!path.split('/').some(Boolean)) fail('EBUSY');
      const h = await lookup(base, path);
      if (isDir(h) && !rmdir) fail('EISDIR');
      if (!isDir(h) && rmdir) fail('ENOTDIR');
      const { dir, name } = await parentOf(base, path);
      if (name === undefined) fail('EBUSY');
      await dir.removeEntry(name);
    },
  };
  return async (op, args) => {
    if (!ops[op]) fail('EPERM');
    try { return await ops[op](...args); }
    catch (e) { if (names[e.name]) fail(names[e.name]); throw e; }
  };
};
