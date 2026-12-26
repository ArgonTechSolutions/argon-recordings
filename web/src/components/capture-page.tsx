import { useTranslation } from "@/lib/i18n"
import { useEffect, useRef, type ReactNode } from "react"
import {
  ArrowLeft,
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
] as const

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
  const t = useTranslation()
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
          <ArrowLeft size={15} /> {t("Back to library")}
        </Button>
        <span title={project}>{t("Save to {project}", { project })}</span>
      </header>
      <section className="capture-workspace" aria-label={t("Live recording")}>
        <div className="capture-title">
          <h1 tabIndex={-1} ref={heading}>
            {!active
              ? t("What would you like to record?")
              : review
                ? t("Review your recording")
                : recording
                  ? t("Recording in progress")
                  : mode === "meet"
                    ? "Google Meet"
                    : t(active.title)}
          </h1>
          {step === 1 && (
            <Button
              type="button"
              size="sm"
              variant="link"
              disabled={pending}
              onClick={() => onChoose("")}
            >
              {t("Change source")} <ChevronRight size={15} />
            </Button>
          )}
        </div>
        {!active ? (
          <div className="capture-sources">
            <p>
              {t(
                "Choose a source. You can check your settings before recording."
              )}
            </p>
            {sources.map(({ id, icon: Icon, title, description }) => (
              <button
                type="button"
                key={id}
                aria-label={t(title)}
                onClick={() => onChoose(id)}
              >
                <Icon size={22} strokeWidth={1.6} />
                <span>
                  <strong>{t(title)}</strong>
                  <small>{t(description)}</small>
                </span>
                <ChevronRight size={17} />
              </button>
            ))}
          </div>
        ) : (
          children
        )}
      </section>
    </main>
  )
}
