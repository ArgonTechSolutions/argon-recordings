import { useEffect, useRef, type ReactNode } from "react"
import {
  ArrowLeft,
  Check,
  ChevronRight,
  Mic,
  MonitorUp,
  Video,
  Users,
} from "lucide-react"
import { Button } from "@/components/ui/button"

const sources = [
  {
    id: "microphone",
    title: "Microphone",
    description: "Record a conversation or a voice note.",
    icon: Mic,
  },
  {
    id: "screen",
    title: "Screen",
    description: "Share a tab, a window or your screen with audio.",
    icon: MonitorUp,
  },
  {
    id: "camera",
    title: "Camera",
    description: "Record video with or without your microphone.",
    icon: Video,
  },
  {
    id: "meet",
    title: "Invite to Google Meet",
    description: "Invite a participant or record a Meet tab.",
    icon: Users,
  },
]
const steps = ["Source", "Setup", "Record", "Review"]

export function CapturePage({
  project,
  mode,
  recording,
  review,
  pending,
  onLeave,
  onChoose,
  children,
}: {
  project: string
  mode: string
  recording: boolean
  review: boolean
  pending: boolean
  onLeave: () => void
  onChoose: (id: string) => void
  children: ReactNode
}) {
  const active = sources.find(
    (s) => s.id === (mode === "camera-only" ? "camera" : mode)
  )
  const step = !active ? 0 : review ? 3 : recording ? 2 : 1
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    heading.current?.focus({ preventScroll: true })
    heading.current?.closest("main")?.scrollTo(0, 0)
  }, [step, active?.id])
  return (
    <main className="live-capture-page" data-testid="live-capture-page">
      <header className="live-capture-header">
        <Button type="button" size="sm" variant="ghost" onClick={onLeave}>
          <ArrowLeft size={15} /> Back to library
        </Button>
        <span>{project}</span>
      </header>
      <section className="capture-workspace" aria-label="Live recording">
        {mode !== "meet" && (
          <ol className="capture-steps" aria-label="Recording progress">
            {steps.map((label, index) => (
              <li
                key={label}
                aria-current={step === index ? "step" : undefined}
                data-done={index < step}
              >
                <span>{index < step ? <Check size={13} /> : index + 1}</span>
                {label}
              </li>
            ))}
          </ol>
        )}
        <h1 tabIndex={-1} ref={heading}>
          {!active
            ? "What would you like to record?"
            : review
              ? "Review your recording"
              : recording
                ? "Recording in progress"
                : mode === "meet"
                  ? "Google Meet"
                  : active.title + " setup"}
        </h1>
        {!active ? (
          <div className="capture-sources">
            {sources.map(({ id, icon: Icon, title, description }) => (
              <button
                type="button"
                key={id}
                aria-label={title}
                onClick={() => onChoose(id)}
              >
                <Icon size={22} strokeWidth={1.6} />
                <span>
                  <strong>{title}</strong>
                  <small>{description}</small>
                </span>
                <ChevronRight size={17} />
              </button>
            ))}
          </div>
        ) : (
          <>
            {step === 1 && (
              <Button
                type="button"
                size="sm"
                variant="link"
                disabled={pending}
                onClick={() => onChoose("")}
              >
                <ArrowLeft size={13} /> Change source
              </Button>
            )}
            {children}
          </>
        )}
      </section>
    </main>
  )
}
