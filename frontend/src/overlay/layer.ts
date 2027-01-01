/**
 * Offscreen surfaces for marks. A faded lane draws at full strength into its own layer and is blended once at its
 * opacity so overlapping marks fade together. Overlay snapshots use a separate black surface. Both need a stencil
 * for polygon fills.
 */

import { COMPOSITE_FRAGMENT, COMPOSITE_VERTEX, compileProgram } from "./shaders";

/** The texture unit of the layer; the video planes use 0 to 2, the glyph atlas 3 and the I420 pass 4. */
const LAYER_UNIT = 5;

type Target = { framebuffer: WebGLFramebuffer; color: WebGLTexture; stencil: WebGLRenderbuffer };

/** The fade layer of one WebGL2 context, created on the first faded draw and as large as the drawing buffer. */
export class FadeLayer {
  #target: (Target & { width: number; height: number }) | undefined;
  #composite: { program: WebGLProgram; opacity: WebGLUniformLocation | null } | undefined;

  /**
   * Makes the layer and its blending program ready, so `begin` and `composite` cannot fail. Throws when the context
   * cannot render into a layer; the framebuffer binding and the render state are left as they were.
   */
  prepare(gl: WebGL2RenderingContext): void {
    const width = gl.drawingBufferWidth;
    const height = gl.drawingBufferHeight;
    if (!this.#composite) {
      const program = compileProgram(gl, COMPOSITE_VERTEX, COMPOSITE_FRAGMENT);
      gl.useProgram(program);
      gl.uniform1i(gl.getUniformLocation(program, "layer"), LAYER_UNIT);
      this.#composite = { program, opacity: gl.getUniformLocation(program, "opacity") };
    }
    if (this.#target?.width !== width || this.#target.height !== height) {
      this.#freeTarget(gl);
      this.#target = { ...create(gl, width, height), width, height };
    }
  }

  /** Binds the layer, cleared inside the current scissor box, for the lane's marks. Call `prepare` first. */
  begin(gl: WebGL2RenderingContext): void {
    if (!this.#target) return;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.#target.framebuffer);
    gl.clearColor(0, 0, 0, 0);
    gl.clearStencil(0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
  }

  /** Blends the layer onto the requested surface inside the current scissor box at `opacity`. */
  composite(gl: WebGL2RenderingContext, opacity: number, target: WebGLFramebuffer | null): void {
    if (!this.#target || !this.#composite) return;
    gl.bindFramebuffer(gl.FRAMEBUFFER, target);
    gl.activeTexture(gl.TEXTURE0 + LAYER_UNIT);
    gl.bindTexture(gl.TEXTURE_2D, this.#target.color);
    gl.useProgram(this.#composite.program);
    gl.uniform1f(this.#composite.opacity, opacity);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  /** Frees the layer and its program. */
  dispose(gl: WebGL2RenderingContext): void {
    this.#freeTarget(gl);
    if (this.#composite) gl.deleteProgram(this.#composite.program);
    this.#composite = undefined;
  }

  #freeTarget(gl: WebGL2RenderingContext): void {
    if (!this.#target) return;
    gl.deleteFramebuffer(this.#target.framebuffer);
    gl.deleteTexture(this.#target.color);
    gl.deleteRenderbuffer(this.#target.stencil);
    this.#target = undefined;
  }
}

/**
 * Replay marks onto an opaque black layer using the viewer's own glyphs and geometry. Only this
 * new attachment is read. The visible framebuffer and the video textures never supply any pixels.
 */
export function overlayImage(
  gl: WebGL2RenderingContext,
  paint: (target: WebGLFramebuffer) => void,
): ImageData {
  const { drawingBufferWidth: width, drawingBufferHeight: height } = gl;
  const target = create(gl, width, height);
  try {
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
    gl.clearColor(0, 0, 0, 1);
    gl.clearStencil(0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
    paint(target.framebuffer);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, target.framebuffer);
    if (gl.getParameter(gl.READ_FRAMEBUFFER_BINDING) !== target.framebuffer)
      throw new Error("Cannot read the overlay layer");
    const stride = 4 * width;
    const pixels = new Uint8Array(stride * height);
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    // WebGL rows start at the bottom, ImageData at the top.
    const image = new ImageData(width, height);
    for (let y = 0; y < height; y++)
      image.data.set(pixels.subarray(y * stride, (y + 1) * stride), (height - 1 - y) * stride);
    return image;
  } finally {
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.deleteFramebuffer(target.framebuffer);
    gl.deleteTexture(target.color);
    gl.deleteRenderbuffer(target.stencil);
  }
}

function create(gl: WebGL2RenderingContext, width: number, height: number): Target {
  const color = gl.createTexture();
  const stencil = gl.createRenderbuffer();
  const framebuffer = gl.createFramebuffer();
  try {
    // Under resource pressure an allocation returns null, and binding null selects the canvas instead.
    if (!color || !stencil || !framebuffer)
      throw new Error("The overlay fade layer cannot be allocated");
    gl.activeTexture(gl.TEXTURE0 + LAYER_UNIT);
    gl.bindTexture(gl.TEXTURE_2D, color);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, width, height);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.bindRenderbuffer(gl.RENDERBUFFER, stencil);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH24_STENCIL8, width, height);
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, color, 0);
    gl.framebufferRenderbuffer(
      gl.FRAMEBUFFER,
      gl.DEPTH_STENCIL_ATTACHMENT,
      gl.RENDERBUFFER,
      stencil,
    );
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE)
      throw new Error("The overlay fade layer has no usable target");
    return { framebuffer, color, stencil };
  } catch (error) {
    gl.deleteFramebuffer(framebuffer);
    gl.deleteTexture(color);
    gl.deleteRenderbuffer(stencil);
    throw error;
  } finally {
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }
}
