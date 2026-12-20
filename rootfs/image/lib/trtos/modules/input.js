// Input: /dev/input0 delivers pointer and keyboard events as 16-byte records { i32 type, x, y, code } (see abi.md).
// Pointer coordinates are framebuffer pixels; pointer events are dropped until the framebuffer has been opened.
// Key codes: Unicode code point for printable keys, ASCII for Enter/Tab/Backspace/Escape/Delete, TRTOS_KEY_* for arrows.
function init({ abi: { C }, devices, fb, base, fail }) {
  const MAX = 256, queue = [], stop = new AbortController();
  const on = (type, fn) => addEventListener(type, fn, { signal: stop.signal });
  let watchers = new Set();
  const wake = () => { const w = watchers; watchers = new Set(); for (const f of w) f(); };
  function push(type, x, y, code) {
    const last = queue[queue.length - 1];
    if (type === C.TRTOS_EV_MOTION && last && last[0] === type) { last[1] = x; last[2] = y; }   // coalesce motion
    else if (queue.length < MAX) queue.push([type, x, y, code]);
    wake();
  }
  const pointer = (type, e, code = 0) => {
    const at = fb.point(e.clientX, e.clientY);
    if (at) push(type, at[0], at[1], code);
  };
  const named = { Enter: 10, Backspace: 8, Tab: 9, Escape: 27, Delete: 127, ArrowLeft: C.TRTOS_KEY_LEFT,
    ArrowUp: C.TRTOS_KEY_UP, ArrowRight: C.TRTOS_KEY_RIGHT, ArrowDown: C.TRTOS_KEY_DOWN };
  const keyCode = e => Object.hasOwn(named, e.key) ? named[e.key] : [...e.key].length === 1 ? e.key.codePointAt(0) : 0;
  const key = (type, e) => { const code = keyCode(e); if (code) push(type, 0, 0, code); };
  on('pointermove', e => pointer(C.TRTOS_EV_MOTION, e));
  on('pointerdown', e => pointer(C.TRTOS_EV_BUTTON_DOWN, e, e.button));
  on('pointerup', e => pointer(C.TRTOS_EV_BUTTON_UP, e, e.button));
  on('contextmenu', e => e.preventDefault());
  on('keydown', e => key(C.TRTOS_EV_KEY_DOWN, e));
  on('keyup', e => key(C.TRTOS_EV_KEY_UP, e));

  devices.set('/dev/input0', () => base(0x1301, {
    async read(len) {
      if (len < 16) fail('EINVAL');
      while (!queue.length) await new Promise(ok => watchers.add(ok));
      const n = Math.min(queue.length, len >> 4), out = new Uint8Array(n * 16), v = new DataView(out.buffer);
      queue.splice(0, n).forEach((event, i) => event.forEach((x, j) => v.setInt32(i * 16 + j * 4, x, true)));
      return out;
    },
    write: () => fail('EINVAL'),
    poll: () => queue.length ? C.POLLIN : 0,
    watch: cb => { watchers.add(cb); return () => watchers.delete(cb); },
  }));
  return { destroy: () => stop.abort() };
}
return { trtos_abi_version: 2, init };
