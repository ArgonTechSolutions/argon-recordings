import type { components } from "./schema"

export type RecordingPreset = components["schemas"]["RecordingPreset"]["preset"]
export type FinalProvider = Exclude<RecordingPreset, "auto">
export type LiveProvider = "server" | "device" | "openai"

// Account defaults only select a provider. Live processing requires a separate opt-in.
export function finalProvider(
  preset: RecordingPreset = "auto",
  apiAvailable = false
): FinalProvider {
  if (preset === "openai" && apiAvailable) return "openai"
  return preset === "device" ? "device" : "local"
}
