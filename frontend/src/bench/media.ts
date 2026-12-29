/** Browser-side costs not covered by the playing viewer: shared JPEG decode and export readback. */
import { VideoRenderer } from "../playback/renderer";
import { Readback } from "../render/readback";
import { decodeJpeg } from "../stream/jpeg";
import { releaseFrame } from "../stream/protocol";
import { summarize } from "./stats";
import { SIZES, videoFrame } from "./synthetic";

async function codecs(width: number, height: number) {
  if (typeof VideoDecoder === "undefined") return null;
  const support = [];
  for (const codec of ["avc1.640033", "hvc1.1.6.L153.B0"]) {
    for (const hardwareAcceleration of ["prefer-hardware", "prefer-software"] as const) {
      const { supported } = await VideoDecoder.isConfigSupported({
        codec,
        codedWidth: width,
        codedHeight: height,
        hardwareAcceleration,
      });
      support.push({ codec, hardwareAcceleration, supported });
    }
  }
  return support;
}

async function measure(width: number, height: number) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const renderer = new VideoRenderer(canvas);
  const gl = canvas.getContext("webgl2");
  if (!gl) throw new Error("WebGL2 unavailable");
  try {
    const frames = [videoFrame(width, height, 0), videoFrame(width, height, 1)];
    const readback = [];
    for (const format of ["Rgba", "I420"] as const) {
      const reader = new Readback(gl, format, width, height);
      const times = [];
      try {
        for (let i = 0; i < 24; i++) {
          renderer.present(frames[i % 2]);
          const start = performance.now();
          reader.read(i);
          if (i >= 4) times.push(performance.now() - start);
        }
        readback.push({ format, msIncludingDrawWait: summarize(times) });
      } finally {
        reader.dispose();
      }
    }
    const decode = [];
    if (width <= 1920) {
      renderer.present(frames[0]);
      const blob = await new Promise<Blob>((resolve, reject) =>
        canvas.toBlob(
          (value) => (value ? resolve(value) : reject(new Error("JPEG encoding failed"))),
          "image/jpeg",
          0.85,
        ),
      );
      const jpeg = new Uint8Array(await blob.arrayBuffer());
      const input = {
        width,
        height,
        jpeg,
        sequenceId: 0,
        timestampUs: 0,
        keyframe: true,
        last: false,
      };
      for (let i = 0; i < 44; i++) {
        const start = performance.now();
        const frame = await decodeJpeg(input);
        if (i >= 4) decode.push(performance.now() - start);
        renderer.present(frame);
        releaseFrame(frame);
      }
    }
    return {
      width,
      height,
      support: await codecs(width, height),
      readback,
      jpegDecodeMs: decode.length ? summarize(decode) : null,
    };
  } finally {
    renderer.dispose();
    gl.getExtension("WEBGL_lose_context")?.loseContext();
  }
}

/** Codec hints are capability checks, not proof that a hardware decoder ran. */
export async function media() {
  const results = [];
  for (const { width, height } of [SIZES["1080p"], SIZES["4k"]])
    results.push(await measure(width, height));
  return results;
}
