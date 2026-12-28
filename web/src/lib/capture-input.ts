import { useCallback, useEffect, useRef, useState } from "react"
import type { Message } from "@/lib/i18n"

type Input = {
  track?: MediaStreamTrack
  audio?: MediaStreamTrack
  error?: Message
  pending?: boolean
}

function stop(stream: MediaStream) {
  stream.getTracks().forEach((track) => track.stop())
}

// Each source owns its own permission request. Removing one source must never
// cancel another or retain a stream that arrived after the user left.
export function useCaptureInput() {
  const generation = useRef(0)
  const current = useRef<MediaStream | null>(null)
  const [input, setInput] = useState<Input>({})
  const release = useCallback(() => {
    generation.current++
    if (current.current) stop(current.current)
    current.current = null
    setInput({})
  }, [])

  const prepare = useCallback(
    async (
      kind: "audio" | "video",
      request: (isCurrent: () => boolean) => Promise<MediaStream>,
      failure: Message,
      ended: Message = failure
    ) => {
      release()
      const token = generation.current
      setInput({ pending: true })
      try {
        const stream = await request(() => token === generation.current)
        if (token !== generation.current) {
          stop(stream)
          return
        }
        const track = stream
          .getTracks()
          .find((t) => t.kind === kind && t.readyState === "live")
        if (!track) {
          stop(stream)
          setInput({ error: failure })
          return
        }
        current.current = stream
        track.addEventListener(
          "ended",
          () => {
            if (token !== generation.current) return
            release()
            setInput({ error: ended })
          },
          { once: true }
        )
        const audio =
          kind === "video"
            ? stream
                .getAudioTracks()
                .find((t) => t.readyState === "live" && t.enabled)
            : undefined
        audio?.addEventListener(
          "ended",
          () => {
            if (token === generation.current) setInput({ track })
          },
          { once: true }
        )
        setInput({ track, audio })
        return track
      } catch {
        if (token === generation.current)
          setInput({
            error: !window.isSecureContext
              ? "Camera, microphone, and screen capture require HTTPS or localhost. Open this app securely and try again."
              : failure,
          })
      }
    },
    [release]
  )

  const removeAudio = () => {
    current.current?.getAudioTracks().forEach((track) => track.stop())
    setInput((previous) => ({ ...previous, audio: undefined }))
  }
  const setEnabled = (enabled: boolean) => {
    current.current?.getAudioTracks().forEach((track) => {
      track.enabled = enabled
    })
  }
  return { ...input, prepare, release, removeAudio, setEnabled }
}

type Signal =
  "idle" | "listening" | "signal" | "silent" | "muted" | "unavailable"

// The meter observes the track locally, independently of MediaRecorder and
// transcription. Keep it running across the transition from preview to capture.
export function useAudioLevel(track: MediaStreamTrack | undefined) {
  const meter = useRef<HTMLMeterElement>(null)
  const fill = useRef<HTMLSpanElement>(null)
  const [signal, setSignal] = useState<Signal>("idle")
  useEffect(() => {
    if (!track) return
    let context: AudioContext | undefined
    let timer: number | undefined
    const resume = () => {
      if (context?.state === "suspended")
        void context.resume().catch(() => undefined)
    }
    try {
      context = new AudioContext()
      const analyser = context.createAnalyser()
      analyser.fftSize = 2048
      context
        .createMediaStreamSource(new MediaStream([track]))
        .connect(analyser)
      const samples = new Float32Array(analyser.fftSize)
      let level = 0
      let lastSignalAt = 0
      let startedAt = 0
      resume()
      window.addEventListener("click", resume)
      timer = window.setInterval(() => {
        if (context?.state !== "running") {
          setSignal("unavailable")
          return
        }
        analyser.getFloatTimeDomainData(samples)
        let sum = 0
        for (const sample of samples) sum += sample * sample
        const muted = !track.enabled || track.muted
        const rms = muted ? 0 : Math.sqrt(sum / samples.length)
        // Fast attack, gradual decay so short syllables remain visible.
        level = muted ? 0 : Math.max(level * 0.8, Math.min(1, rms * 12))
        if (meter.current) meter.current.value = level
        if (fill.current) fill.current.style.transform = `scaleX(${level})`
        const now = Date.now()
        if (!startedAt) startedAt = now
        if (rms >= 0.006) lastSignalAt = now
        setSignal(
          muted
            ? "muted"
            : now - (lastSignalAt || startedAt) >= 5000
              ? "silent"
              : lastSignalAt
                ? "signal"
                : "listening"
        )
      }, 60)
    } catch {
      // An unavailable analyser should not prevent recording.
      timer = window.setTimeout(() => setSignal("unavailable"), 0)
    }
    return () => {
      window.removeEventListener("click", resume)
      window.clearInterval(timer)
      void context?.close().catch(() => undefined)
    }
  }, [track])
  return { meter, fill, signal }
}
