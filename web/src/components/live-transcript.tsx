import { translate, translateDetail, useTranslation } from "@/lib/i18n"
import { recordSample } from "@/lib/transcription-debug"
import { browserWhisper } from "@/lib/browser-whisper"
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import { accountHeaders } from "@/lib/account-session"

type Packet = { pcm: ArrayBuffer; finish: boolean }
type Props = {
  debugId?: string
  setup: boolean
  pending: boolean
  projectId: string
  stream: MediaStream | null
  apiAvailable?: boolean
  inferenceOffline?: boolean
}

export function LiveTranscript({
  debugId,
  projectId,
  stream,
  apiAvailable,
  inferenceOffline,
  setup,
  pending,
}: Props) {
  const t = useTranslation()
  const [mode, setMode] = useState("off")
  if (setup && inferenceOffline && mode === "server") setMode("off")
  const local = useRef<ReturnType<typeof browserWhisper> | null>(null)
  const [model, setModel] = useState<"loading" | "ready" | "failed">("loading")
  const [previewLanguage, setPreviewLanguage] = useState("es")
  const [stats, setStats] = useState<string>()
  const prepareLocal = useCallback(() => {
    local.current?.close()
    setModel("loading")
    try {
      const start = performance.now()
      local.current = browserWhisper(
        () => {
          setModel("ready")
          recordSample(debugId, {
            engine: "Whisper Tiny",
            audioMs: 0,
            elapsedMs: 0,
            loadMs: performance.now() - start,
          })
        },
        () => setModel("failed")
      )
    } catch {
      setModel("failed")
    }
  }, [debugId])
  useEffect(() => {
    // A completed take releases the worker. A retake keeps the user's choices.
    if (!setup || mode !== "device" || local.current) return
    const id = window.setTimeout(prepareLocal, 0)
    return () => clearTimeout(id)
  }, [setup, mode, prepareLocal])
  useEffect(() => () => local.current?.close(), [])
  const [caption, setCaption] = useState("")
  const [error, setError] = useState("")
  const previous = useRef<AbortController | null>(null)
  const output = useRef<HTMLParagraphElement>(null)
  const [following, setFollowing] = useState(true)
  useEffect(() => () => previous.current?.abort(), [])
  useLayoutEffect(() => {
    const area = output.current
    if (!area || !following) return
    const scrollToEnd = () => {
      area.scrollTop = area.scrollHeight
    }
    scrollToEnd()
    const observer = new ResizeObserver(scrollToEnd)
    observer.observe(area)
    return () => observer.disconnect()
  }, [following, setup, mode])
  useLayoutEffect(() => {
    const area = output.current
    if (area && following) area.scrollTop = area.scrollHeight
  }, [caption, following])

  useEffect(() => {
    if (!stream || mode === "off") return
    previous.current?.abort()
    const controller = new AbortController()
    previous.current = controller
    const { signal } = controller
    const tiny = mode === "device" ? local.current : null
    const cloud = mode === "openai"
    const rate = cloud ? 24000 : 16000
    const queue: (Packet & { received: number })[] = []
    let skipped = 0
    let context: AudioContext | undefined
    let node: AudioWorkletNode | undefined
    let stopped = false
    let sending = false
    let sequence = 0
    let committed = ""
    const close = () => {
      node?.disconnect()
      if (context && context.state !== "closed") void context.close()
    }
    signal.addEventListener("abort", close, { once: true })
    const fail = (message: string) => {
      if (signal.aborted) return
      controller.abort()
      setError(message + translate(" Your recording is unaffected."))
    }
    async function send(token: string) {
      if (sending) return
      sending = true
      try {
        while (queue.length && !signal.aborted) {
          const { pcm, finish, received } = queue.shift()!
          if (pcm.byteLength < rate / 5 && (!cloud || !sequence)) continue
          const started = performance.now()
          const audioMs = (pcm.byteLength * 1000) / (2 * rate)
          const measure = () => {
            if (!debugId || !audioMs) return
            setStats(
              recordSample(debugId, {
                engine: cloud
                  ? "OpenAI Realtime"
                  : tiny
                    ? "Whisper Tiny"
                    : "Turbo",
                audioMs,
                elapsedMs: performance.now() - started,
                queued: queue.length,
                skipped,
                waitMs: started - received,
              })
            )
          }
          if (mode === "device") {
            if (!tiny) return fail(translate("Local preview unavailable."))
            const text = await tiny.transcribe(pcm, previewLanguage)
            if (signal.aborted) return
            measure()
            committed = (committed + " " + text.trim()).trim()
            setCaption(committed)
            continue
          }
          const path = cloud
            ? "realtime/" +
              token +
              "?sequence=" +
              sequence++ +
              "&finish=" +
              finish
            : "live-transcript"
          const response = await fetch(
            "/api/projects/" + projectId + "/" + path,
            {
              method: "POST",
              headers: {
                ...accountHeaders(),
                "Content-Type": "application/octet-stream",
              },
              body: pcm,
              signal: AbortSignal.any([
                signal,
                AbortSignal.timeout(cloud ? 22000 : 62000),
              ]),
            }
          )
          if (!response.ok) {
            const body = await response.json().catch(() => null)
            fail(
              typeof body?.detail === "string"
                ? translateDetail(body.detail)
                : translate("Live transcript unavailable.")
            )
            return
          }
          const { text, final } = await response.json()
          if (signal.aborted) return
          measure()
          const next = (committed + " " + text.trim()).trim()
          if (!cloud || final) committed = next
          setCaption(next)
        }
      } catch {
        fail(translate("Live transcript disconnected."))
      } finally {
        sending = false
      }
    }
    async function start() {
      await Promise.resolve()
      if (signal.aborted || stopped) return
      setStats(undefined)
      setFollowing(true)
      setCaption("")
      setError("")
      if (!stream?.getAudioTracks().length)
        return fail(translate("No audio input for live transcription."))
      const token = crypto.randomUUID()
      context = new AudioContext({ sampleRate: rate })
      await context.resume()
      await context.audioWorklet.addModule("/live-audio.js")
      if (signal.aborted || stopped) return
      node = new AudioWorkletNode(context, "live-audio", {
        processorOptions: { frames: rate * (cloud ? 1 : 6) },
      })
      node.port.onmessage = ({ data }: MessageEvent<Packet>) => {
        if (signal.aborted) return
        if (data.finish) close()
        if (cloud && queue.length >= 12)
          return fail(translate("Live transcript fell behind and stopped."))
        if (!cloud && queue.length >= 2) {
          queue.shift()
          skipped++
          setError(
            translate("Transcription is catching up. Some preview audio was skipped. This does not affect the recording.")
          )
        }
        queue.push({ ...data, received: performance.now() })
        void send(token)
      }
      node.onprocessorerror = () => fail(translate("Live audio processing stopped."))
      context
        .createMediaStreamSource(stream)
        .connect(node)
        .connect(context.destination)
    }
    void start().catch(() =>
      fail(translate("This browser could not start live transcription."))
    )
    return () => {
      stopped = true
      if (tiny) {
        controller.abort()
        tiny.close()
        if (local.current === tiny) local.current = null
      } else if (node && !signal.aborted) node.port.postMessage("finish")
      else close()
    }
  }, [mode, projectId, stream, previewLanguage, debugId])

  if (setup)
    return (
      <fieldset className="caption-options" disabled={pending}>
        <legend>{t("Live preview")}</legend>
        <div>
          {[
            ["off", t("Off")],
            ["device", t("Local")],
            ["server", t("Self-hosted")],
            ...(apiAvailable ? [["openai", "OpenAI Realtime"]] : []),
          ].map(([value, label]) => (
            <label key={value}>
              <input
                type="radio"
                name="preview"
                disabled={value === "server" && inferenceOffline}
                value={value}
                checked={mode === value}
                onChange={() => {
                  previous.current?.abort()
                  if (value === "device") prepareLocal()
                  else {
                    local.current?.close()
                    local.current = null
                  }
                  setMode(value)
                  setCaption("")
                  setError("")
                }}
              />
              {label}
            </label>
          ))}
        </div>
        <p>
          {mode === "openai"
            ? t("Audio streams to OpenAI. Live captions are billed separately from the saved transcript.")
            : mode === "device"
              ? t("Whisper Tiny runs here. Choose the final engine in Review.")
              : mode === "server"
                ? t("Six-second clips go to the server. Captions may lag or skip clips when busy.")
                : t("Choose the final transcription in Review.")}
        </p>
        {inferenceOffline && <small>{t("Self-hosted live preview needs an online worker.")}</small>}
        {mode === "device" && (
          <small className="preview-model">
            <select
              aria-label={t("Preview language")}
              value={previewLanguage}
              onChange={(e) => setPreviewLanguage(e.target.value)}
            >
              <option value="es">{t("Spanish")}</option>
              <option value="en">{t("English")}</option>
            </select>
            <span role="status">
              {model === "ready" ? (
                t("Whisper Tiny ready")
              ) : model === "failed" ? (
                <button type="button" onClick={prepareLocal}>
                  {t("Retry download")}
                </button>
              ) : (
                t("Loading Whisper Tiny… (~41 MB)")
              )}
            </span>
          </small>
        )}
      </fieldset>
    )
  if (mode === "off") return null
  return (
    <section className="live-transcript-panel" aria-label={t("Live transcript")}>
      <h2>
        {stream ? t("Live transcript") : t("Temporary preview")} ·{" "}
        {mode === "server"
          ? t("Self-hosted")
          : mode === "device"
            ? t("Local")
            : "OpenAI Realtime"}
      </h2>
      {stream && mode === "device" && !error && model !== "ready" && (
        <p role="status">
          {model === "loading"
            ? t("Loading Whisper Tiny…")
            : t("Local preview unavailable. Recording continues.")}
        </p>
      )}
      {debugId && stats && <small>{stats}</small>}
      {error && <p role="alert">{error}</p>}
      <p
        ref={output}
        className="live-transcript-scroll wrap-anywhere"
        role="region"
        aria-label={t("Transcript preview")}
        tabIndex={0}
        aria-live={following ? "polite" : "off"}
        onScroll={({ currentTarget: area }) => {
          setFollowing(
            area.scrollHeight - area.clientHeight - area.scrollTop <= 4
          )
        }}
      >
        {caption ||
          (stream && !error && (mode !== "device" || model === "ready")
            ? t("Listening…")
            : "")}
      </p>
      {!following && (
        <button
          type="button"
          className="live-transcript-latest"
          onClick={() => {
            output.current?.focus({ preventScroll: true })
            setFollowing(true)
          }}
        >
          {t("↓ Jump to latest")}
        </button>
      )}
    </section>
  )
}
