import { Cloud, Server, Smartphone } from "lucide-react"
import { useTranslation } from "@/lib/i18n"
import type { FinalProvider, LiveProvider } from "@/lib/recording-preset"

export function RecordingPresets({
  live,
  enabled,
  onToggle,
  final,
  pending,
  offline,
  apiAvailable,
  onChoose,
}: {
  live: LiveProvider
  enabled: boolean
  onToggle: (enabled: boolean) => void
  final: FinalProvider
  pending: boolean
  offline?: boolean
  apiAvailable?: boolean
  onChoose: (preset: FinalProvider) => void
}) {
  const t = useTranslation()
  const choices = [
    {
      value: "local",
      label: t("Self-hosted"),
      icon: Server,
      disabled: offline,
    },
    {
      value: "device",
      label: t("On device"),
      icon: Smartphone,
      disabled: false,
    },
    { value: "openai", label: "OpenAI", icon: Cloud, disabled: !apiAvailable },
  ] as const
  const liveUnavailable =
    (live === "server" && offline) || (live === "openai" && !apiAvailable)
  return (
    <>
      <fieldset className="recording-presets" disabled={pending}>
        <legend>{t("Final transcription")}</legend>
        <div>
          {choices.map(({ value, label, icon: Icon, disabled }) => (
            <label key={value}>
              <input
                type="radio"
                name="recording-preset"
                value={value}
                disabled={disabled}
                checked={final === value}
                onChange={() => onChoose(value)}
              />
              <Icon size={18} />
              {label}
            </label>
          ))}
        </div>
        <div className="preset-description" aria-live="polite">
          {final === "device" && (
            <p>
              {t(
                "Transcription runs here. The first use downloads about 300 MB. Saving uploads the recording and transcript to your project."
              )}
            </p>
          )}
          {final === "openai" && (
            <p>
              {t("OpenAI transcribes the audio when you save. Charges apply.")}
            </p>
          )}
          {offline && final === "local" && (
            <p>
              {t(
                "Server offline. You can record now and choose how to transcribe when you save."
              )}
            </p>
          )}
        </div>
      </fieldset>
      <label className="live-switch">
        <span>
          {t("Live transcription")}
          <small id="live-transcription-info">
            {liveUnavailable
              ? t("Self-hosted live preview needs an online worker.")
              : live === "openai"
                ? enabled
                  ? t(
                      "Audio streams to OpenAI. Live captions are billed separately from the saved transcript."
                    )
                  : t("OpenAI Realtime costs extra.")
                : live === "server"
                  ? t("Live captions on your server.")
                  : t(
                      "Live captions on this device. First download about 41 MB."
                    )}
          </small>
        </span>
        <input
          type="checkbox"
          role="switch"
          aria-label={t("Live transcription")}
          aria-describedby="live-transcription-info"
          disabled={pending || liveUnavailable}
          checked={enabled}
          onChange={(event) => onToggle(event.target.checked)}
        />
      </label>
    </>
  )
}
