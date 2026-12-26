import type { components } from "./schema"

export type RecordingPreset = components["schemas"]["RecordingPreset"]["preset"]
export type FinalProvider = Exclude<RecordingPreset, "auto">
export type LiveProvider = "off" | "server" | "device" | "openai"

export function recordingDefaults(
  preset: RecordingPreset = "auto",
  offline = false,
  apiAvailable = false
): { live: LiveProvider; final: FinalProvider } {
  if (preset === "openai" && apiAvailable)
    return { live: "openai", final: "openai" }
  if (preset === "device") return { live: "device", final: "device" }
  // An unavailable worker must not imply a paid service or a model download.
  return { live: offline ? "off" : "server", final: "local" }
}
