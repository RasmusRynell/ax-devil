/** WebGL2 texture storage and upload for decoded video frames (planar/semi-planar YUV, RGBA, and ImageBitmap). */

import type { Matrix, VideoFrame } from "../stream/protocol";

/** Luma weights of red and blue by matrix; green is the rest. */
const LUMA_WEIGHTS: Record<Matrix, { kr: number; kb: number }> = {
  bt601: { kr: 0.299, kb: 0.114 },
  bt709: { kr: 0.2126, kb: 0.0722 },
};

/** Owns the WebGL2 textures holding the currently uploaded video frame's planes. */
export class FrameTextures {
  readonly #gl: WebGL2RenderingContext;
  readonly #uniforms: Record<string, WebGLUniformLocation | null>;
  #key: string | undefined;
  #textures: WebGLTexture[] = [];

  constructor(gl: WebGL2RenderingContext, uniforms: Record<string, WebGLUniformLocation | null>) {
    this.#gl = gl;
    this.#uniforms = uniforms;
  }

  /** Whether textures are allocated and ready to draw. */
  get ready(): boolean {
    return this.#textures.length > 0;
  }

  /** Uploads `frame` into the plane textures, reallocating storage when format or size changes. */
  upload(frame: VideoFrame): void {
    const gl = this.#gl;
    const { format, width, height } = frame;
    const chromaWidth = Math.ceil(width / 2);
    const chromaHeight = Math.ceil(height / 2);
    const key = `${format}:${width}x${height}`;
    if (this.#key !== key) {
      this.dispose();
      // Full-resolution planes are sampled nearest so a pixel stays a pixel when zoomed. The half-resolution chroma
      // planes stay linear: 4:2:0 chroma is interpolated, as in the reference's swscale conversion.
      const texture = (internal: number, w: number, h: number, filter: number) => {
        const created = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, created);
        gl.texStorage2D(gl.TEXTURE_2D, 1, internal, w, h);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        return created;
      };
      this.#textures =
        format === "rgba"
          ? [texture(gl.RGBA8, width, height, gl.NEAREST)]
          : format === "nv12"
            ? [
                texture(gl.R8, width, height, gl.NEAREST),
                texture(gl.RG8, chromaWidth, chromaHeight, gl.LINEAR),
              ]
            : [
                texture(gl.R8, width, height, gl.NEAREST),
                texture(gl.R8, chromaWidth, chromaHeight, gl.LINEAR),
                texture(gl.R8, chromaWidth, chromaHeight, gl.LINEAR),
              ];
      this.#key = key;
    }
    const uploadPlane = (
      unit: number,
      w: number,
      h: number,
      bytesPerPixel: number,
      pixelFormat: number,
      plane: number,
    ) => {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, this.#textures[unit]);
      gl.pixelStorei(gl.UNPACK_ROW_LENGTH, frame.strides[plane] / bytesPerPixel);
      gl.texSubImage2D(
        gl.TEXTURE_2D,
        0,
        0,
        0,
        w,
        h,
        pixelFormat,
        gl.UNSIGNED_BYTE,
        frame.planes[plane],
      );
    };
    if (frame.bitmap) {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.#textures[0]);
      gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, frame.bitmap);
    } else if (format === "rgba") {
      uploadPlane(0, width, height, 4, gl.RGBA, 0);
    } else {
      uploadPlane(0, width, height, 1, gl.RED, 0);
      if (format === "nv12") uploadPlane(1, chromaWidth, chromaHeight, 2, gl.RG, 1);
      else {
        uploadPlane(1, chromaWidth, chromaHeight, 1, gl.RED, 1);
        uploadPlane(2, chromaWidth, chromaHeight, 1, gl.RED, 2);
      }
    }
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
    const { kr, kb } = LUMA_WEIGHTS[frame.matrix];
    gl.uniform1i(this.#uniforms.mode, format === "rgba" ? 2 : format === "nv12" ? 1 : 0);
    gl.uniform1f(this.#uniforms.kr, kr);
    gl.uniform1f(this.#uniforms.kb, kb);
    gl.uniform1f(this.#uniforms.limited, frame.fullRange ? 0 : 1);
  }

  /** Deletes all allocated plane textures. */
  dispose(): void {
    this.#textures.forEach((texture) => this.#gl.deleteTexture(texture));
    this.#textures = [];
    this.#key = undefined;
  }
}
