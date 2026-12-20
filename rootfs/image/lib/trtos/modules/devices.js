// Registers /dev files. A device file object has the same methods as a vfs file object, plus optional
// poll() -> POLL* bits and watch(cb) -> unwatch (cb runs once on the next change); without them it is always ready.
// Returns { base }: the builder for device-like file objects, shared with the input and pipe modules.
function init({ abi: { C }, devices, fb, fail }) {
  const base = (rdev, extra) => ({
    refs: 1,
    stat: () => ({ ino: 0, mode: 0o020600, nlink: 1, uid: 0, gid: 0, size: 0, mtime: 0, rdev }),
    lseek: () => fail('ESPIPE'), readdir: () => fail('ENOTDIR'), truncate: () => fail('EINVAL'),
    sync: () => {}, ioctl: () => fail('ENOTTY'), release: () => {},
    ...extra,
  });
  devices.set('/dev/console', () => base(0x501, {
    read: () => new Uint8Array(0),
    write: bytes => { console.log('trtos_console:', new TextDecoder().decode(bytes)); return bytes.length; },
  }));
  devices.set('/dev/fb0', () => {
    fb.open();
    const f = base(0x1d00, {
      pos: 0,
      read: () => fail('EINVAL'),
      write: bytes => {
        if (bytes.length && f.pos >= fb.size) fail('ENOSPC');
        const part = bytes.subarray(0, fb.size - f.pos);
        fb.write(f.pos, part);
        f.pos += part.length;
        return part.length;
      },
      lseek: (off, whence) => {
        const to = off + (whence === C.SEEK_CUR ? f.pos : whence === C.SEEK_END ? fb.size : 0);
        return to < 0 ? fail('EINVAL') : (f.pos = to);
      },
      ioctl: async (request, view, ptr) => {
        if (request === C.TRTOS_FBIO_PRESENT) { await fb.present(); return 0; }
        if (request !== C.TRTOS_FBIOGET_SIZE) fail('ENOTTY');
        if (ptr < 0 || ptr + 8 > view.byteLength) fail('EFAULT');
        view.setUint32(ptr, fb.width, true);
        view.setUint32(ptr + 4, fb.height, true);
        return 0;
      },
    });
    return f;
  });
  return { base };
}
return { trtos_abi_version: 2, init };
