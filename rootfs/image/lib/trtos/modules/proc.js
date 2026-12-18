// Process table. One process = one Worker + one shared wasm Memory + one control SAB.
function init({ abi, vfs, fail, workerSource }) {
  const url = URL.createObjectURL(new Blob([workerSource], { type: 'text/javascript' }));
  const table = new Map();   // pid -> process
  let nextPid = 1, handler, onBooted, onBootFail;

  function reply(p, value) {
    Atomics.store(p.ctl, 1, value);
    Atomics.store(p.ctl, 0, 1);
    Atomics.notify(p.ctl, 0);
  }
  async function closeFile(file) {
    if (--file.refs === 0) await file.release();
  }

  // files: the child's fds 0-2 (file objects or null); the child gets nothing else from the parent but its credentials
  async function spawn(path, parent, files) {
    const cred = parent.cred;
    const image = await vfs.exec(cred, path);
    const p = {
      pid: nextPid++, ppid: parent.pid, cred: { ...cred }, fds: files,
      exited: false, status: 0, waiter: null,
      memory: new WebAssembly.Memory({ initial: 64, maximum: 256, shared: true }),
      ctl: new Int32Array(new SharedArrayBuffer(8)),
      worker: new Worker(url, { name: 'trtos_proc ' + path }),
    };
    for (const f of p.fds) if (f) f.refs++;
    table.set(p.pid, p);
    const crash = message => {
      console.error('trtos_kernel: pid ' + p.pid + ' (' + path + ') crashed: ' + message);
      if (p.pid === 1 && onBootFail) onBootFail(Error('init crashed: ' + message));
      exit(p, 139);
    };
    p.worker.onerror = e => { e.preventDefault(); crash(e.message); };
    p.worker.onmessage = async ({ data }) => {
      if (data.trtos_type === 'trtos_crash') return crash(data.message);
      if (data.trtos_type !== 'trtos_syscall') return;
      if (p.pid === 1 && onBooted) { onBooted(); onBooted = onBootFail = null; }
      const result = await handler(p, data.nr, data.args);
      if (result !== undefined && !p.exited) reply(p, result);
    };
    p.worker.postMessage({ trtos_type: 'trtos_exec', image, memory: p.memory, ctl: p.ctl, abi });
    return p.pid;
  }

  // status is a Linux wait status: exit code << 8, or signal number
  function exit(p, status) {
    if (p.exited) return;
    p.exited = true;
    p.status = status;
    p.worker.terminate();
    for (const f of p.fds) if (f) closeFile(f).catch(e => console.error('trtos_kernel:', e));
    if (p.pid === 1) return console.error('trtos_kernel: panic: init exited, status ' + status);
    const parent = table.get(p.ppid);
    if (parent && parent.waiter) {
      const { pid, statusp, resolve } = parent.waiter;
      if (pid === -1 || pid === p.pid) { parent.waiter = null; resolve(reap(parent, p, statusp)); }
    }
  }
  function reap(parent, child, statusp) {
    table.delete(child.pid);
    if (statusp) new DataView(parent.memory.buffer).setInt32(statusp, child.status, true);
    return child.pid;
  }
  function wait(p, pid, statusp, nohang) {
    if (statusp < 0 || statusp + 4 > p.memory.buffer.byteLength) fail('EFAULT');
    const children = [...table.values()].filter(c => c.ppid === p.pid && (pid === -1 || c.pid === pid));
    if (!children.length) fail('ECHILD');
    const done = children.find(c => c.exited);
    if (done) return reap(p, done, statusp);
    if (nohang) return 0;
    return new Promise(resolve => { p.waiter = { pid, statusp, resolve }; });
  }

  async function boot(path, consolePath) {
    const cred = { uid: 0, gid: 0 };
    const console0 = await vfs.open(cred, consolePath, abi.C.O_RDWR, 0);
    await new Promise((ok, no) => {
      const timer = setTimeout(() => no(Error('init made no syscall')), 5000);
      onBooted = () => { clearTimeout(timer); ok(); };
      onBootFail = e => { clearTimeout(timer); no(e); };
      spawn(path, { pid: 0, cred }, [console0, console0, console0]).catch(onBootFail);
    });
  }

  return {
    boot, spawn, exit, wait, closeFile,
    setHandler: fn => { handler = fn; },
    killAll: () => { for (const p of table.values()) p.worker.terminate(); table.clear(); },
  };
}
return { trtos_abi_version: 2, init };
