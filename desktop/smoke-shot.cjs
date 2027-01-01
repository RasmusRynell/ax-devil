// WebP screenshot encoding and saving for desktop smoke scenarios.
const fs = require("node:fs/promises");
const path = require("node:path");
const { setTimeout: deadline } = require("node:timers/promises");
const { FAILURE_MS } = require("./smoke-budget.cjs");

const SMOKE_ROOT = process.env.AX_DEVIL_SMOKE_ROOT || path.resolve(__dirname, "..");
const SCREENSHOTS = path.join(SMOKE_ROOT, "artifacts/screenshots");

// Encodes an Electron NativeImage as WebP using the window's 2D canvas (Electron's NativeImage exposes only PNG/JPEG).
// Feeds raw BGRA pixels via ImageData so no `data:` URL is loaded and no CSP rule is touched.
async function toWebp(window, image) {
  const { width, height } = image.getSize();
  const rgba = Buffer.from(image.toBitmap());
  // NativeImage.toBitmap() returns BGRA on little-endian systems; swap B and R for Canvas ImageData (RGBA).
  for (let i = 0; i < rgba.length; i += 4) {
    const b = rgba[i];
    rgba[i] = rgba[i + 2];
    rgba[i + 2] = b;
  }
  const encoded = await window.webContents.executeJavaScript(`(() => {
    const bin = atob(${JSON.stringify(rgba.toString("base64"))});
    const bytes = new Uint8ClampedArray(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const canvas = document.createElement("canvas");
    canvas.width = ${width};
    canvas.height = ${height};
    canvas.getContext("2d").putImageData(new ImageData(bytes, ${width}, ${height}), 0, 0);
    return canvas.toDataURL("image/webp", 0.92);
  })()`);
  return Buffer.from(encoded.slice(encoded.indexOf(",") + 1), "base64");
}

// Captures `window` (or encodes `image` when provided) and writes a WebP screenshot to `name` (relative to SCREENSHOTS
// unless absolute). Returns the written WebP bytes.
async function saveScreenshot(window, name, image) {
  const file = path.isAbsolute(name) ? name : path.join(SCREENSHOTS, name);
  await fs.mkdir(path.dirname(file), { recursive: true });
  const bytes = await toWebp(window, image ?? (await window.webContents.capturePage()));
  await fs.writeFile(file, bytes);
  return bytes;
}

// Saves the window as drawn when a wait times out, for CI to upload with the screenshots; returns the line to add to the
// failure. The page text alone does not show where a click landed or what was still moving.
async function saveFailure(window) {
  try {
    await fs.mkdir(SCREENSHOTS, { recursive: true });
    const file = path.join(SCREENSHOTS, `failure-${Date.now()}.webp`);
    // A window the system is not drawing may never answer.
    await Promise.race([
      saveScreenshot(window, file),
      deadline(FAILURE_MS, undefined, { ref: false }).then(() => {
        throw new Error("no picture in 5 seconds");
      }),
    ]);
    return `Window saved to ${file}`;
  } catch (error) {
    return `Window not saved: ${error.message}`;
  }
}

module.exports = {
  SCREENSHOTS,
  SMOKE_ROOT,
  saveFailure,
  saveScreenshot,
  toWebp,
};
