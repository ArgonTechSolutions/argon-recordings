import { translate, translateDetail } from "@/lib/i18n"
import { accountHeaders } from "./account-session"
import type { components } from "./schema"
import { previewRequest } from "./preview"
export type Project = components["schemas"]["Project"]
export type Recording = components["schemas"]["Recording"]
export type Transcript = components["schemas"]["Transcript"]
export type Segment = components["schemas"]["Segment"]
export type SearchHit = components["schemas"]["SearchHit"]
export type Health = {
  worker_configured: boolean
  workers_online?: number
  preparation_online?: boolean | null
  max_upload_bytes: number
  search: string
  diarization_available?: boolean
  transcription_api_available?: boolean
}
export const preview = new URLSearchParams(window.location.search).has(
  "preview"
)

export class ApiError extends Error {
  readonly code?: string
  constructor(message: string, code?: string) {
    super(translateDetail(message))
    this.code = code
  }
}

export async function request<T>(path: string, init?: RequestInit): Promise<T> {
  if (preview) return previewRequest<T>(path, init)
  const response = await fetch(path, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...accountHeaders(),
      ...init?.headers,
    },
  })
  if (!response.ok) {
    if (response.status === 401 && !path.startsWith("/api/auth/login"))
      window.dispatchEvent(new Event("recordings-access-changed"))
    const error = await response.json().catch(() => null)
    throw new ApiError(
      typeof error?.detail === "string"
        ? error.detail
        : typeof error?.detail?.message === "string"
          ? error.detail.message
          : translate("Request failed ({status})", { status: response.status }),
      typeof error?.detail?.code === "string" ? error.detail.code : undefined
    )
  }
  if (response.status === 204) return undefined as T
  return response.json()
}

export function uploadSource(
  id: string,
  file: File,
  progress: (value: number) => void,
  signal: AbortSignal
): Promise<Recording> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open("PUT", `/api/recordings/${id}/source`)
    xhr.setRequestHeader("Content-Type", "application/octet-stream")
    for (const [name, value] of Object.entries(accountHeaders()))
      xhr.setRequestHeader(name, value)
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable)
        progress(Math.round((event.loaded / event.total) * 100))
    }
    xhr.onload = () => {
      let data
      try {
        data = JSON.parse(xhr.responseText)
      } catch {
        reject(new Error(translate("Invalid upload response")))
        return
      }
      if (xhr.status >= 200 && xhr.status < 300) resolve(data)
      else
        reject(
          new Error(
            typeof data.detail === "string" ? translateDetail(data.detail) : translate("Upload failed")
          )
        )
    }
    xhr.onerror = () => reject(new Error(translate("Upload connection failed")))
    xhr.onabort = () => reject(new Error(translate("Upload cancelled")))
    signal.addEventListener("abort", () => xhr.abort(), { once: true })
    if (signal.aborted) {
      reject(new Error(translate("Upload cancelled")))
      return
    }
    xhr.send(file)
  })
}
