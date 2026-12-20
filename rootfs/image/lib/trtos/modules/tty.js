// Terminal line discipline: the part of a pty both ends share. create() -> tty, one per pty pair (see pty.js for the files).
// Master side: tty.fromMaster(bytes) is what the terminal types, tty.toMaster(len) (async) what the program wrote and the echo.
// Slave side: tty.read(len) (async, honours ICANON / VMIN / VTIME) and tty.write(bytes) (async, output processing).
// Waiting: tty.watch(cb) -> unwatch; cb runs once at the next change (same contract as file objects' watch).
// Settings: tty.get(view, ptr) / tty.set(view, ptr, mode) move a Linux `struct termios` (36 bytes); tty.winsize(view, ptr, set).
// No signals exist, so with ISIG the INTR/QUIT/SUSP characters are recognised (echoed, and they flush input) but signal nobody.
// Not implemented: IXON/IXOFF flow control, column tracking (erasing a tab erases one cell), baud rates, parity.
function init({ abi: { C }, fail }) {
  const OUT_MAX = 65536, IN_MAX = 65536, LINE_MAX = 4095, CHUNK = 1024, NL = 10, CR = 13;
  const sleep = ms => new Promise(ok => setTimeout(ok, ms));

  function create() {
    const cc = new Uint8Array(C.NCCS);
    Object.entries({ VINTR: 3, VQUIT: 28, VERASE: 127, VKILL: 21, VEOF: 4, VMIN: 1, VSTART: 17, VSTOP: 19, VSUSP: 26,
      VREPRINT: 18, VWERASE: 23, VLNEXT: 22 }).forEach(([k, v]) => { cc[C[k]] = v; });
    const t = { iflag: C.ICRNL, oflag: C.OPOST | C.ONLCR, cflag: C.B38400 | C.CS8 | C.CREAD,
      lflag: C.ISIG | C.ICANON | C.ECHO | C.ECHOE | C.ECHOK | C.ECHOCTL | C.ECHOKE | C.IEXTEN,
      rows: 24, cols: 80, xpix: 0, ypix: 0,
      masterOpen: true, slaves: 0, opened: false,      // pty.js keeps these
      out: [],                                         // bytes for the master
      chunks: [] };                                    // readable input: { b: [bytes], line }; an empty line chunk is end of file
    let line = [], literal = false, listeners = new Set();   // line: the line being edited, as { b: [bytes], w: echoed cells }
    const changed = () => { const l = listeners; listeners = new Set(); for (const f of l) f(); };
    const watch = cb => { listeners.add(cb); return () => listeners.delete(cb); };
    const wait = () => new Promise(ok => watch(ok));
    const is = (c, i) => cc[i] !== 0 && c === cc[i];
    const flag = (word, bit) => (t[word] & bit) !== 0;

    // ---- output: slave write and echo, towards the master
    const post = c => !flag('oflag', C.OPOST) ? [c] : c === NL && flag('oflag', C.ONLCR) ? [CR, NL]
      : c === CR && flag('oflag', C.OCRNL) ? [NL] : [c];
    const emit = bytes => { for (const c of bytes) t.out.push(c); };
    const echo = c => {
      if (c === NL) { if (flag('lflag', C.ECHO) || flag('lflag', C.ECHONL)) emit(post(NL)); return; }
      if (!flag('lflag', C.ECHO)) return;
      if (c !== 9 && (c < 32 || c === 127) && flag('lflag', C.ECHOCTL)) emit([94, c === 127 ? 63 : c + 64]);
      else emit([c]);
    };
    const cells = c => c !== 9 && (c < 32 || c === 127) && flag('lflag', C.ECHOCTL) && flag('lflag', C.ECHO) ? 2 : 1;

    // ---- input: bytes typed at the master
    const avail = () => t.chunks.reduce((n, ch) => n + ch.b.length, 0);
    const commit = eof => {
      const b = line.flatMap(e => e.b);
      line = [];
      if (b.length || eof) t.chunks.push({ b, line: true });
    };
    function erase() {
      const e = line.pop();
      if (!e) return;
      if (flag('lflag', C.ECHO)) {
        if (flag('lflag', C.ECHOE)) emit('\b \b'.repeat(e.w).split('').map(ch => ch.charCodeAt(0)));
        else echo(cc[C.VERASE]);
      }
    }
    function werase() {
      while (line.length && line[line.length - 1].b[0] === 32) erase();
      while (line.length && line[line.length - 1].b[0] !== 32) erase();
    }
    function kill() {
      if (flag('lflag', C.ECHOKE)) while (line.length) erase();
      else { line = []; if (flag('lflag', C.ECHOK) && flag('lflag', C.ECHO)) emit(post(NL)); }
    }
    function store(c) {                                  // c is a data byte now
      if (flag('lflag', C.ICANON)) {
        if (c >= 0x80 && c < 0xc0 && line.length && line[line.length - 1].b[0] >= 0xc0) { line[line.length - 1].b.push(c); echo(c); return; }
        if (line.length >= LINE_MAX) return;
        line.push({ b: [c], w: cells(c) });
      } else {
        const last = t.chunks[t.chunks.length - 1];
        if (avail() >= IN_MAX) return;
        if (last && !last.line) last.b.push(c); else t.chunks.push({ b: [c], line: false });
      }
      echo(c);
    }
    function inputByte(c) {
      if (flag('iflag', C.ISTRIP)) c &= 127;
      if (c === CR) { if (flag('iflag', C.IGNCR)) return; if (flag('iflag', C.ICRNL)) c = NL; }
      else if (c === NL && flag('iflag', C.INLCR)) c = CR;
      if (literal) { literal = false; return store(c); }
      const ext = flag('lflag', C.IEXTEN);
      if (ext && is(c, C.VLNEXT)) { literal = true; if (flag('lflag', C.ECHO) && flag('lflag', C.ECHOCTL)) emit([94, 8]); return; }
      if (flag('lflag', C.ISIG) && (is(c, C.VINTR) || is(c, C.VQUIT) || is(c, C.VSUSP))) {
        if (!flag('lflag', C.NOFLSH)) { t.chunks = []; line = []; }
        echo(c);
        return;
      }
      if (!flag('lflag', C.ICANON)) return store(c);
      if (is(c, C.VERASE)) return erase();
      if (ext && is(c, C.VWERASE)) return werase();
      if (is(c, C.VKILL)) return kill();
      if (is(c, C.VEOF)) return commit(true);
      if (c === NL || is(c, C.VEOL) || (ext && is(c, C.VEOL2))) {
        if (line.length < LINE_MAX) line.push({ b: [c], w: 0 });
        echo(c);
        return commit(false);
      }
      store(c);
    }
    function fromMaster(bytes) {
      for (const c of bytes) inputByte(c);
      changed();
    }

    // ---- reading
    function take(len) {                                 // up to len bytes across chunks
      const out = [];
      while (out.length < len && t.chunks.length) {
        const ch = t.chunks[0];
        out.push(...ch.b.splice(0, len - out.length));
        if (!ch.b.length) t.chunks.shift();
      }
      return out;
    }
    const readable = () => flag('lflag', C.ICANON) ? t.chunks.length > 0
      : cc[C.VMIN] > 0 ? avail() >= cc[C.VMIN] : avail() > 0;
    async function read(len) {
      if (!len) return new Uint8Array(0);
      let deadline = 0;
      for (;;) {
        if (flag('lflag', C.ICANON)) {
          const ch = t.chunks[0];
          if (ch) {                                      // one line (or the rest of it) per read; an empty line chunk is EOF
            const b = ch.b.splice(0, len);
            if (!ch.b.length) t.chunks.shift();
            return Uint8Array.from(b);
          }
        } else if (readable()) return Uint8Array.from(take(len));
        else if (!cc[C.VMIN]) {
          if (!cc[C.VTIME]) return new Uint8Array(0);    // VMIN = VTIME = 0: poll
          deadline = deadline || Date.now() + cc[C.VTIME] * 100;
          if (Date.now() >= deadline) return new Uint8Array(0);
        }
        if (!t.masterOpen) return Uint8Array.from(take(len));
        let off;
        await Promise.race([new Promise(ok => { off = watch(ok); }), deadline ? sleep(Math.max(0, deadline - Date.now())) : new Promise(() => {})]);
        off();
      }
    }
    async function toMaster(len) {
      while (!t.out.length) {
        if (t.opened && !t.slaves) fail('EIO');
        await wait();
      }
      const b = Uint8Array.from(t.out.splice(0, len));
      changed();
      return b;
    }
    async function write(bytes) {
      for (let i = 0; i < bytes.length; i += CHUNK) {
        while (t.out.length > OUT_MAX - 2 * CHUNK) {
          if (!t.masterOpen) fail('EIO');
          await wait();
        }
        if (!t.masterOpen) fail('EIO');
        for (const c of bytes.subarray(i, i + CHUNK)) emit(post(c));
        changed();
      }
      return bytes.length;
    }

    // ---- termios and window size
    const span = (view, ptr, n) => { if (ptr < 0 || ptr + n > view.byteLength) fail('EFAULT'); };
    function get(view, ptr) {
      span(view, ptr, 36);
      [t.iflag, t.oflag, t.cflag, t.lflag].forEach((v, i) => view.setUint32(ptr + i * 4, v >>> 0, true));
      view.setUint8(ptr + 16, 0);
      cc.forEach((v, i) => view.setUint8(ptr + 17 + i, v));
      return 0;
    }
    function set(view, ptr, mode) {                      // mode: 'now', 'drain' (same here) or 'flush'
      span(view, ptr, 36);
      const was = flag('lflag', C.ICANON);
      [t.iflag, t.oflag, t.cflag, t.lflag] = [0, 1, 2, 3].map(i => view.getUint32(ptr + i * 4, true));
      for (let i = 0; i < C.NCCS; i++) cc[i] = view.getUint8(ptr + 17 + i);
      if (mode === 'flush') { t.chunks = []; line = []; }
      if (was && !flag('lflag', C.ICANON) && line.length) { t.chunks.push({ b: line.flatMap(e => e.b), line: false }); line = []; }
      changed();
      return 0;
    }
    function winsize(view, ptr, set) {
      span(view, ptr, 8);
      if (set) [t.rows, t.cols, t.xpix, t.ypix] = [0, 1, 2, 3].map(i => view.getUint16(ptr + i * 2, true));
      else [t.rows, t.cols, t.xpix, t.ypix].forEach((v, i) => view.setUint16(ptr + i * 2, v, true));
      return 0;
    }
    function flush(which) {                              // TCFLSH argument: TCIFLUSH, TCOFLUSH or TCIOFLUSH
      if (which !== C.TCIFLUSH && which !== C.TCOFLUSH && which !== C.TCIOFLUSH) fail('EINVAL');
      if (which !== C.TCOFLUSH) { t.chunks = []; line = []; }
      if (which !== C.TCIFLUSH) t.out.length = 0;
      changed();
      return 0;
    }
    const pending = () => flag('lflag', C.ICANON) ? (t.chunks[0] ? t.chunks[0].b.length : 0) : avail();

    return Object.assign(t, { fromMaster, toMaster, read, write, readable, watch, changed, get, set, winsize, flush, pending, span,
      room: () => t.out.length <= OUT_MAX - 2 * CHUNK });
  }
  return { create };
}
return { trtos_abi_version: 2, init };
