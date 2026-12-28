import { useTranslation } from "@/lib/i18n"
import { useEffect, useRef, type ReactNode } from "react"
import { ArrowLeft, Check, ChevronDown, Folder, Mic, MonitorUp, Plus, Video } from "lucide-react"
import { Button } from "@/components/ui/button"

const videoSources = [
  { id: "camera", title: "Camera", icon: Video },
  { id: "screen", title: "Screen", icon: MonitorUp },
] as const

export function CaptureInputs({
  video,
  microphone,
  microphonePreview,
  pending,
  onVideo,
  onMicrophone,
}: {
  video: "camera" | "screen" | null
  microphone: boolean
  microphonePreview: ReactNode
  pending: boolean
  onVideo: (value: "camera" | "screen" | null) => void
  onMicrophone: (enabled: boolean) => void
}) {
  const t = useTranslation()
  return (
    <fieldset className="capture-inputs" disabled={pending}>
      <legend className="sr-only">{t("Recording source")}</legend>
      <div className="microphone-input">
        <label>
          <Mic size={18} />
          {t("Microphone")}
          <input
            type="checkbox"
            aria-label={t("Include my microphone")}
            disabled={!video}
            checked={microphone}
            onChange={(event) => onMicrophone(event.target.checked)}
          />
        </label>
        {microphonePreview}
      </div>
      {videoSources.map(({ id, title, icon: Icon }) => (
        <button
          type="button"
          key={id}
          aria-pressed={video === id}
          onClick={() => onVideo(video === id ? null : id)}
        >
          <Icon size={18} />
          {t(title)}
          {video === id ? <Check size={15} /> : <Plus size={15} />}
        </button>
      ))}
    </fieldset>
  )
}

export function CapturePage({
  project,
  onChooseProject,
  recording,
  review,
  onLeave,
  children,
}: {
  project: string
  onChooseProject?: () => void
  recording: boolean
  review: boolean
  onLeave: () => void
  children: ReactNode
}) {
  const t = useTranslation()
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    heading.current?.focus({ preventScroll: true })
    heading.current?.closest("main")?.scrollTo(0, 0)
  }, [recording, review])
  return (
    <main className="live-capture-page" data-testid="live-capture-page">
      <header className="live-capture-header">
        <Button type="button" size="sm" variant="ghost" onClick={onLeave}>
          <ArrowLeft size={15} /> {t("Back to library")}
        </Button>
        {onChooseProject ? (
          <Button type="button" variant="ghost" className="capture-destination"
            onClick={onChooseProject} title={t("Choose a project")}
            aria-label={t("Save to {project}", { project })} aria-haspopup="dialog">
            <Folder aria-hidden="true" /><span>{project}</span><ChevronDown aria-hidden="true" />
          </Button>
        ) : <span title={project}>{t("Save to {project}", { project })}</span>}
      </header>
      <section className="capture-workspace" aria-label={t("Live recording")}>
        <h1 tabIndex={-1} ref={heading}>
          {review
            ? t("Review your recording")
            : recording
              ? t("Recording in progress")
              : t("New recording")}
        </h1>
        {children}
      </section>
    </main>
  )
}
