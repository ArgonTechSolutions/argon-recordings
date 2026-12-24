import { useTranslation } from "@/lib/i18n"
import { useEffect, useState } from "react"
import type { Recording } from "@/lib/api"

function duration(seconds: number) {
  const whole = Math.floor(seconds)
  const hours = Math.floor(whole / 3600)
  const minutes = Math.floor((whole % 3600) / 60)
  const remaining = String(whole % 60).padStart(2, "0")
  return hours
    ? `${hours}:${String(minutes).padStart(2, "0")}:${remaining}`
    : `${minutes}:${remaining}`
}

export function TranscriptionProgress({ job, offline }: { job: Recording["job"]; offline?: boolean }) {
  const t = useTranslation()
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  const detail = job?.transcription
  const chunked = job?.state === "prepared"
  if (!detail || !["running", "prepared"].includes(job?.state ?? "")) return null
  const age =
    job.updated_at == null ? null : Math.max(0, now / 1000 - job.updated_at)
  const stale = age === null || age > 20
  const elapsed = detail.elapsed_seconds + (age ?? 0)
  const minutes =
    detail.eta_seconds == null ? null : Math.ceil(detail.eta_seconds / 60)
  return (
    <div className="transcription-progress">
      <p>
        {chunked ? t("Audio completed") : t("Audio covered")}: {duration(detail.audio_processed_seconds)} /{" "}
        {duration(detail.audio_total_seconds)}
      </p>
      <p>
        {detail.passages}{" "}
        {chunked
          ? detail.passages === 1 ? t("chunk completed") : t("chunks completed")
          : detail.passages === 1 ? t("passage") : t("passages")} ·{" "}
        {duration(elapsed)} {t("elapsed")}
      </p>
      {!offline && <p role="status" aria-live="polite">
        {stale
          ? age === null
            ? t("Waiting for a worker update…")
            : t("Last update {value} seconds ago · Waiting for worker", { value: Math.floor(age) })
          : minutes === null
            ? chunked
              ? t("Worker connected · Processing current chunk")
              : t("Estimating remaining time…")
            : minutes < 1
              ? t("Finishing transcription…")
              : t("About {minutes} min remaining for transcription", { minutes })}
      </p>}
      {chunked && <p>{t("Completed chunks are kept during retries.")}</p>}
    </div>
  )
}
