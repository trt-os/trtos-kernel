// Runs inside each process Worker. Executes a wasm binary or a JS program. A wasm file with a `dylink.0` section is
// handed to the dynamic linker, the stored script /lib/trtos/ld.js; any other wasm file is instantiated as it is.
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
    const AsyncFunction = (async () => {}).constructor;
    // whole file through the file syscalls; uses the scratch bytes below 1024 and the memory from 1024 up as a buffer
    const readFile = path => {
      const { SYS, C } = abi, name = new TextEncoder().encode(path + "\0");
      new Uint8Array(memory.buffer).set(name, 512);
      const fd = syscall(SYS.openat, C.AT_FDCWD, 512, C.O_RDONLY, 0);
      if (fd < 0) throw Error("cannot open " + path + ": error " + -fd);
      syscall(SYS.fstat, fd, 256);
      const size = new DataView(memory.buffer).getUint32(256 + 20, true);
      if (1024 + size > memory.buffer.byteLength) memory.grow(Math.ceil((1024 + size - memory.buffer.byteLength) / 65536));
      for (let got = 0, n; got < size; got += n)
        if ((n = syscall(SYS.read, fd, 1024 + got, size - got)) <= 0) throw Error("cannot read " + path);
      syscall(SYS.close, fd);
      return new Uint8Array(memory.buffer, 1024, size).slice();
    };
    if (image[0] === 0 && image[1] === 0x61 && image[2] === 0x73 && image[3] === 0x6d) {
      if (WebAssembly.Module.customSections(await WebAssembly.compile(image), "dylink.0").length) {
        const ld = await new AsyncFunction("trtos_proc", new TextDecoder().decode(readFile("/lib/trtos/ld.js")))({ syscall, memory, abi, readFile });
        (await ld.link(image)).start();
      } else {
        const env = { memory, trtos_syscall: syscall };
        const { instance } = await WebAssembly.instantiate(image, { env });
        instance.exports.trtos_start();
      }
    } else {
      let brk = 1024;
      const alloc = n => { const ptr = brk; brk += (n + 7) & ~7; return ptr; };
      const str = s => {                       // copy a JS string into process memory
        const b = new TextEncoder().encode(s + "\0"), ptr = alloc(b.length);
        new Uint8Array(memory.buffer).set(b, ptr);
        return ptr;
      };
      await new AsyncFunction('trtos_proc', new TextDecoder().decode(image))({ syscall, str, alloc, memory, abi });
    }
    syscall(abi.SYS.exit, 0);
  } catch (e) {
    postMessage({ trtos_type: 'trtos_crash', message: String(e && e.message || e) });
  }
};
