// Display driver: one RGBA8888 canvas filling the window. Resolution = window size in device pixels at first open.
function init() {
  let canvas, context, image;
  const fb = { width: 0, height: 0, size: 0, open, write, destroy: () => canvas && canvas.remove() };
  function open() {
    if (canvas) return;
    fb.width = Math.max(1, Math.round(innerWidth * devicePixelRatio));
    fb.height = Math.max(1, Math.round(innerHeight * devicePixelRatio));
    fb.size = fb.width * fb.height * 4;
    canvas = Object.assign(document.createElement('canvas'), { id: 'trtos_fb0', width: fb.width, height: fb.height });
    // contain: a later window resize letterboxes the picture instead of distorting it
    canvas.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;object-fit:contain;background:#000';
    context = canvas.getContext('2d');
    image = context.createImageData(fb.width, fb.height);
    document.body.replaceChildren(canvas);
  }
  function write(offset, bytes) {
    if (!bytes.length) return;
    image.data.set(bytes, offset);
    const row = fb.width * 4, first = Math.floor(offset / row), last = Math.floor((offset + bytes.length - 1) / row);
    context.putImageData(image, 0, 0, 0, first, fb.width, last - first + 1);   // repaint only touched rows
  }
  return fb;
}
return { trtos_abi_version: 1, init };
