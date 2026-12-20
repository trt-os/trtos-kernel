// Kernel stub. Loads the /boot core, mounts the root image, then loads modules from inside it.
if (!crossOriginIsolated) throw Error('page is not cross-origin isolated (COOP/COEP headers missing)');
const { readFile } = trtos_ctx;
const ABI_VERSION = 2;
const AsyncFunction = (async () => {}).constructor;
const decode = b => new TextDecoder().decode(b);
const core = async name => decode(await readFile('/boot/trtos_core/' + name + '.js'));
const load = async (code, ctx) => new AsyncFunction('trtos_ctx', code)(ctx);
const fail = code => { throw Object.assign(Error(code), { trtos_errno: code }); };

const abi = await load(await core('trtos_abi'));
const fsSource = 'const trtos_fs_lib = (() => {' + await core('trtosfs') + '})();\n' + await core('trtos_fs_worker');
const fsUrl = URL.createObjectURL(new Blob([fsSource], { type: 'text/javascript' }));
const fsWorker = new Worker(fsUrl, { name: 'trtos_fs' });
const pending = new Map();
let nextId = 1;
fsWorker.onmessage = ({ data }) => {
  const p = pending.get(data.trtos_id);
  pending.delete(data.trtos_id);
  if (data.message === undefined) p.ok(data.value);
  else p.no(Object.assign(Error('rootfs: ' + data.message), { trtos_errno: data.errno }));
};
fsWorker.onerror = e => { for (const p of pending.values()) p.no(Error('fs worker: ' + e.message)); };
const rootfs = (op, args) => new Promise((ok, no) => {
  pending.set(nextId, { ok, no });
  fsWorker.postMessage({ trtos_id: nextId++, op, args });
});

let modules = {};
const destroy = () => {
  modules.proc?.killAll();
  modules.input?.destroy();
  modules.fb?.destroy();
  fsWorker.terminate();                       // releases the image lock
};
try {
  const opfs = await load(await core('trtos_opfsfs'), { fail });
  const mounts = { '/boot': opfs(['boot']), '/mnt/opfs': opfs([]) };
  await rootfs('trtos_mount', [[...Object.keys(mounts), '/dev/console', '/dev/fb0', '/dev/input0', '/dev/ptmx']]);
  const devices = new Map();                  // path -> () => file object
  const vfs = await load(await core('trtos_vfs'), { abi, rootfs, mounts, devices, fail });
  const root = { uid: 0, gid: 0 };
  const source = async name => decode(await vfs.exec(root, '/lib/trtos/modules/' + name + '.js').catch(e => {
    throw Error('module ' + name + ': ' + e.message);
  }));
  // modules export { trtos_abi_version, init(ctx) }
  const module = async (name, ctx) => {
    // exec() wants the x bit, so modules are installed 0755
    const m = await load(await source(name));
    if (m.trtos_abi_version !== ABI_VERSION) throw Error('module ' + name + ' has the wrong ABI version');
    return (modules[name] = m.init({ abi, vfs, fail, ...ctx }));
  };
  const fb = await module('fb', { devices });
  const { base } = await module('devices', { devices, fb });
  await module('input', { devices, fb, base });
  const pipe = await module('pipe', { base });
  const tty = await module('tty', {});
  await module('pty', { devices, base, tty });
  const proc = await module('proc', { workerSource: await source('proc_worker') });
  const syscall = await module('syscall', { proc, pipe });
  proc.setHandler(syscall.handle);
  await proc.boot('/sbin/init', '/dev/console');
} catch (e) {
  destroy();
  throw e;
}
