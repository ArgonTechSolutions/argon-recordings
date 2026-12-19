import { translate, translateDetail } from "@/lib/i18n"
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
      fail(translate("Local transcription canceled. Your file is still available."))
    signal.addEventListener("abort", cancel, { once: true })
    worker.onerror = worker.onmessageerror = () =>
      fail(translate("Local transcription failed. Retry or select another engine."))
    worker.onmessage = ({ data }) => {
      if (data.error) return fail(translateDetail(data.error))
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
      if (data.loadingMB != null) return progress(translate("Loading Cohere Nano · {mb} MB", { mb: data.loadingMB }))
      if (data.progress) return progress(translate("Transcribing on {device} · {elapsed} / {duration} s", data.progress))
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
