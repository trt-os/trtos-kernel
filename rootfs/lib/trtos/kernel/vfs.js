// Device files only, so far. A file object is { write(bytes) -> n|-errno, ioctl(req, view, ptr) -> n|-errno }.
const { abi: { E, C }, fb } = trtos_kctx;
const devices = {
  '/dev/console': () => ({
    write: bytes => { console.log('trtos_console:', new TextDecoder().decode(bytes)); return bytes.length; },
    ioctl: () => -E.ENOTTY,
  }),
  '/dev/fb0': () => {
    fb.open();
    let pos = 0;
    return {
      write: bytes => {
        if (bytes.length && pos >= fb.size) return -E.ENOSPC;
        const part = bytes.subarray(0, fb.size - pos);
        fb.write(pos, part);
        pos += part.length;
        return part.length;
      },
      ioctl: (request, view, ptr) => {
        if (request !== C.TRTOS_FBIOGET_SIZE) return -E.ENOTTY;
        if (ptr < 0 || ptr + 8 > view.byteLength) return -E.EFAULT;
        view.setUint32(ptr, fb.width, true);
        view.setUint32(ptr + 4, fb.height, true);
        return 0;
      },
    };
  },
};
const open = path => Object.hasOwn(devices, path) ? devices[path]() : null;
return { open, consoleFds: () => { const c = open('/dev/console'); return [c, c, c]; } };
