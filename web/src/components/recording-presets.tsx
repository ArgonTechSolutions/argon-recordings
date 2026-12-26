import { Cloud, Server, Smartphone } from "lucide-react"
import { useTranslation } from "@/lib/i18n"
import type { FinalProvider, LiveProvider } from "@/lib/recording-preset"

export function RecordingPresets({
  live,
  final,
  pending,
  offline,
  apiAvailable,
  onChoose,
}: {
  live: LiveProvider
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
  const preview = live === "server" ? "local" : live
  const label = (value: FinalProvider | "off") =>
    choices.find((item) => item.value === value)?.label ?? t("Off")
  return (
    <fieldset className="recording-presets" disabled={pending}>
      <legend>{t("Transcription")}</legend>
      <div>
        {choices.map(({ value, label, icon: Icon, disabled }) => (
          <label key={value}>
            <input
              type="radio"
              name="recording-preset"
              value={value}
              disabled={disabled}
              checked={preview === value && final === value}
              onChange={() => onChoose(value)}
            />
            <Icon size={18} />
            {label}
          </label>
        ))}
      </div>
      <div className="preset-description" aria-live="polite">
        {preview !== final && (
          <p>
            {t("Live: {live} · Final: {final}", {
              live: label(preview),
              final: label(final),
            })}
          </p>
        )}
        {live === "openai" && (
          <p>
            {t(
              "Audio streams to OpenAI. Live captions are billed separately from the saved transcript."
            )}
          </p>
        )}
        {live === "server" && (
          <p>{t("Your server transcribes the audio as you record.")}</p>
        )}
        {live === "device" && final !== "device" && (
          <p>
            {t("Whisper Tiny runs here. Choose the final engine in Review.")}
          </p>
        )}
        {final === "device" && (
          <p>
            {t(
              "Transcription runs here. The first use downloads about 300 MB. Saving uploads the recording and transcript to your project."
            )}
          </p>
        )}
        {final === "openai" && live !== "openai" && (
          <p>{t("OpenAI processes the recording and bills this workspace.")}</p>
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
  )
}
