import { ALL_FORMATS, AudioSampleSink, BlobSource, Input } from "mediabunny"
import { env } from "onnxruntime-web/webgpu"
import wasm from "onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url"
import mjs from "onnxruntime-web/ort-wasm-simd-threaded.asyncify.mjs?url"
import { Transcriber, splitAudio } from "@/vendor/earshot/asr"
import type { Segment } from "@/vendor/earshot/types"
import type { DeviceSegment } from "./device-transcript"

const rate = 16000
const dir =
  "https://huggingface.co/rjwittams/cohere-transcribe-2-nano-onnx-q4/resolve/9cc0018099d977756fb517f2f03c118a7661b661/"
env.wasm.wasmPaths = {
  wasm: new URL(wasm, location.href).href,
  mjs: new URL(mjs, location.href).href,
}
env.wasm.numThreads = 1

// Keep the original spelling and punctuation when splitting a long utterance.
function passages(segment: Segment): DeviceSegment[] {
  const text = segment.text.trim()
  if (!text) return []
  const words = segment.words?.map((w) => ({
    word: w.text.trim(),
    start: Math.max(segment.start, w.start),
    end: Math.min(segment.end, w.end),
  }))
  if (
    !words?.length ||
    words.some(
      (w, i) =>
        !w.word || w.end <= w.start || (i > 0 && w.start < words[i - 1].end)
    )
  ) {
    return [{ start: segment.start, end: segment.end, text }]
  }
  const result: DeviceSegment[] = []
  let from = 0,
    offset = 0,
    cursor = 0
  for (let i = 0; i < words.length; i++) {
    const w = words[i]
    const index = text.indexOf(w.word, cursor)
    if (index < 0)
      return [{ start: segment.start, end: segment.end, text, words }]
    if (i > from && w.start - words[from].start >= 8) {
      result.push({
        start: words[from].start,
        end: words[i - 1].end,
        text: text.slice(offset, index).trim(),
        words: words.slice(from, i),
      })
      from = i
      offset = index
    }
    cursor = index + w.word.length
  }
  result.push({
    start: words[from].start,
    end: words[words.length - 1].end,
    text: text.slice(offset).trim(),
    words: words.slice(from),
  })
  return result
}

// Decode only audio, in bounded windows. Preserve presentation time across gaps.
async function* windows(
  track: ConstructorParameters<typeof AudioSampleSink>[0]
) {
  const buffer = new Float32Array(36 * rate)
  let offset = 0,
    used = 0
  for await (const frame of new AudioSampleSink(track).samples()) {
    try {
      const channels = frame.numberOfChannels
      const pcm = new Float32Array(frame.numberOfFrames * channels)
      frame.copyTo(pcm, { format: "f32", planeIndex: 0 })
      const start = Math.round(frame.timestamp * rate)
      const end = Math.round((frame.timestamp + frame.duration) * rate)
      for (let i = Math.max(start, offset + used); i < end; i++) {
        while (i >= offset + buffer.length) {
          const first = splitAudio(buffer)[0].audio
          if (used) yield { offset, audio: first }
          buffer.copyWithin(0, first.length)
          buffer.fill(0, buffer.length - first.length)
          used = Math.max(0, used - first.length)
          offset += first.length
          if (!used && i >= offset + buffer.length) offset = i
        }
        const a = Math.floor(((i - start) * frame.sampleRate) / rate)
        const b = Math.min(
          frame.numberOfFrames,
          Math.max(
            a + 1,
            Math.floor(((i - start + 1) * frame.sampleRate) / rate)
          )
        )
        if (a >= b) continue
        let sum = 0
        for (let j = a * channels; j < b * channels; j++) sum += pcm[j]
        buffer[i - offset] = sum / ((b - a) * channels)
        used = i - offset + 1
      }
    } finally {
      frame.close()
    }
  }
  if (used) yield { offset, audio: buffer.subarray(0, used) }
}

self.onmessage = async ({
  data: { file, language, debug },
}: MessageEvent<{ file: File; language: string; debug: boolean }>) => {
  const input = new Input({
    source: new BlobSource(file),
    formats: ALL_FORMATS,
  })
  let error =
    "This browser could not decode the audio. Try another format or select Self-hosted."
  try {
    const track = await input.getPrimaryAudioTrack()
    if (!track || !(await track.canDecode())) throw new Error()
    const duration = await track.computeDuration()
    error =
      "Could not load Cohere Nano. Check your connection and device memory, then retry."
    let last = -1
    const loading = performance.now()
    const model = await Transcriber.load({
      dir,
      base: location.origin + "/earshot/",
      onProgress: (bytes) => {
        const mb = Math.floor(bytes / 1e6)
        if (mb !== last)
          self.postMessage({ status: "Loading Cohere Nano · " + mb + " MB" })
        last = mb
      },
    })
    error =
      "Local transcription failed. Retry or choose another engine. Nothing was uploaded."
    const loadMs = performance.now() - loading
    const segments: DeviceSegment[] = []
    let decoded = false
    for await (const { offset, audio } of windows(track)) {
      decoded = true
      self.postMessage({
        status:
          "Transcribing on " +
          (model.device === "webgpu" ? "GPU" : "CPU") +
          " · " +
          Math.floor(offset / rate) +
          " / " +
          Math.ceil(duration) +
          " s",
      })
      if (!audio.some((x) => Math.abs(x) > 0.0001)) continue
      const started = performance.now()
      const parts = await model.transcribe(audio, {
        language: language === "auto" ? null : language,
        timestamps: true,
      })
      if (debug)
        self.postMessage({
          metrics: {
            gpu: model.device === "webgpu",
            audioMs: (audio.length * 1000) / rate,
            elapsedMs: performance.now() - started,
            loadMs: offset === 0 ? loadMs : undefined,
          },
        })
      for (const part of parts) {
        const shift = offset / rate
        part.start += shift
        part.end += shift
        for (const w of part.words ?? []) {
          w.start += shift
          w.end += shift
        }
        segments.push(...passages(part))
      }
    }
    if (!decoded) throw new Error()
    self.postMessage({ segments })
  } catch {
    self.postMessage({ error })
  } finally {
    input.dispose()
  }
}
