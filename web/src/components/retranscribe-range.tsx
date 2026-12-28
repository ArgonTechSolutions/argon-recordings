import { memo, useLayoutEffect, useRef } from "react"
import { Check } from "lucide-react"
import { useTranslation } from "@/lib/i18n"
import type { Transcript } from "@/lib/api"

export const stamp = (seconds: number) =>
  [Math.floor(seconds / 60), Math.floor(seconds % 60)]
    .map((n) => String(n).padStart(2, "0"))
    .join(":")

// The server processes complete overlapping passages. Keep every speaker's
// text visible in the same selectable row when their timestamps overlap.
export function passageStops(segments: Transcript["segments"]) {
  const stops: {
    start: number
    end: number
    passages: Transcript["segments"]
  }[] = []
  for (const s of segments) {
    if (s.end <= s.start) continue
    const prev = stops.at(-1)
    if (prev && s.start < prev.end) {
      prev.end = Math.max(prev.end, s.end)
      prev.passages.push(s)
    } else {
      stops.push({ start: s.start, end: s.end, passages: [s] })
    }
  }
  return stops
}

export type PassageSelection = [number] | [number, number] | null

export const RetranscribeRange = memo(function RetranscribeRange({
  stops,
  initialIndex,
  selection,
  onChange,
  speakerName,
  disabled,
}: {
  stops: ReturnType<typeof passageStops>
  initialIndex: number
  selection: PassageSelection
  onChange: (selection: PassageSelection) => void
  speakerName?: (id: string) => string
  disabled: boolean
}) {
  const t = useTranslation()
  const current = useRef<HTMLButtonElement>(null)
  // Position once. Playback, selecting a row and changing settings must not
  // pull the reader away from the passage they scrolled to.
  useLayoutEffect(() => {
    const row = current.current
    const list = row?.parentElement
    if (row && list) {
      list.scrollTop =
        row.offsetTop - Math.max(0, (list.clientHeight - row.offsetHeight) / 2)
    }
  }, [])
  return (
    <div
      className="guide-body retry-transcript"
      role="group"
      aria-label={t("Transcript")}
      aria-describedby="retry-instruction"
    >
      {stops.map(({ start, passages }, index) => {
        const selected =
          !!selection &&
          index >= selection[0] &&
          index <= (selection[1] ?? selection[0])
        return (
          <button
            type="button"
            key={passages[0].id}
            className="retry-passage"
            aria-pressed={selected}
            aria-current={index === initialIndex ? "time" : undefined}
            disabled={disabled}
            ref={index === initialIndex ? current : undefined}
            onClick={() => {
              if (selection?.length === 1 && selection[0] !== index) {
                onChange([
                  Math.min(index, selection[0]),
                  Math.max(index, selection[0]),
                ])
              } else {
                onChange([index])
              }
            }}
          >
            <span className="retry-time">{stamp(start)}</span>
            <span className="retry-lines">
              {passages.map((s) => (
                <span key={s.id}>
                  {speakerName && <small>{speakerName(s.id)}</small>}
                  {s.text}
                </span>
              ))}
            </span>
            {selected && <Check aria-hidden="true" />}
          </button>
        )
      })}
    </div>
  )
})
