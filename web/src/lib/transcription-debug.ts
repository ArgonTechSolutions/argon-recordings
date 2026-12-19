import { translate } from "@/lib/i18n"
type Engine =
  | "Whisper Tiny"
  | "Turbo"
  | "OpenAI Realtime"
  | "Nano Q4 WebGPU"
  | "Nano Q4 CPU"
type Sample = {
  engine: Engine
  audioMs: number
  elapsedMs: number
  queued?: number
  skipped?: number
  waitMs?: number
  loadMs?: number
  at: number
}
const key = (id: string) => "recordings:transcription-debug:" + id

export function debugSamples(id: string): Sample[] | null {
  try {
    const value = sessionStorage.getItem(key(id))
    if (!value) return null
    const rows = JSON.parse(value)
    return Array.isArray(rows) ? rows : null
  } catch {
    return null
  }
}
export function toggleDebug(id: string, enabled: boolean) {
  try {
    if (enabled) sessionStorage.setItem(key(id), "[]")
    else sessionStorage.removeItem(key(id))
    return true
  } catch {
    return false
  }
}
export function describeSample(s: Sample) {
  const seconds = (ms: number) => (ms / 1000).toFixed(2) + "s"
  return [
    s.engine,
    s.audioMs > 0
      ? seconds(s.audioMs) + translate(" audio in ") + seconds(s.elapsedMs)
      : null,
    s.audioMs > 0
      ? (s.audioMs / Math.max(1, s.elapsedMs)).toFixed(2) + translate("× realtime")
      : null,
    s.loadMs != null ? translate("Load ") + seconds(s.loadMs) : null,
    s.queued != null ? translate("Queued ") + s.queued : null,
    s.waitMs != null ? translate("Wait ") + seconds(s.waitMs) : null,
    s.skipped != null ? translate("Skipped ") + s.skipped : null,
  ]
    .filter(Boolean)
    .join(" · ")
}

export function recordSample(
  id: string | undefined,
  sample: Omit<Sample, "at">
) {
  if (!id) return
  const rows = debugSamples(id)
  if (!rows) return
  const item = { ...sample, at: Date.now() }
  // Metrics are optional and must never interrupt a take, even if storage fills up.
  try {
    sessionStorage.setItem(
      key(id),
      JSON.stringify([item, ...rows.slice(0, 59)])
    )
    return describeSample(item)
  } catch {
    return
  }
}
