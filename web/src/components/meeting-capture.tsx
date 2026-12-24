import { OfflineQueue, useOfflineQueue } from "@/components/offline-queue"
import { useTranslation, type Message } from "@/lib/i18n"
import { useRef, useState } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { ValueSelect } from "@/components/value-select"
import { preview, request, type Project, type Recording } from "@/lib/api"
import type { components } from "@/lib/schema"

type Capture = components["schemas"]["CaptureView"]
type Listing = components["schemas"]["CaptureList"]

const phaseLabels: Record<Capture["phase"], Message> = {
  queued: "Waiting to send",
  dispatching: "Contacting participant",
  active: "In progress",
  importing: "Importing audio",
  import_failed: "Audio import failed",
  complete: "Audio imported",
  failed: "Could not record",
  cancelled: "Stopped",
}
const providerLabels: Record<string, Message> = {
  joining: "Joining",
  waiting_room: "Waiting for admission",
  joined_not_recording: "Admitted",
  joined_recording: "Recording audio",
  joined_recording_permission_denied: "Recording permission denied",
  joined_recording_paused: "Recording paused",
  leaving: "Leaving",
  post_processing: "Preparing audio",
}

export function MeetingCapture({
  project,
  apiAvailable,
  inferenceOffline,
  diarizationAvailable,
  recordTab,
  openRecording,
}: {
  project: Project
  apiAvailable?: boolean
  inferenceOffline?: boolean
  diarizationAvailable?: boolean
  recordTab: () => void
  openRecording: (recording: Recording) => void
}) {
  const t = useTranslation()
  const path = `/api/projects/${project.id}/meeting-captures`
  const queryKey = ["meeting-captures", project.id]
  const cache = useQueryClient()
  const [url, setUrl] = useState("")
  const [title, setTitle] = useState("")
  const [engine, setEngine] = useState("local")
  const queue = useOfflineQueue(inferenceOffline ? project.id : null)
  const blocked = inferenceOffline && engine === "local" && !queue.checked
  const [diarize, setDiarize] = useState(false)
  const priorRequest = useRef<{ fields: string; key: string } | null>(null)
  const listing = useQuery({
    queryKey,
    queryFn: () => request<Listing>(path),
    enabled: !preview,
    refetchInterval: (q) => (q.state.data?.enabled ? 5000 : false),
  })
  const action = useMutation({
    mutationFn: async (operation: string) => {
      if (operation === "invite") {
        const data = {
          meeting_url: url.trim(),
          title: title.trim() || "Google Meet",
          transcription_provider: engine,
          diarize,
        }
        const fields = JSON.stringify(data)
        if (priorRequest.current?.fields !== fields) {
          const key = Array.from(
            crypto.getRandomValues(new Uint8Array(16)),
            (b) => b.toString(16).padStart(2, "0")
          ).join("")
          priorRequest.current = { fields, key }
        }
        await request<Capture>(path, {
          method: "POST",
          body: JSON.stringify({
            ...data,
            request_key: priorRequest.current.key,
          }),
        })
        priorRequest.current = null
        queue.onChange(false)
        setUrl("")
        setTitle("")
      } else if (operation === "calendar") {
        await request<Listing>(path + "/calendar", {
          method: "PUT",
          body: JSON.stringify({ enabled: !listing.data?.calendar_enabled }),
        })
      } else if (operation.startsWith("open/")) {
        openRecording(
          await request<Recording>("/api/recordings/" + operation.slice(5))
        )
      } else {
        await request<Capture>(path + "/" + operation, { method: "POST" })
      }
    },
    onSettled: () => cache.invalidateQueries({ queryKey }),
  })
  return (
    <>
      {listing.isLoading && (
        <p role="status" className="capture-message">
          {t("Checking meeting participant…")}
        </p>
      )}
      {listing.error && (
        <p role="alert" className="form-error">
          {listing.error.message}
        </p>
      )}
      {listing.data?.enabled ? (
        <>
          <label>
            {t("Google Meet link")}
            <Input
              type="url"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://meet.google.com/abc-defg-hij"
            />
          </label>
          <label>
            {t("Recording title")}
            <Input
              value={title}
              maxLength={150}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Google Meet"
            />
          </label>
          <div className="upload-options">
            <label>
              {t("Transcription engine")}
              <ValueSelect
                label={t("Meeting transcription engine")}
                className="w-full"
                value={blocked ? "" : engine}
                items={[
                  ...(blocked ? [{ value: "", label: t("Select a method"), disabled: true }] : []),
                  { value: "local", label: t("Self-hosted"), disabled: inferenceOffline },
                  ...(apiAvailable
                    ? [{ value: "openai", label: "OpenAI API" }]
                    : []),
                ]}
                onChange={(v) => {
                  queue.onChange(false)
                  setEngine(v)
                  if (v === "local" && !diarizationAvailable) setDiarize(false)
                }}
              />
            </label>
            {inferenceOffline && (
              <OfflineQueue checked={queue.checked} disabled={action.isPending}
                onChange={(checked) => {
                  queue.onChange(checked)
                  if (checked) {
                    setEngine("local")
                    setDiarize(false)
                  }
                }} />
            )}
            {engine === "openai" && (
              <small>
                {t("Audio is sent to OpenAI and billed to this workspace.")}
              </small>
            )}
            <label className="priority-option">
              <input
                type="checkbox"
                checked={diarize}
                disabled={engine === "local" && !diarizationAvailable}
                onChange={(e) => setDiarize(e.target.checked)}
              />
              <span>{t("Identify speakers")}</span>
            </label>
          </div>
          <p className="capture-message">
            {t("Admit Argon Recordings when it asks to join. It announces the recording and saves the meeting audio in this project.")}
          </p>
          <Button
            type="button"
            disabled={!url.trim() || action.isPending || blocked}
            onClick={() => action.mutate("invite")}
          >
            {t("Invite participant")}
          </Button>
        </>
      ) : (
        (preview || listing.data) && (
          <p className="capture-message">
            {t("A meeting participant has not been connected to this workspace. You can record the Meet tab from this browser.")}
          </p>
        )
      )}
      {listing.data?.invite_address && (
        <div className="grid gap-2">
          <p className="capture-message">
            {t("Invite")}{" "}<strong>{listing.data.invite_address}</strong> {t("from the connected organizer. Accepted invitations use self-hosted transcription.")}
          </p>
          <label className="priority-option">
            <input
              type="checkbox"
              checked={listing.data.calendar_enabled}
              disabled={action.isPending || project.role !== "owner"}
              onChange={() => action.mutate("calendar")}
            />
            <span>{t("Join accepted calendar invitations")}</span>
          </label>
          {listing.data.calendar_error && (
            <p role="alert" className="form-error">
              {listing.data.calendar_error}
            </p>
          )}
        </div>
      )}
      {!!listing.data?.captures.length && (
        <section aria-label={t("Meeting captures")} className="grid gap-2">
          {listing.data.captures.map((c) => (
            <div key={c.id} className="grid gap-1 rounded-md border p-3">
              <strong className="text-sm break-words">{c.title}</strong>
              <small>
                {t(c.phase === "active" && c.provider_state
                  ? (providerLabels[c.provider_state] ?? phaseLabels.active)
                  : phaseLabels[c.phase])}
              </small>
              {c.error && <p className="form-error">{t.label(c.error)}</p>}
              {["queued", "dispatching", "active"].includes(c.phase) && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={action.isPending || c.stop_requested}
                  onClick={() => action.mutate(c.id + "/stop")}
                >
                  {c.stop_requested ? t("Stopping…") : t("Stop participant")}
                </Button>
              )}
              {c.phase === "import_failed" && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={action.isPending}
                  onClick={() => action.mutate(c.id + "/retry-import")}
                >
                  {t("Retry audio import")}
                </Button>
              )}
              {c.recording_id && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={action.isPending}
                  onClick={() => action.mutate("open/" + c.recording_id)}
                >
                  {t("Open recording")}
                </Button>
              )}
            </div>
          ))}
        </section>
      )}
      {action.error && (
        <p role="alert" className="form-error">
          {action.error.message}
        </p>
      )}
      <Button type="button" variant="outline" onClick={recordTab}>
        {t("Record a Meet tab")}
      </Button>
      <p className="capture-message">
        {t("Select the Meet tab and enable tab audio in the browser’s sharing dialog. Include your microphone to capture your voice.")}
      </p>
    </>
  )
}
