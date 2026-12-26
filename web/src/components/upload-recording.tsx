import { OfflineQueue, useOfflineQueue } from "@/components/offline-queue"
import { translate, useTranslation } from "@/lib/i18n"
import { useAccountSession } from "@/components/accounts"
import { transcribeOnDevice } from "@/lib/device-transcript"
import { useCallback, useEffect, useRef, useState } from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import {
  ChevronDown,
  Square,
  ArrowRight,
  AudioLines,
  FileVideo,
  Mic,
  Circle,
  Upload,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { ValueSelect } from "@/components/value-select"
import { MeetingCapture } from "@/components/meeting-capture"
import { RecordingPresets } from "@/components/recording-presets"
import { recordingDefaults, type FinalProvider } from "@/lib/recording-preset"
import { CapturePage } from "@/components/capture-page"
import { LiveTranscript } from "@/components/live-transcript"
import "@/components/live-capture.css"
import "@/components/audio-test.css"
import {
  preview,
  request,
  uploadSource,
  type Project,
  type Recording,
} from "@/lib/api"

const size = (bytes: number) =>
  bytes < 1024 ** 2
    ? `${Math.round(bytes / 1024)} KB`
    : `${(bytes / 1024 ** 2).toFixed(1)} MB`

const missingScreenAudio =
  "No shared audio. In Chrome or Edge, select the meeting tab and enable tab audio. Otherwise, choose a computer audio input or uncheck “Include shared audio” to continue without meeting sound."

const signalMessage = (
  source: "microphone" | "shared",
  signal: "idle" | "listening" | "signal" | "silent" | "muted"
) => {
  if (signal === "signal") return translate("Sound detected")
  if (signal === "listening") return translate("Waiting for sound…")
  if (signal === "muted") return translate("Microphone muted")
  if (signal === "silent")
    return source === "shared"
      ? translate("No shared sound for 5s. Play audio and check your selected source.")
      : translate("No mic signal. Check the selected input or speak closer.")
  return ""
}

function ExtraOptions({ live, children }: { live: boolean; children: React.ReactNode }) {
  const t = useTranslation()
  if (live) return children
  return (
    <details className="capture-options">
      <summary>{t("More options")}</summary>
      {children}
    </details>
  )
}

export function UploadDialog({
  open,
  onOpenChange,
  source,
  project,
  maxUploadBytes,
  workerOffline,
  inferenceOffline,
  transcriptionApiAvailable,
  diarizationAvailable,
  onComplete,
}: {
  open: boolean
  onOpenChange: (value: boolean) => void
  source: "file" | "live"
  project: Project
  maxUploadBytes?: number
  workerOffline?: boolean
  inferenceOffline?: boolean
  transcriptionApiAvailable?: boolean
  diarizationAvailable?: boolean
  onComplete: (recording: Recording) => void
}) {
  const t = useTranslation()
  const cache = useQueryClient()
  const user = useAccountSession()?.user
  const debugId = user?.admin ? user.id : undefined
  const [file, setFile] = useState<File | null>(null)
  const [title, setTitle] = useState("")
  const [language, setLanguage] = useState("auto")
  const [urgent, setUrgent] = useState(false)
  const [captureMode, setCaptureMode] = useState(
    source === "file" ? "file" : "microphone"
  )
  const [deviceStatus, setDeviceStatus] = useState("")
  const defaults = recordingDefaults(
    source === "live" ? user?.recording_preset : "auto",
    inferenceOffline,
    transcriptionApiAvailable
  )
  const [liveProvider, setLiveProvider] = useState(defaults.live)
  const [transcriptionProvider, setTranscriptionProvider] = useState<FinalProvider>(defaults.final)
  const [advanced, setAdvanced] = useState(false)
  const [reviewOptions, setReviewOptions] = useState(false)
  const [diarize, setDiarize] = useState(false)
  const [shareAudio, setShareAudio] = useState(true)
  const [computerInput, setComputerInput] = useState("")
  const [addMicrophone, setAddMicrophone] = useState(true)
  const [recording, setRecording] = useState(false)
  const [captureHasAudio, setCaptureHasAudio] = useState<boolean | null>(null)
  const queue = useOfflineQueue(inferenceOffline && captureHasAudio !== false ? file : null)
  const [uploadDraftActive, setUploadDraftActive] = useState(false)
  const unavailableApi = transcriptionProvider === "openai" && !transcriptionApiAvailable && !uploadDraftActive
  const blocked = captureHasAudio !== false &&
    (unavailableApi || (inferenceOffline && transcriptionProvider === "local" && !queue.checked))
  const [pendingAction, setPendingAction] = useState<"inputs" | "test" | "record" | null>(null)
  const capturePending = pendingAction !== null
  const [audioInputs, setAudioInputs] = useState<MediaDeviceInfo[]>([])
  const [audioDeviceId, setAudioDeviceId] = useState("__default__")
  const [microphoneMuted, setMicrophoneMuted] = useState(false)
  const [microphoneAvailable, setMicrophoneAvailable] = useState(false)
  const [selectedScreen, setSelectedScreen] = useState<MediaStream | null>(null)
  const [audioTestActive, setAudioTestActive] = useState(false)
  const [microphoneSignal, setMicrophoneSignal] = useState<
    "idle" | "listening" | "signal" | "silent" | "muted"
  >("idle")
  const [sharedSignal, setSharedSignal] = useState<
    "idle" | "listening" | "signal" | "silent"
  >("idle")
  const [elapsedSeconds, setElapsedSeconds] = useState(0)
  const [transcriptStream, setTranscriptStream] = useState<MediaStream | null>(
    null
  )
  const [captureError, setCaptureError] = useState<string | null>(null)
  const [captureMessage, setCaptureMessage] = useState<string | null>(null)
  const [percent, setPercent] = useState(0)
  const abort = useRef<AbortController | null>(null)
  const draft = useRef<{ id: string; projectId: string } | null>(null)
  const projectIdRef = useRef(project.id)
  const mediaStream = useRef<MediaStream | null>(null)
  const microphoneStream = useRef<MediaStream | null>(null)
  const recordingStream = useRef<MediaStream | null>(null)
  const sharedLevel = useRef<HTMLMeterElement>(null)
  const microphoneLevel = useRef<HTMLMeterElement>(null)
  const levelTimer = useRef<number | undefined>(undefined)
  const microphoneLevelTimer = useRef<number | undefined>(undefined)
  const recordingTimer = useRef<number | undefined>(undefined)
  const recordingStartedAt = useRef<number | null>(null)
  const leavingCapture = useRef(false)
  const captureAudioContext = useRef<AudioContext | null>(null)
  const captureStartPending = useRef(false)
  const captureRequestToken = useRef(0)
  const mediaRecorder = useRef<MediaRecorder | null>(null)
  const captureParts = useRef<Blob[]>([])
  const captureBytes = useRef(0)
  const captureOverflowed = useRef(false)
  const discardCapture = useRef(false)
  const capturePreview = useRef<HTMLVideoElement | null>(null)
  const previewUrl = useRef<string | null>(null)
  const [filePreviewUrl, setFilePreviewUrl] = useState<string | null>(null)

  const setSelectedFile = useCallback((chosen: File | null) => {
    if (previewUrl.current) URL.revokeObjectURL(previewUrl.current)
    previewUrl.current = chosen ? URL.createObjectURL(chosen) : null
    setFilePreviewUrl(previewUrl.current)
    setFile(chosen)
  }, [])

  const clearUploadDraft = useCallback(() => {
    draft.current = null
    setUploadDraftActive(false)
  }, [])

  const refreshAudioInputs = useCallback(async () => {
    if (!navigator.mediaDevices?.enumerateDevices) return
    try {
      const devices = await navigator.mediaDevices.enumerateDevices()
      setAudioInputs(
        devices.filter(
          (device) => device.kind === "audioinput" && device.deviceId
        )
      )
    } catch {
      setAudioInputs([])
    }
  }, [])

  const clearAudioMonitors = useCallback(() => {
    window.clearInterval(levelTimer.current)
    window.clearInterval(microphoneLevelTimer.current)
    levelTimer.current = undefined
    microphoneLevelTimer.current = undefined
    if (sharedLevel.current) sharedLevel.current.value = 0
    if (microphoneLevel.current) microphoneLevel.current.value = 0
  }, [])

  const monitorAudio = async (
    stream: MediaStream,
    kind: "microphone" | "shared"
  ) => {
    const track = stream
      .getAudioTracks()
      .find((item) => item.readyState === "live")
    const setSignal =
      kind === "microphone" ? setMicrophoneSignal : setSharedSignal
    const meter = kind === "microphone" ? microphoneLevel : sharedLevel
    if (!track) {
      setSignal("silent")
      return
    }
    const context = captureAudioContext.current ?? new AudioContext()
    captureAudioContext.current = context
    await context.resume()
    if (context !== captureAudioContext.current) return
    const analyser = context.createAnalyser()
    analyser.fftSize = 2048
    context.createMediaStreamSource(stream).connect(analyser)
    const samples = new Float32Array(analyser.fftSize)
    const startedAt = Date.now()
    let lastSignalAt = 0
    setSignal("listening")
    const timer = window.setInterval(() => {
      analyser.getFloatTimeDomainData(samples)
      let sum = 0
      for (const sample of samples) sum += sample * sample
      const rms = Math.sqrt(sum / samples.length)
      if (meter.current) meter.current.value = Math.min(1, rms * 16)
      const now = Date.now()
      if (kind === "microphone" && (!track.enabled || track.muted)) {
        setMicrophoneSignal("muted")
        if (meter.current) meter.current.value = 0
        return
      }
      if (kind === "shared" && track.muted) {
        setSignal("silent")
        if (meter.current) meter.current.value = 0
        return
      }
      if (rms >= 0.006) {
        lastSignalAt = now
        setSignal("signal")
      } else if (now - (lastSignalAt || startedAt) >= 5000) {
        setSignal("silent")
      }
    }, 150)
    if (kind === "microphone") microphoneLevelTimer.current = timer
    else levelTimer.current = timer
  }

  const revealMicrophones = async () => {
    if (capturePending) return
    const token = ++captureRequestToken.current
    setPendingAction("inputs")
    setCaptureError(null)
    try {
      const input = microphoneStream.current
        ?.getAudioTracks()
        .some((track) => track.readyState === "live")
        ? microphoneStream.current
        : await navigator.mediaDevices.getUserMedia({
            audio:
              audioDeviceId !== "__default__"
                ? { deviceId: { exact: audioDeviceId } }
                : true,
          })
      if (token !== captureRequestToken.current || !open) {
        input.getTracks().forEach((track) => track.stop())
        return
      }
      await refreshAudioInputs()
      if (input !== microphoneStream.current) {
        input.getTracks().forEach((track) => track.stop())
      }
    } catch {
      setCaptureError(t("Allow microphone access to list your devices."))
    } finally {
      setPendingAction(null)
    }
  }

  const releaseCapture = useCallback(() => {
    recordingStream.current
      ?.getTracks()
      .filter((track) => !mediaStream.current?.getTracks().includes(track))
      .forEach((track) => track.stop())
    mediaStream.current?.getTracks().forEach((track) => track.stop())
    microphoneStream.current?.getTracks().forEach((track) => track.stop())
    clearAudioMonitors()
    window.clearInterval(recordingTimer.current)
    if (captureAudioContext.current) void captureAudioContext.current.close()
    setSelectedScreen(null)
    mediaStream.current = null
    microphoneStream.current = null
    recordingStream.current = null
    captureAudioContext.current = null
    recordingStartedAt.current = null
    setTranscriptStream(null)
    setMicrophoneMuted(false)
    setMicrophoneAvailable(false)
    setAudioTestActive(false)
    setMicrophoneSignal("idle")
    setSharedSignal("idle")
    if (capturePreview.current) capturePreview.current.srcObject = null
    setRecording(false)
  }, [clearAudioMonitors])

  const stopCapture = () => {
    if (mediaRecorder.current?.state === "recording") {
      mediaRecorder.current.stop()
    } else {
      releaseCapture()
    }
  }

  useEffect(() => {
    if ((recording || selectedScreen) && capturePreview.current && mediaStream.current) {
      capturePreview.current.srcObject = mediaStream.current
      void capturePreview.current.play().catch(() => undefined)
    }
  }, [recording, captureMode, selectedScreen])

  useEffect(() => {
    if (source !== "live" || !open || !navigator.mediaDevices?.enumerateDevices)
      return
    const refresh = () => void refreshAudioInputs()
    refresh()
    navigator.mediaDevices.addEventListener?.("devicechange", refresh)
    return () =>
      navigator.mediaDevices.removeEventListener?.("devicechange", refresh)
  }, [source, open, refreshAudioInputs])

  useEffect(
    () => () => {
      captureRequestToken.current++
      abort.current?.abort()
      if (mediaRecorder.current?.state === "recording")
        mediaRecorder.current.stop()
      releaseCapture()
      if (previewUrl.current) URL.revokeObjectURL(previewUrl.current)
    },
    [releaseCapture]
  )
  const mutation = useMutation({
    mutationFn: async () => {
      if (!file) throw new Error(t("Choose a file first"))
      if (!maxUploadBytes)
        throw new Error(t("Upload settings unavailable. Try again."))
      if (file.size > maxUploadBytes)
        throw new Error(t("Choose a file up to {size}", { size: size(maxUploadBytes) }))
      abort.current = new AbortController()
      setPercent(0)
      if (!draft.current || draft.current.projectId !== project.id) {
        const uploadProjectId = project.id
        const signal = abort.current.signal
        let deviceSegments
        if (transcriptionProvider === "device") {
          setDeviceStatus(t("Reading audio on this device…"))
          try {
            deviceSegments = await transcribeOnDevice(
              file,
              language,
              signal,
              setDeviceStatus,
              debugId
            )
            signal.throwIfAborted()
          } finally {
            setDeviceStatus("")
          }
        }
        const r = await request<Recording>(
          `/api/projects/${uploadProjectId}/recordings`,
          {
            method: "POST",
            signal,
            body: JSON.stringify({
              title,
              filename: file.name,
              language,
              priority: urgent ? "urgent" : "normal",
              transcription_provider: transcriptionProvider,
              device_segments: deviceSegments,
              diarize,
            }),
          }
        )
        if (projectIdRef.current !== uploadProjectId)
          throw new Error(
            t("The project changed before this recording could upload.")
          )
        draft.current = { id: r.id, projectId: project.id }
        setUploadDraftActive(true)
      }
      if (draft.current.projectId !== projectIdRef.current)
        throw new Error(
          t("The project changed before this recording could upload.")
        )
      return uploadSource(
        draft.current.id,
        file,
        setPercent,
        abort.current.signal
      )
    },
    onSuccess: (r) => {
      const key = ["recordings", r.project_id]
      cache.setQueryData<Recording[]>(key, (rows = []) => [
        r, ...rows.filter(row => row.id !== r.id),
      ])
      void cache.invalidateQueries({ queryKey: key })
      void cache.invalidateQueries({ queryKey: ["projects"] })
      clearUploadDraft()
      setSelectedFile(null)
      setTitle("")
      setShareAudio(true)
      setCaptureMode(source === "file" ? "file" : "microphone")
      setCaptureHasAudio(null)
      setTranscriptionProvider("local")
      setDiarize(false)
      setCaptureError(null)
      setCaptureMessage(null)
      onComplete(r)
    },
  })
  const resetMutation = mutation.reset
  const mutationPending = mutation.isPending

  useEffect(() => {
    if (source !== "live" || !open) return
    const warnBeforeLeaving = (event: BeforeUnloadEvent) => {
      if (
        !recording &&
        !capturePending &&
        !file &&
        !uploadDraftActive &&
        !mutationPending
      )
        return
      event.preventDefault()
      event.returnValue = ""
    }
    window.addEventListener("beforeunload", warnBeforeLeaving)
    return () => window.removeEventListener("beforeunload", warnBeforeLeaving)
  }, [
    source,
    open,
    recording,
    capturePending,
    file,
    uploadDraftActive,
    mutationPending,
  ])

  const toggleMicrophone = () => {
    const microphone = microphoneStream.current
    const tracks =
      microphone
        ?.getAudioTracks()
        .filter((track) => track.readyState === "live") ?? []
    if (!tracks.length) return
    const enable = !tracks[0].enabled
    tracks.forEach((track) => {
      track.enabled = enable
    })
    setMicrophoneMuted(!enable)
    setMicrophoneSignal(enable ? "listening" : "muted")
  }

  const requestLeave = () => {
    const hasUnsavedWork =
      recording ||
      capturePending ||
      Boolean(file) ||
      uploadDraftActive ||
      mutation.isPending
    if (
      hasUnsavedWork &&
      !window.confirm(
        t("Leave this recording page? The current recording or unsaved take will be discarded.")
      )
    )
      return
    if (mutation.isPending) abort.current?.abort()
    captureRequestToken.current++
    if (recording) {
      leavingCapture.current = true
      discardCapture.current = true
      stopCapture()
    } else {
      releaseCapture()
    }
    onOpenChange(false)
  }

  useEffect(() => {
    if (projectIdRef.current === project.id) return
    projectIdRef.current = project.id
    captureRequestToken.current++
    abort.current?.abort()
    clearUploadDraft()
    setSelectedFile(null)
    setTitle("")
    setCaptureMode(source === "file" ? "file" : "microphone")
    setCaptureHasAudio(null)
    setCaptureError(
      translate("The project changed. Start a new recording in the selected project.")
    )
    setCaptureMessage(null)
    discardCapture.current = true
    if (mediaRecorder.current?.state === "recording") {
      mediaRecorder.current.stop()
    } else {
      releaseCapture()
      if (!mediaRecorder.current) discardCapture.current = false
    }
    resetMutation()
  }, [
    project.id,
    source,
    resetMutation,
    clearUploadDraft,
    setSelectedFile,
    releaseCapture,
  ])
  const selectFile = (chosen: File | null) => {
    captureRequestToken.current++
    if (recording) stopCapture()
    setSelectedFile(chosen)
    setCaptureHasAudio(null)
    setTitle(chosen?.name.replace(/\.[^.]+$/, "").slice(0, 150) ?? "")
    setCaptureError(null)
    setCaptureMessage(null)
    clearUploadDraft()
    mutation.reset()
  }

  const stopAudioTest = () => {
    if (recording) return
    captureRequestToken.current++
    releaseCapture()
    setPendingAction(null)
    setCaptureMessage(null)
  }

  const resetAudioSelection = () => {
    // A video-only selection is independent of the pending audio choice.
    if (!selectedScreen || audioTestActive || selectedScreen.getAudioTracks().length)
      stopAudioTest()
  }

  const requestScreen = async (isCurrent: () => boolean) => {
    const browserAudio = shareAudio && !computerInput
    const options = {
      video: browserAudio ? { displaySurface: "browser" } : true,
      audio: browserAudio,
      systemAudio: browserAudio ? "include" : "exclude",
      windowAudio: browserAudio ? "window" : "exclude",
      selfBrowserSurface: "exclude",
    }
    const prepared = mediaStream.current
    const screen = prepared?.getVideoTracks()[0]?.readyState === "live"
      ? prepared
      : await navigator.mediaDevices.getDisplayMedia(options)
    try {
      if (!isCurrent()) throw new Error(t("Screen sharing cancelled."))
      const video = screen.getVideoTracks()[0]
      if (video?.readyState !== "live")
        throw new Error(t("Screen sharing ended. Choose the screen again."))
      if (screen !== prepared) {
        mediaStream.current = screen
        setSelectedScreen(screen)
        video.addEventListener("ended", () => {
          if (mediaStream.current !== screen || recordingStream.current) return
          captureRequestToken.current++
          releaseCapture()
          setCaptureError(t("Screen sharing ended. Choose the screen again."))
        }, { once: true })
      }
      if (!shareAudio || (computerInput && screen !== prepared)) {
        for (const track of screen.getAudioTracks()) {
          screen.removeTrack(track)
          track.stop()
        }
      }
      if (shareAudio && computerInput && !screen.getAudioTracks().length) {
        const input = await navigator.mediaDevices.getUserMedia({
          audio: {
            deviceId: { exact: computerInput },
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false,
          },
        })
        for (const track of input.getAudioTracks()) screen.addTrack(track)
        if (!isCurrent() || screen.getVideoTracks()[0]?.readyState !== "live")
          throw new Error(t("Screen sharing ended. Choose the screen again."))
      }
      const shared = screen.getAudioTracks()[0]
      if (shareAudio && (shared?.readyState !== "live" || !shared.enabled)) {
        if (computerInput)
          throw new Error(t("Computer audio input unavailable. Select another input."))
        for (const track of screen.getAudioTracks()) {
          screen.removeTrack(track)
          track.stop()
        }
        return null
      }
      return screen
    } catch (error) {
      screen.getTracks().forEach((track) => track.stop())
      throw error
    }
  }

  const testAudio = async () => {
    if (capturePending || recording) return
    if (!window.isSecureContext) {
      setCaptureError(t("Audio tests require HTTPS or localhost."))
      return
    }
    const needsMicrophone =
      captureMode === "microphone" ||
      captureMode === "camera" ||
      (captureMode === "screen" && addMicrophone)
    const needsSharedAudio = captureMode === "screen" && shareAudio
    if (!needsMicrophone && !needsSharedAudio) return
    if (needsMicrophone && !navigator.mediaDevices?.getUserMedia) {
      setCaptureError(t("Audio input is not supported in this browser."))
      return
    }
    clearAudioMonitors()
    if (captureAudioContext.current) {
      void captureAudioContext.current.close().catch(() => undefined)
      captureAudioContext.current = null
    }
    setAudioTestActive(false)
    setMicrophoneSignal("idle")
    setSharedSignal("idle")
    setCaptureError(null)
    setCaptureMessage(null)
    setPendingAction("test")
    const requestToken = ++captureRequestToken.current
    const requestIsCurrent = () =>
      requestToken === captureRequestToken.current && open
    const microphoneConstraint: MediaTrackConstraints =
      audioDeviceId !== "__default__"
        ? { deviceId: { exact: audioDeviceId } }
        : {}
    try {
      if (needsSharedAudio) {
        if (!navigator.mediaDevices.getDisplayMedia) {
          setCaptureError(
            t("Screen audio testing is not supported in this browser.")
          )
          return
        }
        const screen = await requestScreen(requestIsCurrent)
        if (!screen) return
        if (!requestIsCurrent()) {
          releaseCapture()
          return
        }
        await monitorAudio(screen, "shared")
        if (!requestIsCurrent()) return
      }
      if (needsMicrophone) {
        const microphone = microphoneStream.current
          ?.getAudioTracks()
          .some((track) => track.readyState === "live")
          ? microphoneStream.current
          : await navigator.mediaDevices.getUserMedia({
              audio: microphoneConstraint,
            })
        microphoneStream.current = microphone
        if (!requestIsCurrent()) {
          releaseCapture()
          return
        }
        await monitorAudio(microphone, "microphone")
      } else {
        setMicrophoneSignal("idle")
      }
      if (!needsSharedAudio) {
        setSharedSignal("idle")
      }
      if (!requestIsCurrent()) {
        releaseCapture()
        return
      }
      setAudioTestActive(true)
      void refreshAudioInputs()
    } catch (error) {
      releaseCapture()
      if (requestIsCurrent())
        setCaptureError(
          error instanceof DOMException && error.name === "NotAllowedError"
            ? t("Permission was denied. Allow the selected audio source and try again.")
            : error instanceof Error
              ? error.message
              : t("Could not test audio. Check your browser permissions and try again.")
        )
    } finally {
      setPendingAction(null)
    }
  }

  const startCapture = async () => {
    setCaptureError(null)
    setCaptureMessage(null)
    if (!window.isSecureContext) {
      setCaptureError(
        t("Camera, microphone, and screen capture require HTTPS or localhost. Open this app securely and try again.")
      )
      return
    }
    if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
      setCaptureError(
        t("Audio and video recording are not supported in this browser.")
      )
      return
    }
    if (captureStartPending.current) return
    if (!maxUploadBytes) {
      setCaptureError(
        t("Upload settings are unavailable. Wait for them to load before recording.")
      )
      return
    }
    captureStartPending.current = true
    discardCapture.current = false
    setPendingAction("record")
    const requestToken = ++captureRequestToken.current
    const requestIsCurrent = () =>
      requestToken === captureRequestToken.current && open
    const microphoneConstraint: MediaTrackConstraints =
      audioDeviceId !== "__default__"
        ? { deviceId: { exact: audioDeviceId } }
        : {}

    clearAudioMonitors()
    if (captureAudioContext.current) {
      void captureAudioContext.current.close().catch(() => undefined)
      captureAudioContext.current = null
    }
    setAudioTestActive(false)
    setMicrophoneSignal("idle")
    setSharedSignal("idle")

    try {
      let stream: MediaStream
      if (captureMode === "screen") {
        if (!navigator.mediaDevices.getDisplayMedia) {
          setCaptureError(t("Screen capture is not supported in this browser."))
          return
        }
        const screen = await requestScreen(requestIsCurrent)
        if (!screen || !requestIsCurrent()) return
        stream = screen
        if (!shareAudio) {
          setCaptureMessage(
            addMicrophone
              ? t("Only your microphone will be recorded.")
              : t("Screen only. This recording will have no sound.")
          )
        }
      } else if (captureMode === "camera") {
        stream = await navigator.mediaDevices.getUserMedia({
          video: true,
          audio: false,
        })
        mediaStream.current = stream
        if (!requestIsCurrent()) {
          releaseCapture()
          return
        }
        const preparedMicrophone = microphoneStream.current
          ?.getAudioTracks()
          .some((track) => track.readyState === "live")
          ? microphoneStream.current
          : await navigator.mediaDevices.getUserMedia({
              audio: microphoneConstraint,
            })
        microphoneStream.current = preparedMicrophone
        if (!requestIsCurrent()) {
          releaseCapture()
          return
        }
      } else if (captureMode === "camera-only") {
        stream = await navigator.mediaDevices.getUserMedia({
          video: true,
          audio: false,
        })
        mediaStream.current = stream
        if (!requestIsCurrent()) {
          releaseCapture()
          return
        }
      } else {
        const preparedMicrophone = microphoneStream.current
          ?.getAudioTracks()
          .some((track) => track.readyState === "live")
          ? microphoneStream.current
          : await navigator.mediaDevices.getUserMedia({
              audio: microphoneConstraint,
            })
        stream = preparedMicrophone
        microphoneStream.current = stream
        mediaStream.current = stream
        if (!requestIsCurrent()) {
          releaseCapture()
          return
        }
      }

      if (captureMode === "screen" && addMicrophone) {
        const microphone = microphoneStream.current
          ?.getAudioTracks()
          .some((track) => track.readyState === "live")
          ? microphoneStream.current
          : await navigator.mediaDevices.getUserMedia({
              audio: microphoneConstraint,
            })
        microphoneStream.current = microphone
        if (!requestIsCurrent()) {
          releaseCapture()
          return
        }
      }
      if (
        captureMode !== "screen" &&
        captureMode !== "camera-only" &&
        (captureMode === "camera"
          ? !microphoneStream.current
              ?.getAudioTracks()
              .some((track) => track.readyState === "live")
          : stream.getAudioTracks().length === 0)
      ) {
        releaseCapture()
        setCaptureError(
          t("No microphone audio track is available. Check the browser permission and try again.")
        )
        return
      }

      if (
        captureMode === "screen" &&
        !stream.getVideoTracks().some((track) => track.readyState === "live")
      ) {
        releaseCapture()
        setCaptureError(
          t("Screen sharing ended before recording started. Choose the screen again.")
        )
        return
      }
      if (
        (captureMode === "screen" || captureMode === "camera") &&
        addMicrophone &&
        !microphoneStream.current
          ?.getAudioTracks()
          .some((track) => track.readyState === "live")
      ) {
        releaseCapture()
        setCaptureError(
          t("Microphone unavailable. Check permissions or turn off the microphone.")
        )
        return
      }
      if (
        captureMode === "screen" &&
        shareAudio &&
        computerInput &&
        microphoneStream.current?.getAudioTracks()[0]?.getSettings()
          .deviceId === computerInput
      ) {
        throw new Error(
          t("Choose different inputs for computer audio and microphone.")
        )
      }
      let recorderStream = stream
      if (captureMode === "screen") {
        const shared = stream.getAudioTracks()[0]
        const microphone = microphoneStream.current
        if (shareAudio) {
          const context = captureAudioContext.current ?? new AudioContext()
          captureAudioContext.current = context
          await context.resume()
          if (!requestIsCurrent()) {
            releaseCapture()
            return
          }
          if (shared.readyState !== "live" || context.state !== "running") {
            releaseCapture()
            setCaptureError(
              t("Shared audio is unavailable. Please share the meeting tab again.")
            )
            return
          }
          const source = context.createMediaStreamSource(stream)
          if (microphone) {
            const mix = context.createMediaStreamDestination()
            source.connect(mix)
            context.createMediaStreamSource(microphone).connect(mix)
            recorderStream = new MediaStream([
              ...stream.getVideoTracks(),
              ...mix.stream.getAudioTracks(),
            ])
          }
        } else {
          recorderStream = new MediaStream([
            ...stream.getVideoTracks(),
            ...(microphone?.getAudioTracks() ?? []),
          ])
        }
      } else if (captureMode === "camera") {
        recorderStream = new MediaStream([
          ...stream.getVideoTracks(),
          ...(microphoneStream.current?.getAudioTracks() ?? []),
        ])
      }
      const microphoneMeterStream = microphoneStream.current
      const microphoneTrack = microphoneMeterStream?.getAudioTracks()[0]
      if (microphoneMeterStream && microphoneTrack) {
        setMicrophoneAvailable(true)
        microphoneTrack.addEventListener(
          "ended",
          () => {
            if (!requestIsCurrent()) return
            setMicrophoneAvailable(false)
            setCaptureError(
              t("Microphone disconnected. Check your device before recording again.")
            )
          },
          { once: true }
        )
        await monitorAudio(microphoneMeterStream, "microphone")
        if (!requestIsCurrent()) {
          releaseCapture()
          return
        }
      }
      if (captureMode === "screen" && shareAudio)
        await monitorAudio(stream, "shared")
      if (!requestIsCurrent()) return
      setAudioTestActive(false)

      const preferredMime = (
        captureMode === "microphone"
          ? ["audio/webm;codecs=opus", "audio/mp4", "audio/webm"]
          : [
              "video/webm;codecs=vp9,opus",
              "video/webm;codecs=vp8,opus",
              "video/mp4",
              "video/webm",
            ]
      ).find((type) => MediaRecorder.isTypeSupported(type))
      const recorder = preferredMime
        ? new MediaRecorder(recorderStream, { mimeType: preferredMime })
        : new MediaRecorder(recorderStream)
      recordingStream.current = recorderStream
      mediaRecorder.current = recorder
      captureParts.current = []
      captureBytes.current = 0
      captureOverflowed.current = false
      const hasAudio = recorderStream.getAudioTracks().length > 0
      setReviewOptions(false)
      setCaptureHasAudio(hasAudio)
      if (!hasAudio) {
        setTranscriptionProvider("local")
        setDiarize(false)
      }
      setSelectedFile(null)
      setTitle("")
      setMicrophoneMuted(false)
      setRecording(true)
      setTranscriptStream(
        recorderStream.getAudioTracks().length ? recorderStream : null
      )
      void refreshAudioInputs()
      recorder.ondataavailable = (event) => {
        if (event.data.size === 0) return
        const nextBytes = captureBytes.current + event.data.size
        if (nextBytes > maxUploadBytes) {
          captureOverflowed.current = true
          setCaptureError(
            t("Recording stopped at the {size} upload limit. Start a shorter recording.", { size: size(maxUploadBytes) })
          )
          if (recorder.state === "recording") recorder.stop()
          return
        }
        captureBytes.current = nextBytes
        captureParts.current.push(event.data)
      }
      recorder.onerror = () => {
        setCaptureError(
          t("The browser could not record this session. Please try again.")
        )
        releaseCapture()
      }
      recorder.onstop = () => {
        if (recordingStartedAt.current !== null)
          setElapsedSeconds(
            Math.floor((Date.now() - recordingStartedAt.current) / 1000)
          )
        const defaultTitle = new Date().toLocaleString(t.locale, {
          dateStyle: "medium",
          timeStyle: "short",
        })
        const mimeType = recorder.mimeType || "audio/webm"
        const extension = mimeType.includes("mp4") ? "mp4" : "webm"
        const blob = new Blob(captureParts.current, { type: mimeType })
        captureParts.current = []
        captureBytes.current = 0
        releaseCapture()
        if (leavingCapture.current) {
          leavingCapture.current = false
          discardCapture.current = false
          return
        }
        if (discardCapture.current) {
          discardCapture.current = false
          captureParts.current = []
          captureBytes.current = 0
          setCaptureError(
            t("The project changed during recording. Start a new capture in the selected project.")
          )
          return
        }
        if (captureOverflowed.current) {
          captureOverflowed.current = false
          if (blob.size > 0) {
            const capturedFile = new File(
              [blob],
              `recording-${Date.now()}.${extension}`,
              { type: mimeType }
            )
            setSelectedFile(capturedFile)
            setTitle(t("Recording · ") + defaultTitle)
            setCaptureMessage(
              t("The partial take is ready to review and upload ({size}).", { size: size(blob.size) })
            )
            clearUploadDraft()
            mutation.reset()
          } else {
            setCaptureError(
              t("Recording reached the {size} upload limit before a playable chunk was captured.", { size: size(maxUploadBytes) })
            )
          }
          return
        }
        if (blob.size === 0) {
          setCaptureError(
            t("No recording data was captured. Check the selected devices and try again.")
          )
          return
        }
        const capturedFile = new File(
          [blob],
          `recording-${Date.now()}.${extension}`,
          {
            type: mimeType,
          }
        )
        setSelectedFile(capturedFile)
        setTitle(t("Recording · ") + defaultTitle)
        setCaptureMessage(null)
        clearUploadDraft()
        mutation.reset()
      }
      stream.getVideoTracks().forEach((track) => {
        track.addEventListener(
          "ended",
          () => {
            if (recorder.state === "recording") recorder.stop()
          },
          { once: true }
        )
      })
      if (captureMode === "screen" && shareAudio) {
        stream.getAudioTracks()[0].addEventListener(
          "ended",
          () => {
            if (recorder.state !== "recording") return
            setCaptureError(
              t("Shared audio ended. Recording stopped to preserve the captured portion.")
            )
            recorder.stop()
          },
          { once: true }
        )
      }
      recorder.start(250)
      recordingStartedAt.current = Date.now()
      setElapsedSeconds(0)
      recordingTimer.current = window.setInterval(() => {
        if (recordingStartedAt.current !== null)
          setElapsedSeconds(
            Math.floor((Date.now() - recordingStartedAt.current) / 1000)
          )
      }, 1000)
    } catch (error) {
      releaseCapture()
      if (requestIsCurrent())
        setCaptureError(
          error instanceof DOMException && error.name === "NotAllowedError"
            ? t("Permission was denied. Allow access to the selected device and try again.")
            : error instanceof Error
              ? error.message
              : t("Could not start recording. Check your browser permissions and try again.")
        )
    } finally {
      captureStartPending.current = false
      setPendingAction(null)
    }
  }
  const setup = source === "live" && !file && !recording
  // Never change providers mid-stream or silently enable a paid fallback.
  if (setup && !capturePending) {
    if ((liveProvider === "server" && inferenceOffline) ||
        (liveProvider === "openai" && !transcriptionApiAvailable)) setLiveProvider("off")
    if (transcriptionProvider === "openai" && !transcriptionApiAvailable)
      setTranscriptionProvider("local")
  }
  const choosePreset = (value: FinalProvider) => {
    const preset = recordingDefaults(value, inferenceOffline, transcriptionApiAvailable)
    setLiveProvider(preset.live)
    setTranscriptionProvider(preset.final)
    setDiarize(false)
  }
  const needsScreenAudio = Boolean(
    selectedScreen && shareAudio && !computerInput && !selectedScreen.getAudioTracks().length
  )
  useEffect(() => {
    if (needsScreenAudio && !capturePending)
      capturePreview.current?.scrollIntoView({ block: "nearest" })
  }, [needsScreenAudio, capturePending])
  const duplicateInput =
    captureMode === "screen" &&
    shareAudio &&
    addMicrophone &&
    !!computerInput &&
    computerInput === audioDeviceId
  const audioEnabled =
    captureMode !== "camera-only" &&
    (captureMode !== "screen" || shareAudio || addMicrophone)
  const compactReview = source === "live" && !blocked && !queue.checked
  const showOptions = !compactReview || reviewOptions
  const finalLabel = transcriptionProvider === "openai" ? "OpenAI"
    : transcriptionProvider === "device" ? t("On device") : t("Self-hosted")
  const chooseSource = (value: string) => {
    captureRequestToken.current++
    releaseCapture()
    setShareAudio(true)
    setComputerInput("")
    setAddMicrophone(true)
    setCaptureMode(value)
    setAdvanced(false)
    setDiarize(false)
    setElapsedSeconds(0)
    selectFile(null)
  }
  const formContent = (
    <form
      className={source === "live" ? "live-capture-form" : "dialog-form"}
      onSubmit={(e) => {
        e.preventDefault()
        if (captureMode !== "meet" && file && !blocked && !mutation.isPending)
          mutation.mutate()
      }}
    >
      {setup && (captureMode === "camera" || captureMode === "camera-only") && (
        <label className="priority-option">
          <input
            type="checkbox"
            checked={captureMode === "camera"}
            disabled={capturePending}
            onChange={(e) => {
              stopAudioTest()
              setCaptureMode(e.target.checked ? "camera" : "camera-only")
            }}
          />
          {t("Include my microphone")}
        </label>
      )}
      {setup && selectedScreen && (
        <section className="screen-selection">
          <video ref={capturePreview} className="capture-preview" autoPlay muted playsInline />
          <strong role="status">{t("Screen selected · Not recording yet")}</strong>
          {needsScreenAudio && <p role="alert">{t(missingScreenAudio)}</p>}
          <div className="flex flex-wrap gap-2">
            {needsScreenAudio && (
              <Button type="button" size="sm" disabled={capturePending}
                onClick={() => {
                  stopAudioTest()
                  void testAudio()
                }}>
                {t("Choose a tab with audio")}
              </Button>
            )}
            <Button type="button" size="sm" variant="outline" disabled={capturePending}
              onClick={stopAudioTest}>
              {t("Stop sharing")}
            </Button>
          </div>
        </section>
      )}
      {captureMode === "screen" && setup && (
        <label className="priority-option capture-microphone-option">
          <input
            type="checkbox"
            checked={shareAudio}
            disabled={capturePending}
            onChange={(event) => {
              resetAudioSelection()
              setShareAudio(event.target.checked)
              setComputerInput("")
              setCaptureError(null)
            }}
          />
          <span>
            {t("Include shared audio")}
            <small>
              {shareAudio
                ? computerInput
                  ? t("Records all sound routed to the selected input.")
                  : t("Select the meeting tab and enable tab audio in Chrome or Edge.")
                : t("Other participants will not be recorded.")}
            </small>
          </span>
        </label>
      )}
      {captureMode === "screen" && setup && shareAudio && (
        <details
          className="computer-audio-input"
          open={!!computerInput || needsScreenAudio}
        >
          <summary>{t("Computer audio input")}</summary>
          <small>
            {t("If the browser cannot share audio, select Stereo Mix or a virtual loopback device connected to your speakers. Use a separate input for your microphone.")}
          </small>
          {audioInputs.some((device) => device.label) ? (
            <ValueSelect
              label={t("Computer audio input")}
              className="w-full"
              disabled={capturePending}
              value={computerInput || "__browser__"}
              items={[
                { value: "__browser__", label: t("Browser sharing prompt") },
                ...audioInputs
                  .filter(
                    (device) =>
                      device.label &&
                      !["default", "communications"].includes(device.deviceId)
                  )
                  .map((device) => ({
                    value: device.deviceId,
                    label: device.label,
                  })),
              ]}
              onChange={(value) => {
                resetAudioSelection()
                setCaptureError(null)
                setComputerInput(value === "__browser__" ? "" : value)
              }}
            />
          ) : (
            <Button
              type="button"
              variant="outline"
              disabled={capturePending}
              aria-busy={pendingAction === "inputs"} onClick={() => void revealMicrophones()}
            >
              {t("Show audio inputs")}
            </Button>
          )}
        </details>
      )}
      {captureMode === "screen" && setup && (
        <label className="priority-option capture-microphone-option">
          <input
            type="checkbox"
            disabled={capturePending}
            checked={addMicrophone}
            onChange={(event) => {
              resetAudioSelection()
              setAddMicrophone(event.target.checked)
            }}
          />
          <span>{t("Include my microphone")}</span>
        </label>
      )}
      {setup && audioEnabled && captureMode !== "meet" && (
        <>
          <RecordingPresets
            live={liveProvider}
            final={transcriptionProvider}
            pending={capturePending}
            offline={inferenceOffline}
            apiAvailable={transcriptionApiAvailable}
            onChoose={choosePreset}
          />
          {user?.recording_preset === "openai" && !transcriptionApiAvailable && (
            <p className="capture-message" role="status">{t("OpenAI is unavailable. Check the selected transcription method before recording.")}</p>
          )}
          <Button
            type="button"
            variant="ghost"
            className="advanced-toggle"
            aria-expanded={advanced}
            disabled={capturePending}
            onClick={() => {
              if (audioTestActive) stopAudioTest()
              setAdvanced(!advanced)
            }}
          >
            {t("Advanced options")} <ChevronDown size={15} />
          </Button>
        </>
      )}
      {setup && advanced &&
        captureMode !== "camera-only" &&
        captureMode !== "meet" &&
        (captureMode !== "screen" || addMicrophone) && (
          <div className="upload-input-mode">
            <label>{t("Microphone")}</label>
            {audioInputs.length > 0 ? (
              <>
                <ValueSelect
                  label={t("Microphone input")}
                  value={audioDeviceId}
                  disabled={recording || capturePending || mutation.isPending}
                  onChange={(value) => {
                    resetAudioSelection()
                    setAudioDeviceId(value)
                  }}
                  className="w-full"
                  items={[
                    { value: "__default__", label: t("Default microphone") },
                    ...audioInputs.map((device, index) => ({
                      value: device.deviceId,
                      label: device.label || t("Microphone {value}", { value: index + 1 }),
                    })),
                  ]}
                />
              </>
            ) : (
              <Button
                type="button"
                variant="outline"
                disabled={capturePending}
                aria-busy={pendingAction === "inputs"} onClick={() => void revealMicrophones()}
              >
                <Mic size={15} /> {t("Enable microphone selection")}
              </Button>
            )}
          </div>
        )}
      {captureMode === "meet" ? (
        <MeetingCapture
          key={project.id}
          project={project}
          inferenceOffline={inferenceOffline}
          apiAvailable={transcriptionApiAvailable}
          diarizationAvailable={diarizationAvailable}
          openRecording={onComplete}
          recordTab={() => {
            stopAudioTest()
            setCaptureMode("screen")
            setAddMicrophone(true)
            setShareAudio(true)
          }}
        />
      ) : (
        <>
          {captureMode === "file" ? (
            <label
              className={`file-drop ${file ? "has-file" : ""}`}
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault()
                if (!mutation.isPending)
                  if (e.dataTransfer.files[0])
                    selectFile(e.dataTransfer.files[0])
              }}
            >
              <input
                aria-label={t("Choose audio or video file")}
                type="file"
                accept="audio/*,video/*"
                disabled={mutation.isPending}
                onChange={(e) => {
                  if (e.target.files?.[0]) selectFile(e.target.files[0])
                }}
              />
              <div className="upload-icon">
                {file ? (
                  file.type.startsWith("audio/") ? (
                    <AudioLines size={25} />
                  ) : (
                    <FileVideo size={25} />
                  )
                ) : (
                  <Upload size={25} />
                )}
              </div>
              <strong>{file?.name ?? t("Choose a file")}</strong>
              {!file && <span className="drop-hint">{t("Or drop it here")}</span>}
              <span>
                {file
                  ? size(file.size) + t(" · Choose another file")
                  : maxUploadBytes
                    ? t("Audio or video · up to {size}", { size: size(maxUploadBytes) })
                    : t("Loading upload limit…")}
              </span>
            </label>
          ) : (
            <div
              className={recording ? "capture-panel" : "capture-preparation"}
            >
              {!setup && (
                <div className="live-capture-status">
                  <span
                    className={
                      recording
                        ? "live-capture-indicator is-recording"
                        : "live-capture-indicator"
                    }
                  />
                  <strong>
                    {recording ? t("Recording") : file && size(file.size)}
                  </strong>
                  <time aria-label={t("Recording duration")}>
                    {String(Math.floor(elapsedSeconds / 60)).padStart(2, "0")}:
                    {String(elapsedSeconds % 60).padStart(2, "0")}
                  </time>
                </div>
              )}
              {recording && captureMode !== "microphone" && (
                <video
                  ref={capturePreview}
                  className="capture-preview"
                  autoPlay
                  muted
                  playsInline
                />
              )}
              {captureMode === "screen" && recording && shareAudio && (
                <label className="shared-audio-level">
                  {t("Shared audio")}
                  <meter
                    ref={sharedLevel}
                    min={0}
                    max={1}
                    value={0}
                    aria-label={t("Shared audio level")}
                  />
                  <small>{signalMessage("shared", sharedSignal)}</small>
                </label>
              )}
              {recording && microphoneAvailable && (
                <div className="live-microphone-controls">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={toggleMicrophone}
                    aria-label={
                      microphoneMuted ? t("Unmute microphone") : t("Mute microphone")
                    }
                  >
                    <Mic size={14} />{" "}
                    {microphoneMuted ? t("Unmute microphone") : t("Mute microphone")}
                  </Button>
                  <label className="live-microphone-level">
                    {t("Microphone level")}
                    <meter
                      ref={microphoneLevel}
                      min={0}
                      max={1}
                      value={0}
                      aria-label={t("Microphone level")}
                    />
                    <small>
                      {signalMessage("microphone", microphoneSignal)}
                    </small>
                  </label>
                </div>
              )}
              {capturePending && (
                <p role="status">{t("Waiting for device permission…")}</p>
              )}
              {recording && (
                <Button type="button" onClick={stopCapture}>
                  <Square fill="currentColor" size={14} /> {t("Stop recording")}
                </Button>
              )}
            </div>
          )}
          {setup && duplicateInput && (
            <p role="alert">
              {t("Choose different inputs for computer audio and microphone.")}
            </p>
          )}
          {setup && advanced && audioEnabled && (
            <section className="audio-test-panel" aria-label={t("Audio test")}>
              <div className="audio-test-heading">
                <div>
                  <strong>{t("Check your audio")}</strong>
                </div>
                <div className="audio-test-actions">
                  {audioTestActive ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={capturePending}
                      onClick={stopAudioTest}
                    >
                      {t("Stop test")}
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={
                        capturePending || needsScreenAudio || !audioEnabled || duplicateInput
                      }
                      aria-busy={pendingAction === "test"}
                      onClick={() => void testAudio()}
                    >
                      <AudioLines size={14} /> {t("Test audio")}
                    </Button>
                  )}
                </div>
              </div>
              {audioTestActive && (
                <div className="audio-test-signals" aria-live="polite">
                  {(captureMode !== "screen" || addMicrophone) && (
                    <label className="audio-test-signal">
                      <span>{t("Microphone")}</span>
                      <meter
                        ref={microphoneLevel}
                        min={0}
                        max={1}
                        value={0}
                        aria-label={t("Microphone test level")}
                      />
                      <small>
                        {signalMessage("microphone", microphoneSignal)}
                      </small>
                    </label>
                  )}
                  {captureMode === "screen" && shareAudio && (
                    <label className="audio-test-signal">
                      <span>{t("Shared audio")}</span>
                      <meter
                        ref={sharedLevel}
                        min={0}
                        max={1}
                        value={0}
                        aria-label={t("Shared audio test level")}
                      />
                      <small>{signalMessage("shared", sharedSignal)}</small>
                    </label>
                  )}
                </div>
              )}
            </section>
          )}
          {source === "live" && audioEnabled && (
            <LiveTranscript
              advanced={advanced}
              mode={liveProvider}
              setMode={setLiveProvider}
              key={project.id}
              projectId={project.id}
              debugId={debugId}
              stream={transcriptStream}
              inferenceOffline={inferenceOffline}
              apiAvailable={transcriptionApiAvailable}
              setup={setup}
              pending={capturePending}
            />
          )}
          {setup && advanced && audioEnabled && (
            <label className="advanced-final">
              {t("Final transcription")}
              <ValueSelect
                label={t("Final transcription")}
                value={transcriptionProvider}
                disabled={capturePending}
                items={[
                  { value: "local", label: t("Self-hosted"), disabled: inferenceOffline },
                  { value: "device", label: t("On device") },
                  { value: "openai", label: "OpenAI", disabled: !transcriptionApiAvailable },
                ]}
                onChange={(value) => {
                  if (value === "local" || value === "device" || value === "openai")
                    setTranscriptionProvider(value)
                }}
              />
            </label>
          )}
          {setup && (
            <Button
              type="button"
              disabled={capturePending || needsScreenAudio || duplicateInput}
              aria-busy={pendingAction === "record"}
              className="start-recording"
              onClick={() => void startCapture()}
            >
              {pendingAction !== "record" && <Circle size={14} fill="currentColor" />}{" "}
              {pendingAction === "record" ? t("Connecting…") : t("Start recording")}
            </Button>
          )}
          {filePreviewUrl &&
            file &&
            (file.type.startsWith("audio/") ? (
              <audio
                className="recording-preview"
                controls
                src={filePreviewUrl}
              />
            ) : file.type.startsWith("video/") ? (
              <video
                className="recording-preview"
                controls
                src={filePreviewUrl}
              />
            ) : null)}
          {captureMessage && (
            <p className="capture-message" role="status">
              {captureMessage}
            </p>
          )}
          {captureHasAudio === false && file && (
            <p className="capture-message" role="status">
              {t("This video has no audio track. It will be saved without a transcript.")}
            </p>
          )}
          {captureError && (
            <p role="alert" className="form-error">
              {t.label(captureError)}
            </p>
          )}
          {file && (
            <>
              <label htmlFor="recording-title">{t("Recording title")}</label>
              <Input
                id="recording-title"
                placeholder={t("Give this conversation a name")}
                required
                maxLength={150}
                value={title}
                disabled={mutation.isPending || uploadDraftActive}
                onChange={(e) => setTitle(e.target.value)}
              />
              {workerOffline && (
                <p className="capture-message" role="status">
                  {t("No processor is online. You can save now, but server preparation will wait for a connection.")}
                  {transcriptionProvider === "openai" && captureHasAudio !== false &&
                    " " + t("OpenAI can only start after preparation.")}
                </p>
              )}
              {compactReview && (
                <div className="review-options">
                  <Button type="button" variant="outline" aria-expanded={reviewOptions}
                    onClick={() => setReviewOptions(!reviewOptions)}>
                    {captureHasAudio === false ? t("More options")
                      : t("Transcription · {method}", { method: finalLabel })}
                    <ChevronDown size={15} />
                  </Button>
                  {!reviewOptions && captureHasAudio !== false && transcriptionProvider === "openai" && (
                    <p>{t("OpenAI processes the recording and bills this workspace.")}</p>
                  )}
                  {!reviewOptions && captureHasAudio !== false && transcriptionProvider === "device" && (
                    <p>{t("Saving uploads the recording and transcript to your project.")}</p>
                  )}
                </div>
              )}
              {showOptions && captureHasAudio !== false && (
                <fieldset
                  className="caption-options final-engine"
                  disabled={mutation.isPending || uploadDraftActive}
                >
                  <legend>{t("Final transcription")}</legend>
                  <div>
                    {([
                      ["device", source === "live" ? t("On device") : t("Local")],
                      ["local", t("Self-hosted")],
                      ...(transcriptionApiAvailable
                        ? [["openai", "OpenAI"] as const]
                        : []),
                    ] as const).map(([value, label]) => (
                      <label key={value}>
                        <input
                          type="radio"
                          name="final-engine"
                          value={value}
                          disabled={value === "local" && inferenceOffline}
                          checked={!blocked && transcriptionProvider === value}
                          onChange={() => {
                            queue.onChange(false)
                            setTranscriptionProvider(value)
                            if (
                              value === "device" ||
                              (value === "local" && !diarizationAvailable)
                            )
                              setDiarize(false)
                          }}
                        />
                        {label}
                      </label>
                    ))}
                  </div>
                  <p>
                    {unavailableApi ? t("OpenAI is unavailable. Choose another transcription method.") : blocked ? t("Choose an available method or queue this recording.") : transcriptionProvider === "device"
                      ? t("Cohere Nano Q4 runs here (~300 MB on first use). Saving uploads the recording and transcript to this project. No speaker detection.")
                      : transcriptionProvider === "openai"
                        ? t("OpenAI processes the recording and bills this workspace.")
                        : t("Whisper Turbo processes the recording on your server.")}
                  </p>
                </fieldset>
              )}
              {showOptions && inferenceOffline && captureHasAudio !== false && (
                <OfflineQueue
                  checked={queue.checked}
                  disabled={mutation.isPending || (uploadDraftActive && transcriptionProvider !== "local")}
                  onChange={(checked) => {
                    queue.onChange(checked)
                    if (checked) {
                      setTranscriptionProvider("local")
                      setDiarize(false)
                    }
                  }}
                />
              )}
              {showOptions && captureHasAudio !== false && !blocked &&
                transcriptionProvider !== "device" && (
                  <label className="priority-option">
                    <input
                      type="checkbox"
                      checked={diarize}
                      disabled={
                        mutation.isPending ||
                        uploadDraftActive ||
                        (transcriptionProvider === "local" &&
                          !diarizationAvailable)
                      }
                      onChange={(event) => setDiarize(event.target.checked)}
                    />
                    <span>
                      {t("Identify speakers")}
                      <small>
                        {transcriptionProvider === "local" &&
                        !diarizationAvailable
                          ? t("Waiting for a diarization worker.")
                          : t("Separate the transcript by speaker.")}
                      </small>
                    </span>
                  </label>
                )}
              {showOptions && (
                <ExtraOptions live={source === "live"}>
                  <div className="upload-options">
                    <label>
                      {t("Spoken language")}
                      <ValueSelect
                        label={t("Spoken language")}
                        value={language}
                        disabled={mutation.isPending || uploadDraftActive}
                        onChange={setLanguage}
                        className="w-full"
                        items={[
                          { value: "auto", label: t("Detect automatically") },
                          { value: "es", label: t("Spanish") },
                          { value: "en", label: t("English") },
                        ]}
                      />
                    </label>
                    <label className="priority-option">
                      <input
                        type="checkbox"
                        checked={urgent}
                        disabled={mutation.isPending || uploadDraftActive}
                        onChange={(e) => setUrgent(e.target.checked)}
                      />
                      <span>
                        {t("Prioritize this recording")}
                        <small>{t("Moves ahead of recent normal jobs.")}</small>
                      </span>
                    </label>
                  </div>
                </ExtraOptions>
              )}
              {mutation.isPending && (
                <div className="upload-progress">
                  <progress
                    max={100}
                    value={deviceStatus ? undefined : percent}
                  />
                  <span>
                    {deviceStatus ||
                      (percent < 100
                        ? t("Uploading {percent}%", { percent })
                        : t("Finishing upload…"))}
                  </span>
                </div>
              )}
              {mutation.error && (
                <p role="alert" className="form-error">
                  {mutation.error.message}
                </p>
              )}
              {mutation.error && uploadDraftActive && (
                <p className="capture-message">
                  {t("Retrying keeps these settings. Choose a new source to change them.")}
                </p>
              )}
              <div className="upload-dialog-footer">
                {source === "live" && !mutation.isPending && (
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => {
                      if (
                        window.confirm(t("Discard this take and return to setup?"))
                      )
                        chooseSource(captureMode)
                    }}
                  >
                    {t("Record again")}
                  </Button>
                )}
                {mutation.isPending ? (
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => abort.current?.abort()}
                  >
                    {deviceStatus ? t("Cancel transcription") : t("Cancel upload")}
                  </Button>
                ) : (
                  <Button
                    type="submit"
                    disabled={
                      !file || !title.trim() || !maxUploadBytes || preview || blocked
                    }
                  >
                    {captureHasAudio === false || source === "live"
                      ? t("Save recording")
                      : t("Upload recording")}{" "}
                    <ArrowRight size={14} />
                  </Button>
                )}
              </div>
            </>
          )}
        </>
      )}
    </form>
  )

  if (source === "live") {
    if (!open) return null
    return (
      <CapturePage
        project={project.name}
        mode={captureMode}
        recording={recording}
        review={!!file}
        pending={capturePending}
        onLeave={requestLeave}
        onChoose={chooseSource}
      >
        {formContent}
      </CapturePage>
    )
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(value) => {
        if (!mutation.isPending) {
          if (!value) {
            captureRequestToken.current++
            setShareAudio(true)
          }
          if (!value && recording) stopCapture()
          onOpenChange(value)
        }
      }}
    >
      <DialogContent
        aria-describedby={undefined}
        className="upload-setup"
      >
        <DialogHeader>
          <DialogTitle>
            {file ? t("Review and upload") : t("Upload a recording")}
          </DialogTitle>
          <p>{t("Save to {project}", { project: project.name })}</p>
        </DialogHeader>
        {formContent}
      </DialogContent>
    </Dialog>
  )
}
