import { debugSamples, recordSample } from "./transcription-debug"
import type { components } from "./schema"
export type DeviceSegment = components["schemas"]["DeviceSegment"]

export function transcribeOnDevice(
  file: File,
  language: string,
  signal: AbortSignal,
  progress: (status: string) => void,
  debugId?: string
) {
  return new Promise<DeviceSegment[]>((resolve, reject) => {
    signal.throwIfAborted()
    const worker = new Worker(
      new URL("./device-transcript.worker.ts", import.meta.url),
      { type: "module" }
    )
    const finish = () => {
      signal.removeEventListener("abort", cancel)
      worker.terminate()
    }
    const fail = (message: string) => {
      finish()
      reject(new Error(message))
    }
    const cancel = () =>
      fail("Local transcription canceled. Your file is still available.")
    signal.addEventListener("abort", cancel, { once: true })
    worker.onerror = worker.onmessageerror = () =>
      fail("Local transcription failed. Retry or select another engine.")
    worker.onmessage = ({ data }) => {
      if (data.error) return fail(data.error)
      if (data.metrics) {
        const { gpu, audioMs, elapsedMs, loadMs } = data.metrics
        recordSample(debugId, {
          engine: gpu ? "Nano Q4 WebGPU" : "Nano Q4 CPU",
          audioMs,
          elapsedMs,
          loadMs,
        })
        return
      }
      if (data.status) return progress(data.status)
      finish()
      resolve(data.segments)
    }
    worker.postMessage({
      file,
      language,
      debug: !!debugId && !!debugSamples(debugId),
    })
  })
}
