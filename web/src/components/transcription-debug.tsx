import { useTranslation } from "@/lib/i18n"
import { useState } from "react"
import {
  debugSamples,
  describeSample,
  toggleDebug,
} from "@/lib/transcription-debug"

export function TranscriptionDebug({ adminId }: { adminId: string }) {
  const t = useTranslation()
  const [rows, setRows] = useState(() => debugSamples(adminId))
  const [blocked, setBlocked] = useState(false)
  return (
    <section className="transcription-debug">
      <label>
        <input
          type="checkbox"
          checked={!!rows}
          onChange={(e) => {
            const ok = toggleDebug(adminId, e.target.checked)
            setBlocked(!ok)
            if (ok) setRows(debugSamples(adminId))
          }}
        />{" "}
        {t("Transcription debug")}
      </label>
      {blocked && <p role="alert">{t("Allow session storage to use diagnostics.")}</p>}
      {rows && (
        <>
          <p>
            {t("Above 1× means processing was faster than the audio. Preview includes request time. Watch for a growing queue or skipped clips.")}
          </p>
          <p>{t("Last 60 samples in this tab. Turning this off clears the log.")}</p>
          {rows.length > 0 ? (
            <ol tabIndex={0} aria-label={t("Transcription samples")}>
              {rows.map((s, i) => (
                <li key={i}>
                  <time>{new Date(s.at).toLocaleTimeString(t.locale)}</time> ·{" "}
                  {describeSample(s)}
                </li>
              ))}
            </ol>
          ) : (
            <p>{t("No samples yet. Start a live preview or transcribe locally.")}</p>
          )}
        </>
      )}
    </section>
  )
}
