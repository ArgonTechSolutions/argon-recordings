import { env, pipeline } from "@huggingface/transformers"
import wasm from "onnxruntime-web/ort-wasm-simd-threaded.wasm?url"
import mjs from "onnxruntime-web/ort-wasm-simd-threaded.mjs?url"

// Bundle the runtime with Recordings. Only the pinned model data comes from the Hub.
env.allowLocalModels = false
env.backends.onnx.wasm!.wasmPaths = {
  wasm: new URL(wasm, location.href).href,
  mjs: new URL(mjs, location.href).href,
}
env.backends.onnx.wasm!.numThreads = 1
const recognizer = pipeline(
  "automatic-speech-recognition",
  "onnx-community/whisper-tiny",
  {
    revision: "ff4177021cc41f7db950912b73ea4fdf7d01d8e7",
    device: "wasm",
    dtype: "q8",
  }
)
void recognizer.then(
  () => self.postMessage({ type: "ready" }),
  () => self.postMessage({ type: "failed" })
)

self.onmessage = async ({
  data,
}: MessageEvent<{ pcm: ArrayBuffer; language: string }>) => {
  try {
    const model = await recognizer
    const samples = Float32Array.from(
      new Int16Array(data.pcm),
      (value) => value / 32768
    )
    // Avoid generating captions from muted tracks and digital silence.
    const output = samples.some((value) => Math.abs(value) > 0.002)
      ? await model(samples, {
          language: data.language,
          max_new_tokens: 96,
          task: "transcribe",
        })
      : { text: "" }
    self.postMessage({ type: "caption", text: output.text })
  } catch {
    self.postMessage({ type: "failed" })
  }
}
