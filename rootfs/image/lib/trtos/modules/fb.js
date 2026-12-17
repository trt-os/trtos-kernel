// Display driver: one 640x480 RGBA8888 canvas.
function init() {
  const width = 640, height = 480, size = width * height * 4;
  let canvas, context, image;
  function open() {
    if (canvas) return;
    canvas = Object.assign(document.createElement('canvas'), { id: 'trtos_fb0', width, height });
    context = canvas.getContext('2d');
    image = context.createImageData(width, height);
    document.body.replaceChildren(canvas);
  }
  function write(offset, bytes) {
    image.data.set(bytes, offset);
    context.putImageData(image, 0, 0);
  }
  return { width, height, size, open, write, destroy: () => canvas && canvas.remove() };
}
return { trtos_abi_version: 1, init };
