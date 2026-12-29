/** Decodes the JPEG frames a viewer on another machine is sent directly into an `ImageBitmap` for WebGL2 upload. */

import type { JpegFrame, VideoFrame } from "./protocol";

const EMPTY = new Uint8Array();

/** The `ImageBitmap`-backed frame `frame` decodes to. JPEG is full-range BT.601, which the browser's decoder applies. */
export async function decodeJpeg(frame: JpegFrame): Promise<VideoFrame> {
  const { jpeg, width, height, ...identity } = frame;
  // WebSocket frames already have an ArrayBuffer. Blob copies the view's exact range.
  const bytes =
    jpeg.buffer instanceof ArrayBuffer
      ? new Uint8Array(jpeg.buffer, jpeg.byteOffset, jpeg.byteLength)
      : jpeg.slice();
  const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/jpeg" }), {
    colorSpaceConversion: "none",
    premultiplyAlpha: "none",
  });
  if (bitmap.width !== width || bitmap.height !== height) {
    bitmap.close();
    throw new Error(`a ${width}x${height} frame decoded to ${bitmap.width}x${bitmap.height}`);
  }
  return {
    ...identity,
    width,
    height,
    format: "rgba",
    matrix: "bt601",
    fullRange: true,
    strides: [width * 4, 0, 0],
    planes: [EMPTY, EMPTY, EMPTY],
    bitmap,
    byteLength: width * height * 4,
  };
}
