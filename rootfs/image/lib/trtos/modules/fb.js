// Display driver: one RGBA8888 canvas filling the window. Resolution = window size in device pixels at first open.
// write() only fills a back buffer; nothing is shown until present(), which paints all rows written since the last
// present in one putImageData inside an animation frame. So the screen never shows half a frame, and present() doubles
// as the vsync wait: a program that presents once per frame runs at the display's rate.
function init() {
  let canvas, context, image, waiting = null, dirtyFirst = 0, dirtyEnd = 0;   // rows [dirtyFirst, dirtyEnd) differ from the screen
  const fb = { width: 0, height: 0, size: 0, open, write, present, point, destroy: () => canvas && canvas.remove() };
  function open() {
    if (canvas) return;
    fb.width = Math.max(1, Math.round(innerWidth * devicePixelRatio));
    fb.height = Math.max(1, Math.round(innerHeight * devicePixelRatio));
    fb.size = fb.width * fb.height * 4;
    canvas = Object.assign(document.createElement('canvas'), { id: 'trtos_fb0', width: fb.width, height: fb.height });
    // contain: a later window resize letterboxes the picture instead of distorting it
    canvas.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;object-fit:contain;background:#000;cursor:none';   // programs draw their own cursor
    context = canvas.getContext('2d', { alpha: false });   // opaque: cheaper to composite
    image = context.createImageData(fb.width, fb.height);
    dirtyFirst = fb.height;
    document.body.replaceChildren(canvas);
  }
  // window coordinates (CSS px) -> framebuffer pixels, undoing the letterboxing; null before the first open
  function point(clientX, clientY) {
    if (!canvas) return null;
    const scale = Math.min(innerWidth / fb.width, innerHeight / fb.height);
    const x = (clientX - (innerWidth - fb.width * scale) / 2) / scale, y = (clientY - (innerHeight - fb.height * scale) / 2) / scale;
    return [Math.min(fb.width - 1, Math.max(0, Math.floor(x))), Math.min(fb.height - 1, Math.max(0, Math.floor(y)))];
  }
  function write(offset, bytes) {
    if (!bytes.length) return;
    image.data.set(bytes, offset);
    const row = fb.width * 4;
    dirtyFirst = Math.min(dirtyFirst, Math.floor(offset / row));
    dirtyEnd = Math.max(dirtyEnd, Math.floor((offset + bytes.length - 1) / row) + 1);
  }
  // Resolves once the rows written so far are on screen (next animation frame; a timer covers hidden tabs, where frames stop).
  function present() {
    if (dirtyFirst >= dirtyEnd) return;
    return waiting ||= new Promise(done => {
      const paint = () => {
        if (!waiting) return;
        waiting = null;
        clearTimeout(timer);
        context.putImageData(image, 0, 0, 0, dirtyFirst, fb.width, dirtyEnd - dirtyFirst);
        dirtyFirst = fb.height;
        dirtyEnd = 0;
        done();
      };
      const timer = setTimeout(paint, 100);
      requestAnimationFrame(paint);
    });
  }
  return fb;
}
return { trtos_abi_version: 2, init };
