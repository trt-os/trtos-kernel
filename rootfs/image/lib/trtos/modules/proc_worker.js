// Runs inside each process Worker. Executes a wasm binary or a JS program.
onmessage = async ({ data }) => {
  if (data.trtos_type !== 'trtos_exec') return;
  onmessage = null;
  const { image, memory, ctl, abi } = data;
  const syscall = (nr, ...args) => {
    Atomics.store(ctl, 0, 0);
    postMessage({ trtos_type: 'trtos_syscall', nr, args: Array.from({ length: 5 }, (_, i) => args[i] | 0) });
    Atomics.wait(ctl, 0, 0);
    return Atomics.load(ctl, 1);
  };
  try {
    if (image[0] === 0 && image[1] === 0x61 && image[2] === 0x73 && image[3] === 0x6d) {
      const env = { memory, trtos_syscall: syscall };
      const { instance } = await WebAssembly.instantiate(image, { env });
      instance.exports.trtos_start();
    } else {
      let brk = 1024;
      const alloc = n => { const ptr = brk; brk += (n + 7) & ~7; return ptr; };
      const str = s => {                       // copy a JS string into process memory
        const b = new TextEncoder().encode(s + "\0"), ptr = alloc(b.length);
        new Uint8Array(memory.buffer).set(b, ptr);
        return ptr;
      };
      const AsyncFunction = (async () => {}).constructor;
      await new AsyncFunction('trtos_proc', new TextDecoder().decode(image))({ syscall, str, alloc, memory, abi });
    }
    syscall(abi.SYS.exit, 0);
  } catch (e) {
    postMessage({ trtos_type: 'trtos_crash', message: String(e && e.message || e) });
  }
};
