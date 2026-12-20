// The dynamic linker. Runs inside a process Worker, only for wasm files that have a `dylink.0` section (position
// independent programs and shared libraries, as produced by clang -fPIC / wasm-ld -pie / -shared). Plain wasm files
// never get here. Returns { link(image) -> { start } }.
const { syscall, memory, abi, readFile } = trtos_proc;
const BASE = 1024;                 // the first 1 KiB is scratch for readFile; the stack starts here
const STACK_SIZE = 128 * 1024;
const LIB_DIR = '/lib/';
const align = (n, to) => (n + to - 1) & ~(to - 1);

// dylink.0: subsection 1 = memory and table size and alignment (log2), 2 = needed library names
function parse(path, bytes) {
  const module = new WebAssembly.Module(bytes);
  const [section] = WebAssembly.Module.customSections(module, 'dylink.0');
  if (!section) throw Error(path + ': not a dynamic module (no dylink.0)');
  const b = new Uint8Array(section), info = { path, module, memsize: 0, memalign: 0, tablesize: 0, tablealign: 0, needed: [] };
  let i = 0;
  const leb = () => { let r = 0, s = 0, x; do { x = b[i++]; r |= (x & 127) << s; s += 7; } while (x & 128); return r >>> 0; };
  while (i < b.length) {
    const kind = b[i++], end = leb() + i;
    if (kind === 1) { info.memsize = leb(); info.memalign = leb(); info.tablesize = leb(); info.tablealign = leb(); }
    else if (kind === 2) for (let n = leb(); n > 0; n--) { const len = leb(); info.needed.push(new TextDecoder().decode(b.subarray(i, i + len))); i += len; }
    i = end;
  }
  return info;
}

// dependencies first; `needed` names are looked up in /lib
function collect(info, order, active) {
  if (active.has(info.path)) throw Error('library dependency cycle at ' + info.path);
  active.add(info.path);
  for (const name of info.needed) {
    const path = name.startsWith('/') ? name : LIB_DIR + name.split('/').pop();
    if (order.some(m => m.path === path)) continue;
    collect(parse(path, readFile(path)), order, active);
  }
  active.delete(info.path);
  order.push(info);
}

async function link(image) {
  const order = [];
  collect(parse('(program)', image), order, new Set());

  // memory: stack, then each module's data. table: slot 0 stays empty so a null function pointer traps.
  const sp = new WebAssembly.Global({ value: 'i32', mutable: true }, BASE + STACK_SIZE);
  let mem = BASE + STACK_SIZE, tab = 1;
  for (const m of order) {
    m.base = align(mem, 1 << m.memalign); mem = m.base + m.memsize;
    m.tbase = align(tab, 1 << m.tablealign); tab = m.tbase + m.tablesize;
  }
  if (mem > memory.buffer.byteLength) memory.grow(Math.ceil((mem - memory.buffer.byteLength) / 65536));
  const table = new WebAssembly.Table({ element: 'anyfunc', initial: tab });

  const funcs = new Map(), data = new Map();         // exported symbol -> function, address
  const got = { 'GOT.mem': new Map(), 'GOT.func': new Map() };   // symbol -> i32 global
  const slotOf = fn => { const slot = table.grow(1); table.set(slot, fn); return slot; };
  const resolve = (kind, name, value) => { const e = got[kind].get(name); if (e) { e.global.value = value; e.done = true; } };
  // an entry is filled at once when an earlier module already defines the symbol, else when the defining module loads
  const entry = (kind, name) => {
    if (!got[kind].has(name)) {
      got[kind].set(name, { global: new WebAssembly.Global({ value: 'i32', mutable: true }, 0), done: false });
      if (kind === 'GOT.mem' && data.has(name)) resolve(kind, name, data.get(name));
      if (kind === 'GOT.func' && funcs.has(name)) resolve(kind, name, slotOf(funcs.get(name)));
    }
    return got[kind].get(name);
  };

  for (const m of order) {
    const env = {
      memory, __indirect_function_table: table, __stack_pointer: sp, trtos_syscall: syscall,
      __memory_base: new WebAssembly.Global({ value: 'i32' }, m.base),
      __table_base: new WebAssembly.Global({ value: 'i32' }, m.tbase),
    };
    const imports = { env };
    for (const { module: space, name, kind } of WebAssembly.Module.imports(m.module)) {
      if (space === 'env') {
        if (name in env) continue;
        if (kind !== 'function' || !funcs.has(name)) throw Error(m.path + ': undefined symbol ' + name);
        env[name] = funcs.get(name);
      } else if (space in got) (imports[space] ??= {})[name] = entry(space, name).global;
      else throw Error(m.path + ': unknown import ' + space + '.' + name);
    }
    const { exports } = await WebAssembly.instantiate(m.module, imports);
    m.exports = exports;
    for (const [name, value] of Object.entries(exports)) {
      if (name.startsWith('__wasm_')) continue;
      if (typeof value === 'function') {
        if (!funcs.has(name)) funcs.set(name, value);
        if (got['GOT.func'].has(name)) resolve('GOT.func', name, slotOf(value));
      } else if (value instanceof WebAssembly.Global) {      // data symbol: offset from the module's base
        data.set(name, value.value + m.base);
        resolve('GOT.mem', name, value.value + m.base);
      }
    }
    if (m.exports.__wasm_apply_data_relocs) m.exports.__wasm_apply_data_relocs();
    if (m.exports.__wasm_call_ctors) m.exports.__wasm_call_ctors();
  }
  for (const kind in got)
    for (const [name, e] of got[kind]) if (!e.done) throw Error('undefined symbol ' + name);
  const program = order[order.length - 1];
  if (!program.exports.trtos_start) throw Error('program has no trtos_start');
  return { start: () => program.exports.trtos_start() };
}

return { link };
