// trtosfs: log-structured filesystem in one growable file. Synchronous; runs in the fs worker and in Node.
// Disk interface: size() read(u8, at)->n write(u8, at)->n truncate(n) flush().
// Image = 8-byte magic, then records: u32 REC, u32 jsonLen, u32 dataLen, u32 crc32(json+data), json, data.
// A record is one atomic transaction (list of ops). Mount replays them; an invalid tail is cut off.
const MAGIC = 'TRTOSFS1', REC = 0x54585254, CHUNK = 4096, NAME_MAX = 255;
const IFMT = 0o170000, IFDIR = 0o040000, IFREG = 0o100000, IFLNK = 0o120000;
const enc = new TextEncoder(), dec = new TextDecoder();
const fail = code => { throw Object.assign(Error(code), { trtos_errno: code }); };
const table = Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});
const crc32 = b => { let c = ~0; for (const x of b) c = table[(c ^ x) & 255] ^ (c >>> 8); return ~c >>> 0; };

function format(disk, mounts) {
  disk.truncate(0);
  disk.write(enc.encode(MAGIC), 0);
  const fs = mount(disk, mounts);
  fs.commit([['inode', 1, { mode: IFDIR | 0o755, uid: 0, gid: 0, nlink: 2, size: 0, mtime: 0, parent: 1 }]]);
  return fs;
}

function mount(disk, mounts = []) {
  const inodes = new Map(), opens = new Map();   // ino -> inode; handle -> ino
  let end = MAGIC.length, nextIno = 2, nextHandle = 1;

  function apply(op, dataAt) {
    const [kind, ino] = op, node = inodes.get(ino);
    if (kind === 'inode') {
      const old = node || { chunks: new Map(), entries: new Map() };
      inodes.set(ino, Object.assign(old, op[2]));
      nextIno = Math.max(nextIno, ino + 1);
    } else if (kind === 'link') node.entries.set(op[2], op[3]);
    else if (kind === 'unlink') node.entries.delete(op[2]);
    else if (kind === 'chunk') node.chunks.set(op[2], { at: dataAt + op[3], len: op[4] });
    else if (kind === 'trunc') {
      for (const [i, c] of node.chunks) {
        if (i * CHUNK >= op[2]) node.chunks.delete(i);
        else c.len = Math.min(c.len, op[2] - i * CHUNK);
      }
    } else if (kind === 'free') inodes.delete(ino);
  }

  function commit(ops, data = new Uint8Array(0)) {
    const json = enc.encode(JSON.stringify(ops));
    const rec = new Uint8Array(16 + json.length + data.length), v = new DataView(rec.buffer);
    rec.set(json, 16);
    rec.set(data, 16 + json.length);
    [REC, json.length, data.length, crc32(rec.subarray(16))].forEach((x, i) => v.setUint32(i * 4, x, true));
    let written = 0;
    try { written = disk.write(rec, end); } catch { /* quota */ }
    if (written !== rec.length) { disk.truncate(end); fail('ENOSPC'); }
    for (const op of ops) apply(op, end + 16 + json.length);
    end += rec.length;
  }

  // replay
  const head = new Uint8Array(MAGIC.length);
  disk.read(head, 0);
  if (dec.decode(head) !== MAGIC) throw Error('not a trtosfs image');
  for (const total = disk.size(); end + 16 <= total;) {
    const h = new Uint8Array(16);
    disk.read(h, end);
    const v = new DataView(h.buffer), [rec, jl, dl, crc] = [0, 4, 8, 12].map(o => v.getUint32(o, true));
    if (rec !== REC || end + 16 + jl + dl > total) break;
    const body = new Uint8Array(jl + dl);
    disk.read(body, end + 16);
    if (crc32(body) !== crc) break;
    for (const op of JSON.parse(dec.decode(body.subarray(0, jl)))) apply(op, end + 16 + jl);
    end += 16 + jl + dl;
  }
  if (disk.size() > end) disk.truncate(end);
  for (const [ino, n] of [...inodes]) if (!n.nlink) inodes.delete(ino);   // unlinked while open at crash

  const isDir = n => (n.mode & IFMT) === IFDIR;
  const now = () => Math.floor(Date.now() / 1000);
  // cred = { uid, gid }; want = 4 read, 2 write, 1 exec
  function access(n, cred, want) {
    if (cred.uid === 0) {
      if (want & 1 && !isDir(n) && !(n.mode & 0o111)) fail('EACCES');
      return;
    }
    const shift = cred.uid === n.uid ? 6 : cred.gid === n.gid ? 3 : 0;
    if ((n.mode >> shift & want) !== want) fail('EACCES');
  }
  const meta = (ino, change) => {
    const { chunks, entries, ...m } = inodes.get(ino);
    return ['inode', ino, { ...m, ...change }];
  };

  // Returns { ino, dir, name, path } (ino undefined if the last part is missing) or { redirect }.
  function walk(path, cred, follow = true, depth = 0) {
    if (path.length > 4096) fail('ENAMETOOLONG');
    const parts = path.split('/').filter(p => p && p !== '.');
    let ino = 1, dir = 1, name = '', at = [];
    for (let i = 0; i < parts.length; i++) {
      const node = inodes.get(ino);
      if (!isDir(node)) fail('ENOTDIR');
      access(node, cred, 1);
      name = parts[i];
      if (name.length > NAME_MAX) fail('ENAMETOOLONG');
      dir = ino;
      if (name === '..') { ino = node.parent; at.pop(); dir = inodes.get(ino).parent; name = at.at(-1) || ''; continue; }
      ino = node.entries.get(name);
      const last = i === parts.length - 1;
      if (ino === undefined) {
        if (!last) fail('ENOENT');
        return { dir, name, path: '/' + [...at, name].join('/') };
      }
      const child = inodes.get(ino);
      if ((child.mode & IFMT) === IFLNK && (!last || follow)) {
        if (depth >= 16) fail('ELOOP');
        const base = child.target.startsWith('/') ? '' : '/' + at.join('/');
        return walk([base, child.target, ...parts.slice(i + 1)].join('/'), cred, follow, depth + 1);
      }
      at.push(name);
      const here = '/' + at.join('/');
      if (mounts.includes(here)) {
        const out = at.slice();
        for (const p of parts.slice(i + 1)) p === '..' ? out.pop() : out.push(p);
        const full = '/' + out.join('/');
        if (full === here || full.startsWith(here + '/')) return { redirect: full };
        return walk(full, cred, follow, depth + 1);
      }
    }
    return { ino, dir, name, path: '/' + at.join('/') };
  }
  const found = (path, cred, follow) => {
    const r = walk(path, cred, follow);
    if (!r.redirect && r.ino === undefined) fail('ENOENT');
    return r;
  };
  // a new or removable name: needs write+exec on the parent
  function entry(path, cred) {
    const r = walk(path, cred, false);
    if (r.redirect) fail('EXDEV');
    if (r.name === '' || r.name === '..') fail('EBUSY');
    access(inodes.get(r.dir), cred, 3);
    return r;
  }
  function sticky(r, cred) {
    const d = inodes.get(r.dir);
    if (d.mode & 0o1000 && cred.uid && cred.uid !== d.uid && cred.uid !== inodes.get(r.ino).uid) fail('EPERM');
  }
  const openInos = () => new Set(opens.values());
  const dropOps = (ino, nlink) => !nlink && !openInos().has(ino) ? [['free', ino]] : [meta(ino, { nlink, mtime: now() })];

  // mount points and their parents must not be moved or removed
  const pinned = r => { if (mounts.some(m => m === r.path || m.startsWith(r.path + '/'))) fail('EBUSY'); };

  function create(path, cred, mode, extra = {}) {
    const r = entry(path, cred);
    if (r.ino !== undefined) fail('EEXIST');
    const ino = nextIno, dir = isDir({ mode });
    commit([
      ['inode', ino, { mode, uid: cred.uid, gid: cred.gid, nlink: dir ? 2 : 1, size: 0, mtime: now(), parent: r.dir, ...extra }],
      ['link', r.dir, r.name, ino],
      meta(r.dir, { mtime: now(), nlink: inodes.get(r.dir).nlink + (dir ? 1 : 0) }),
    ]);
    return ino;
  }

  const stat = ino => {
    const n = inodes.get(ino);
    return { ino, mode: n.mode, nlink: n.nlink, uid: n.uid, gid: n.gid, size: n.size, mtime: n.mtime };
  };
  const chunk = (n, i) => {
    const out = new Uint8Array(CHUNK), c = n.chunks.get(i);
    if (c) disk.read(out.subarray(0, c.len), c.at);
    return out;
  };
  const handle = h => opens.has(h) ? opens.get(h) : fail('EBADF');

  function truncate(ino, size) {
    if (size < 0) fail('EINVAL');
    commit([['trunc', ino, size], meta(ino, { size, mtime: now() })]);
  }

  const api = {
    open(cred, path, flags, mode) {
      const acc = flags & 3, creat = flags & 0o100, excl = flags & 0o200;
      let r = walk(path, cred, !(flags & 0o400000) && !(creat && excl));
      if (r.redirect) return r;
      if (r.ino === undefined) {
        if (!creat) fail('ENOENT');
        const ino = create(path.endsWith('/') ? fail('EISDIR') : r.path, cred, IFREG | (mode & 0o7777));
        r = { ino };
      } else {
        if (creat && excl) fail('EEXIST');
        const n = inodes.get(r.ino);
        if ((n.mode & IFMT) === IFLNK) fail('ELOOP');
        if (isDir(n) && (acc || flags & 0o1000)) fail('EISDIR');
        if (!isDir(n) && flags & 0o200000) fail('ENOTDIR');
        access(n, cred, (acc !== 1 ? 4 : 0) | (acc ? 2 : 0));
        if (flags & 0o1000 && acc) truncate(r.ino, 0);
      }
      opens.set(nextHandle, r.ino);
      return { handle: nextHandle++, mode: inodes.get(r.ino).mode };
    },
    release(cred, h) {
      const ino = handle(h);
      opens.delete(h);
      if (inodes.get(ino).nlink === 0 && !openInos().has(ino)) commit([['free', ino]]);
    },
    read(cred, h, off, len) {
      const n = inodes.get(handle(h));
      if (isDir(n)) fail('EISDIR');
      const out = new Uint8Array(Math.max(0, Math.min(len, n.size - off)));
      for (let done = 0; done < out.length;) {
        const i = Math.floor((off + done) / CHUNK), skip = (off + done) % CHUNK;
        const part = chunk(n, i).subarray(skip, skip + out.length - done);
        out.set(part, done);
        done += part.length;
      }
      return out;
    },
    write(cred, h, off, bytes, append) {
      const ino = handle(h), n = inodes.get(ino), pos = append ? n.size : off;
      if (!bytes.length) return { count: 0, pos };
      const first = Math.floor(pos / CHUNK), last = Math.floor((pos + bytes.length - 1) / CHUNK);
      const size = Math.max(n.size, pos + bytes.length), parts = [], ops = [];
      let total = 0;
      for (let i = first; i <= last; i++) {
        const buf = chunk(n, i), from = Math.max(pos, i * CHUNK), to = Math.min(pos + bytes.length, (i + 1) * CHUNK);
        buf.set(bytes.subarray(from - pos, to - pos), from - i * CHUNK);
        const len = Math.min(CHUNK, size - i * CHUNK);
        ops.push(['chunk', ino, i, total, len]);
        parts.push(buf.subarray(0, len));
        total += len;
      }
      const data = new Uint8Array(total);
      parts.reduce((at, p) => (data.set(p, at), at + p.length), 0);
      commit([...ops, meta(ino, { size, mtime: now() })], data);
      return { count: bytes.length, pos: pos + bytes.length };
    },
    fstat: (cred, h) => stat(handle(h)),
    stat(cred, path, follow) {
      const r = found(path, cred, follow);
      return r.redirect ? r : stat(r.ino);
    },
    ftruncate(cred, h, size) { truncate(handle(h), size); },
    fsync() { disk.flush(); },
    readdir(cred, h) {
      const ino = handle(h), n = inodes.get(ino);
      if (!isDir(n)) fail('ENOTDIR');
      return [['.', ino], ['..', n.parent], ...n.entries].map(([name, i]) => ({ name, ino: i, mode: inodes.get(i).mode }));
    },
    // whole executable, with the permission check exec needs
    exec(cred, path) {
      const r = found(path, cred, true);
      if (r.redirect) fail('EACCES');
      const n = inodes.get(r.ino);
      if (isDir(n)) fail('EACCES');
      access(n, cred, 1);
      const out = new Uint8Array(n.size);
      for (let i = 0; i * CHUNK < n.size; i++) out.set(chunk(n, i).subarray(0, n.size - i * CHUNK), i * CHUNK);
      return out;
    },
    mkdir(cred, path, mode) {
      const r = walk(path, cred, false);
      if (r.redirect) return r;
      create(r.path, cred, IFDIR | (mode & 0o7777));
    },
    symlink(cred, target, path) {
      if (!target) fail('ENOENT');
      create(path, cred, IFLNK | 0o777, { target, size: enc.encode(target).length });
    },
    readlink(cred, path) {
      const r = found(path, cred, false);
      if (r.redirect) return r;
      return inodes.get(r.ino).target ?? fail('EINVAL');
    },
    link(cred, from, to) {
      const a = found(from, cred, false);
      if (a.redirect) fail('EXDEV');
      const n = inodes.get(a.ino);
      if (isDir(n)) fail('EPERM');
      const b = entry(to, cred);
      if (b.ino !== undefined) fail('EEXIST');
      commit([['link', b.dir, b.name, a.ino], meta(a.ino, { nlink: n.nlink + 1 })]);
    },
    unlink(cred, path, rmdir) {
      const r = walk(path, cred, false);
      if (r.redirect) return r;
      const e = entry(path, cred);
      if (e.ino === undefined) fail('ENOENT');
      pinned(e);
      sticky(e, cred);
      const n = inodes.get(e.ino), dir = isDir(n);
      if (dir && !rmdir) fail('EISDIR');
      if (!dir && rmdir) fail('ENOTDIR');
      if (dir && n.entries.size) fail('ENOTEMPTY');
      commit([['unlink', e.dir, e.name],
        meta(e.dir, { mtime: now(), nlink: inodes.get(e.dir).nlink - (dir ? 1 : 0) }),
        ...dropOps(e.ino, dir ? 0 : n.nlink - 1)]);
    },
    rename(cred, from, to) {
      const a = entry(from, cred), b = entry(to, cred);
      if (a.ino === undefined) fail('ENOENT');
      pinned(a);
      sticky(a, cred);
      if (a.ino === b.ino) return;
      const src = inodes.get(a.ino), dir = isDir(src), ops = [];
      for (let p = b.dir; dir; p = inodes.get(p).parent) {
        if (p === a.ino) fail('EINVAL');
        if (p === 1) break;
      }
      let replacedDir = 0;
      if (b.ino !== undefined) {
        sticky(b, cred);
        const old = inodes.get(b.ino);
        if (isDir(old) !== dir) fail(dir ? 'ENOTDIR' : 'EISDIR');
        if (dir && old.entries.size) fail('ENOTEMPTY');
        replacedDir = dir ? 1 : 0;
        ops.push(...dropOps(b.ino, dir ? 0 : old.nlink - 1));
      }
      const links = new Map([[a.dir, inodes.get(a.dir).nlink], [b.dir, inodes.get(b.dir).nlink]]);
      if (dir) { links.set(a.dir, links.get(a.dir) - 1); links.set(b.dir, links.get(b.dir) + 1 - replacedDir); }
      ops.push(['unlink', a.dir, a.name], ['link', b.dir, b.name, a.ino], meta(a.ino, { parent: b.dir }));
      for (const [d, nlink] of links) ops.push(meta(d, { nlink, mtime: now() }));
      commit(ops);
    },
    chmod(cred, path, mode) {
      const r = found(path, cred, true);
      if (r.redirect) fail('EPERM');
      const n = inodes.get(r.ino);
      if (cred.uid && cred.uid !== n.uid) fail('EPERM');
      commit([meta(r.ino, { mode: (n.mode & IFMT) | (mode & 0o7777) })]);
    },
    chown(cred, path, uid, gid, follow) {
      const r = found(path, cred, follow);
      if (r.redirect || cred.uid) fail('EPERM');
      const n = inodes.get(r.ino);
      commit([meta(r.ino, { uid: uid < 0 ? n.uid : uid, gid: gid < 0 ? n.gid : gid })]);
    },
  };

  // Bytes of the image that a compaction would keep (roughly).
  const liveBytes = () => [...inodes.values()].reduce((s, n) => s + 200 + [...n.chunks.values()].reduce((t, c) => t + c.len, 0), 0);
  // Write an equivalent image with no dead records. Call only with nothing open.
  function compact(target) {
    const out = format(target);
    for (const [ino] of inodes) out.commit([meta(ino, {})]);
    for (const [ino, n] of inodes) {
      for (const [name, child] of n.entries) out.commit([['link', ino, name, child]]);
      for (const [i, c] of n.chunks) out.commit([['chunk', ino, i, 0, c.len]], chunk(n, i).subarray(0, c.len));
    }
    target.flush();
  }

  return { ...api, commit, compact, liveBytes, imageBytes: () => end };
}
return { format, mount };
