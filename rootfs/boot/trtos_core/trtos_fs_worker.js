// Root filesystem server. The worker is started with trtosfs.js prepended as `trtos_fs_lib`.
const IMG = 'trtos_root.img', NEW = IMG + '.new';
let fs;
const wrap = h => ({
  size: () => h.getSize(),
  read: (b, at) => h.read(b, { at }),
  write: (b, at) => h.write(b, { at }),
  truncate: n => h.truncate(n),
  flush: () => h.flush(),
});
async function start(mounts) {
  const root = await navigator.storage.getDirectory();
  const file = await root.getFileHandle(IMG);
  let h;                                         // exclusive: one tab at a time
  for (let tries = 0; !h; tries++) {             // retry: a just-terminated worker may still hold it
    try { h = await file.createSyncAccessHandle(); }
    catch (e) { if (tries === 10) throw e; await new Promise(ok => setTimeout(ok, 200)); }
  }
  fs = trtos_fs_lib.mount(wrap(h), mounts);
  await root.removeEntry(NEW).catch(() => {});   // leftover of an interrupted compaction
  if (fs.imageBytes() > 1 << 20 && fs.imageBytes() > 2 * fs.liveBytes()) {
    const tmp = await root.getFileHandle(NEW, { create: true });
    const t = await tmp.createSyncAccessHandle();
    fs.compact(wrap(t));
    t.close();
    h.close();
    await tmp.move(IMG);                         // replaces the old image in one step
    h = await (await root.getFileHandle(IMG)).createSyncAccessHandle();
    fs = trtos_fs_lib.mount(wrap(h), mounts);
  }
}
onmessage = async ({ data }) => {
  const { trtos_id: id, op, args } = data;
  try {
    const value = op === 'trtos_mount' ? await start(...args) : fs[op](...args);
    postMessage({ trtos_id: id, value });
  } catch (e) {
    postMessage({ trtos_id: id, errno: e.trtos_errno, message: e.name + ': ' + e.message });
  }
};
