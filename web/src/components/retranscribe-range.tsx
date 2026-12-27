import { Slider } from "@base-ui/react/slider"
import { ChevronLeft, ChevronRight } from "lucide-react"
import { Button } from "@/components/ui/button"
import { useTranslation } from "@/lib/i18n"
import type { Transcript } from "@/lib/api"

export const stamp = (seconds: number) =>
  [Math.floor(seconds / 60), Math.floor(seconds % 60)]
    .map((n) => String(n).padStart(2, "0"))
    .join(":")

// The API includes complete passages touching the interval. Overlapping
// speakers share a stop so the selection previews everything that will be sent.
export function passageStops(segments: Transcript["segments"]) {
  const stops: { start: number; end: number; first: string; last: string }[] =
    []
  for (const s of segments) {
    if (s.end <= s.start) continue
    const prev = stops.at(-1)
    if (prev && s.start < prev.end) {
      if (s.end > prev.end) {
        prev.end = s.end
        prev.last = s.text
      }
    } else
      stops.push({ start: s.start, end: s.end, first: s.text, last: s.text })
  }
  return stops
}

export function RetranscribeRange({
  stops,
  bounds,
  onChange,
  disabled,
}: {
  stops: ReturnType<typeof passageStops>
  bounds: [number, number]
  onChange: (bounds: [number, number]) => void
  disabled: boolean
}) {
  const t = useTranslation()
  const [from, to] = bounds
  const a = stops[from],
    b = stops[to - 1]
  const start = stamp(a.start),
    end = stamp(Math.ceil(b.end))
  const labels = [t("Start"), t("End")]
  return (
    <div className="retry-range">
      <Slider.Root
        min={0}
        max={stops.length}
        step={1}
        minStepsBetweenValues={1}
        value={bounds}
        thumbCollisionBehavior="none"
        disabled={disabled}
        onValueChange={onChange}
      >
        <Slider.Control
          className={stops.length > 6 ? "retry-rail many-stops" : "retry-rail"}
        >
          <Slider.Track className="retry-track">
            <Slider.Indicator className="retry-highlight" />
            {labels.map((label, index) => (
              <Slider.Thumb
                key={label}
                className="retry-thumb"
                data-edge={index === 0 ? "start" : "end"}
                index={index}
                getAriaLabel={() => label}
                aria-valuetext={index === 0 ? start : end}
              />
            ))}
          </Slider.Track>
        </Slider.Control>
      </Slider.Root>
      {labels.map((label, index) => {
        const initial = index === 0
        const move = (delta: number) =>
          onChange(initial ? [from + delta, to] : [from, to + delta])
        return (
          <div className="retry-edge" key={label}>
            <div>
              <span>
                {label} <b>{initial ? start : end}</b>
              </span>
              <Button
                aria-label={
                  initial
                    ? t("Start one passage earlier")
                    : t("End one passage earlier")
                }
                disabled={disabled || (initial ? from === 0 : to === from + 1)}
                onClick={() => move(-1)}
              >
                <ChevronLeft />
              </Button>
              <Button
                aria-label={
                  initial
                    ? t("Start one passage later")
                    : t("End one passage later")
                }
                disabled={
                  disabled || (initial ? from + 1 === to : to === stops.length)
                }
                onClick={() => move(1)}
              >
                <ChevronRight />
              </Button>
            </div>
            {(initial || from + 1 !== to || a.first !== b.last) && (
              <p>{initial ? a.first : b.last}</p>
            )}
          </div>
        )
      })}
    </div>
  )
}
