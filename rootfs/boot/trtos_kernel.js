// Kernel stub: loads the kernel libraries and starts /sbin/init. Resolves once init makes a syscall.
if (!crossOriginIsolated) throw Error('page is not cross-origin isolated (COOP/COEP headers missing)');
const { readFile } = trtos_ctx;
const text = async path => new TextDecoder().decode(await readFile(path));
const load = async (name, ctx) => {
  const AsyncFunction = (async () => {}).constructor;
  return new AsyncFunction('trtos_kctx', await text('/lib/trtos/kernel/' + name + '.js'))(ctx);
};
const abi = await load('trtos_abi');
const fb = await load('fb', { abi });
const vfs = await load('vfs', { abi, fb });
const proc = await load('proc', { abi, readFile, workerSource: await text('/lib/trtos/kernel/proc_worker.js') });
const syscall = await load('syscall', { abi, vfs, proc });
proc.setHandler(syscall.handle);
try {
  await proc.boot('/sbin/init', vfs.consoleFds());
} catch (e) {
  proc.killAll();
  fb.destroy();
  throw e;
}
