import { useState } from "react"
import {
  debugSamples,
  describeSample,
  toggleDebug,
} from "@/lib/transcription-debug"

export function TranscriptionDebug({ adminId }: { adminId: string }) {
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
        Transcription debug
      </label>
      {blocked && <p role="alert">Allow session storage to use diagnostics.</p>}
      {rows && (
        <>
          <p>
            Above 1× means processing was faster than the audio. Preview
            includes request time. Watch for a growing queue or skipped clips.
          </p>
          <p>Last 60 samples in this tab. Turning this off clears the log.</p>
          {rows.length > 0 ? (
            <ol tabIndex={0} aria-label="Transcription samples">
              {rows.map((s, i) => (
                <li key={i}>
                  <time>{new Date(s.at).toLocaleTimeString()}</time> ·{" "}
                  {describeSample(s)}
                </li>
              ))}
            </ol>
          ) : (
            <p>No samples yet. Start a live preview or transcribe locally.</p>
          )}
        </>
      )}
    </section>
  )
}
