import { OfflineQueue, useOfflineQueue } from "@/components/offline-queue"
import { translate, useTranslation } from "@/lib/i18n"
import { useAccountSession } from "@/components/accounts"
import { transcribeOnDevice } from "@/lib/device-transcript"
import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import {
  Check,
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
import { RecordingPresets } from "@/components/recording-presets"
import { finalProvider, type FinalProvider, type LiveProvider } from "@/lib/recording-preset"
import { CaptureInputs, CapturePage } from "@/components/capture-page"
import { LiveTranscript } from "@/components/live-transcript"
import "@/components/live-capture.css"
import { createRecordingCamera } from "@/lib/recording-camera"
import { useAudioLevel, useCaptureInput } from "@/lib/capture-input"
import {
  preview,
  request,
  uploadSource,
  type Project,
  type Recording,
} from "@/lib/api"

type CameraFacing = "user" | "environment"

const size = (bytes: number) =>
  bytes < 1024 ** 2
    ? `${Math.round(bytes / 1024)} KB`
    : `${(bytes / 1024 ** 2).toFixed(1)} MB`

const signalMessage = (
  source: "microphone" | "shared",
  signal: ReturnType<typeof useAudioLevel>["signal"]
) => {
  if (signal === "signal") return translate("Sound detected")
  if (signal === "listening") return translate("Waiting for sound…")
  if (signal === "unavailable") return translate("Audio meter unavailable")
  if (signal === "muted" && source === "microphone") return translate("Microphone muted")
  if (signal === "silent" || signal === "muted")
    return source === "shared"
      ? translate("No shared sound for 5s. Play audio and check your selected source.")
      : translate("No mic signal. Check the selected input or speak closer.")
  return ""
}

function InputLevel({
  source, meter, fill, signal,
}: {
  source: "microphone" | "shared"
} & ReturnType<typeof useAudioLevel>) {
  const t = useTranslation()
  const message = signalMessage(source, signal)
  return (
    <>
      <span ref={fill} aria-hidden="true" className="level-fill" />
      <meter
        className="sr-only"
        ref={meter}
        min={0}
        max={1}
        value={0}
        aria-label={source === "microphone" ? t("Microphone level") : t("Shared audio level")}
        aria-valuetext={message}
      />
      <small className={signal === "muted" || signal === "unavailable" ? "level-warning" : "sr-only"}>
        {message}
      </small>
    </>
  )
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
  onChooseProject,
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
  onChooseProject?: () => void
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
  const [videoSource, setVideoSource] = useState<"camera" | "screen" | null>(null)
  const [cameraCount, setCameraCount] = useState(0)
  const [cameraFacing, setCameraFacing] = useState<CameraFacing>()
  const [recordingCamera, setRecordingCamera] = useState<ReturnType<typeof createRecordingCamera>>(null)
  const [switchFailed, setSwitchFailed] = useState(false)
  const [addMicrophone, setAddMicrophone] = useState(true)
  const captureMode = source === "file" ? "file" : videoSource ?? "microphone"
  const [deviceStatus, setDeviceStatus] = useState("")
  const initialProvider = finalProvider(
    source === "live" ? user?.recording_preset : "auto", transcriptionApiAvailable
  )
  const [transcriptionProvider, setTranscriptionProvider] = useState<FinalProvider>(initialProvider)
  const [liveEnabled, setLiveEnabled] = useState(false)
  const [liveProvider, setLiveProvider] = useState<LiveProvider>(
    initialProvider === "local" ? "server" : initialProvider
  )
  const [advanced, setAdvanced] = useState(false)
  const [reviewOptions, setReviewOptions] = useState(false)
  const [diarize, setDiarize] = useState(false)
  const [shareAudio, setShareAudio] = useState(true)
  const [computerInput, setComputerInput] = useState("")
  const [recording, setRecording] = useState(false)
  const [captureHasAudio, setCaptureHasAudio] = useState<boolean | null>(null)
  const queue = useOfflineQueue(inferenceOffline && captureHasAudio !== false ? file : null)
  const [uploadDraftActive, setUploadDraftActive] = useState(false)
  const unavailableApi = transcriptionProvider === "openai" && !transcriptionApiAvailable && !uploadDraftActive
  const blocked = captureHasAudio !== false &&
    (unavailableApi || (inferenceOffline && transcriptionProvider === "local" && !queue.checked))
  const [pendingAction, setPendingAction] = useState<"inputs" | "record" | null>(null)
  const capturePending = pendingAction !== null
  const [audioInputs, setAudioInputs] = useState<MediaDeviceInfo[]>([])
  const [audioDeviceId, setAudioDeviceId] = useState("__default__")
  const [microphoneMuted, setMicrophoneMuted] = useState(false)
  const setup = source === "live" && !file && !recording
  const {
    track: mic,
    prepare: prepareMic,
    release: releaseMic,
    error: micError,
    setEnabled: enableMic,
  } = useCaptureInput()
  const video = useCaptureInput()
  const loopback = useCaptureInput()
  const { release: releaseVideo } = video
  const { release: releaseLoopback } = loopback
  const shared = videoSource === "screen" && shareAudio
    ? computerInput ? loopback.track : video.audio
    : undefined
  const { meter: microphoneLevel, fill: microphoneFill, signal: microphoneSignal } = useAudioLevel(mic)
  const { meter: sharedLevel, fill: sharedFill, signal: sharedSignal } = useAudioLevel(shared)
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
  const recordingStream = useRef<MediaStream | null>(null)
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

  const refreshInputs = useCallback(async () => {
    if (!navigator.mediaDevices?.enumerateDevices) return
    try {
      const devices = await navigator.mediaDevices.enumerateDevices()
      setCameraCount(devices.filter((device) => device.kind === "videoinput").length)
      setAudioInputs(
        devices.filter(
          (device) => device.kind === "audioinput" && device.deviceId
        )
      )
    } catch {
      setCameraCount(0)
      setAudioInputs([])
    }
  }, [])

  const requestMicrophone = useCallback(() => {
    void prepareMic(
      "audio",
      () => navigator.mediaDevices.getUserMedia({
        audio: audioDeviceId === "__default__" ? true : { deviceId: { exact: audioDeviceId } },
      }),
      "Allow microphone access in your browser and try again.",
      "Microphone disconnected. Check your device before recording again."
    )
  }, [audioDeviceId, prepareMic])

  useEffect(() => {
    if (!open || !setup || !addMicrophone) return
    // Defer until mount is confirmed, including React's Strict Mode remount.
    const timer = window.setTimeout(requestMicrophone, 0)
    return () => window.clearTimeout(timer)
  }, [open, setup, addMicrophone, requestMicrophone])

  const revealMicrophones = async () => {
    if (capturePending) return
    const token = ++captureRequestToken.current
    setPendingAction("inputs")
    setCaptureError(null)
    try {
      const input = await navigator.mediaDevices.getUserMedia({audio:true})
      input.getTracks().forEach(track => track.stop())
      if (token === captureRequestToken.current && open) await refreshInputs()
    } catch {
      setCaptureError(t("Allow microphone access to list your devices."))
    } finally {
      setPendingAction(null)
    }
  }

  const releaseCapture = useCallback(() => {
    recordingStream.current?.getTracks().forEach(track => track.stop())
    releaseMic()
    releaseVideo()
    releaseLoopback()
    window.clearInterval(recordingTimer.current)
    if (captureAudioContext.current) void captureAudioContext.current.close()
    recordingStream.current = null
    setRecordingCamera(null)
    captureAudioContext.current = null
    recordingStartedAt.current = null
    setTranscriptStream(null)
    setMicrophoneMuted(false)
    if (capturePreview.current) capturePreview.current.srcObject = null
    setRecording(false)
  }, [releaseMic, releaseVideo, releaseLoopback])

  const stopCapture = () => {
    if (mediaRecorder.current?.state === "recording") {
      mediaRecorder.current.stop()
    } else {
      releaseCapture()
    }
  }

  useEffect(() => {
    const preview = capturePreview.current
    if (!preview) return
    if (video.track) {
      preview.srcObject = new MediaStream([video.track])
      void preview.play().catch(() => undefined)
    }
    return recordingCamera?.follow(preview, video.track)
  }, [recording, recordingCamera, video.track])

  useEffect(() => {
    if (source !== "live" || !open || !navigator.mediaDevices?.enumerateDevices)
      return
    const refresh = () => void refreshInputs()
    refresh()
    navigator.mediaDevices.addEventListener?.("devicechange", refresh)
    return () =>
      navigator.mediaDevices.removeEventListener?.("devicechange", refresh)
  }, [source, open, mic, video.track, refreshInputs])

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
      setVideoSource(null)
      setAddMicrophone(true)
      setLiveEnabled(false)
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
    if (mic?.readyState !== "live") return
    enableMic(microphoneMuted)
    setMicrophoneMuted(!microphoneMuted)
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

  const onProjectChanged = useEffectEvent(() => {
    // Before recording, only the destination changes. Keep the live previews.
    if (setup && !capturePending) return
    captureRequestToken.current++
    abort.current?.abort()
    clearUploadDraft()
    setSelectedFile(null)
    setTitle("")
    setVideoSource(null)
    setAddMicrophone(true)
    setLiveEnabled(false)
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
  })
  useEffect(() => {
    if (projectIdRef.current === project.id) return
    projectIdRef.current = project.id
    onProjectChanged()
  }, [project.id])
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

  const requestCamera = async (target?: CameraFacing) => {
    const previousId = videoSource === "camera" ? video.track?.getSettings().deviceId : undefined
    const openCamera = (constraints: MediaTrackConstraints) =>
      navigator.mediaDevices.getUserMedia({ video: constraints, audio: false })
    setSwitchFailed(false)
    let restored = false
    // prepare releases just the previous video track first. Some phones cannot
    // open both cameras at once. The microphone stays live across the switch.
    const track = await video.prepare("video", async (isCurrent) => {
      const preferred = { facingMode: { ideal: cameraFacing ?? "user" } }
      if (!target) return openCamera(preferred)
      try {
        return await openCamera({ facingMode: { exact: target } })
      } catch (error) {
        if (!isCurrent() || !(error instanceof DOMException) ||
          !["OverconstrainedError", "NotFoundError", "NotReadableError", "AbortError"].includes(error.name))
          throw error
        restored = true
        return openCamera(previousId ? { deviceId: { exact: previousId } } : preferred)
      }
    }, "Camera unavailable. Check your permissions and try again.")
    if (!track) return
    const actual = track.getSettings().facingMode
    const facing = actual === "user" || actual === "environment"
      ? actual : restored ? cameraFacing : target
    setCameraFacing(facing)
    setSwitchFailed(restored || (!!target && facing !== target))
  }

  const canSwitchCamera = videoSource === "camera" && cameraCount !== 1 &&
    (!!cameraFacing || (cameraCount > 1 && navigator.maxTouchPoints > 0 &&
      navigator.mediaDevices?.getSupportedConstraints?.().facingMode))
  const switchingCamera = (canSwitchCamera || !!recordingCamera) && video.pending

  const requestVideo = (value: "camera" | "screen", includeAudio: boolean) => {
    if (value === "camera") {
      void requestCamera()
      return
    }
    // The browser picker needs the user gesture that selected Screen.
    const options = {
      video: includeAudio ? { displaySurface: "browser" } : true,
      audio: includeAudio,
      systemAudio: includeAudio ? "include" : "exclude",
      windowAudio: includeAudio ? "window" : "exclude",
      selfBrowserSurface: "exclude",
    }
    void video.prepare(
      "video",
      () => navigator.mediaDevices.getDisplayMedia(options),
      typeof navigator.mediaDevices?.getDisplayMedia === "function"
        ? "Screen sharing cancelled."
        : "Screen capture is not supported in this browser.",
      "Screen sharing ended. Choose the screen again."
    )
  }

  const { prepare: prepareLoopback } = loopback
  const requestLoopback = useCallback(() => {
    void prepareLoopback("audio", () => navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: { exact: computerInput },
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
    }), "Computer audio input unavailable. Select another input.")
  }, [computerInput, prepareLoopback])

  useEffect(() => {
    if (!video.track || videoSource !== "screen" || !shareAudio || !computerInput) return
    const timer = window.setTimeout(requestLoopback, 0)
    return () => {
      window.clearTimeout(timer)
      releaseLoopback()
    }
  }, [video.track, videoSource, shareAudio, computerInput, requestLoopback, releaseLoopback])

  const inputsReady =
    (!addMicrophone || mic?.readyState === "live") &&
    (!videoSource || video.track?.readyState === "live") &&
    (videoSource !== "screen" || !shareAudio || shared?.readyState === "live")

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
    if (captureStartPending.current || !inputsReady || duplicateInput) return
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
    let camera: ReturnType<typeof createRecordingCamera> = null
    try {
      // Keep direct capture for single cameras and browsers without canvas capture.
      if (canSwitchCamera && video.track && capturePreview.current)
        camera = createRecordingCamera(capturePreview.current, video.track)
      const tracks = video.track ? [camera?.track ?? video.track] : []
      if (captureMode === "screen" && !shareAudio) {
        setCaptureMessage(addMicrophone
          ? t("Only your microphone will be recorded.")
          : t("Screen only. This recording will have no sound."))
      }
      if (shared && mic) {
        const context = new AudioContext()
        captureAudioContext.current = context
        await context.resume()
        if (!requestIsCurrent()) return
        if (shared.readyState !== "live" || context.state !== "running")
          throw new Error(t("Shared audio is unavailable. Please share the meeting tab again."))
        const mix = context.createMediaStreamDestination()
        for (const track of [shared, mic])
          context.createMediaStreamSource(new MediaStream([track])).connect(mix)
        tracks.push(...mix.stream.getAudioTracks())
      } else if (shared) tracks.push(shared)
      else if (mic) tracks.push(mic)
      if (mic?.readyState === "ended" || video.track?.readyState === "ended")
        throw new Error(t("Could not start recording. Check your browser permissions and try again."))
      const recorderStream = new MediaStream(tracks)
      mic?.addEventListener("ended", () => {
        if (requestIsCurrent())
          setCaptureError(t("Microphone disconnected. Check your device before recording again."))
      }, { once: true })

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
      setRecordingCamera(camera)
      setRecording(true)
      setTranscriptStream(
        liveEnabled && hasAudio ? recorderStream : null
      )
      void refreshInputs()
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
      recorderStream.getVideoTracks().forEach((track) => {
        track.addEventListener(
          "ended",
          () => {
            if (recorder.state === "recording") recorder.stop()
          },
          { once: true }
        )
      })
      if (shared) {
        shared.addEventListener(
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
      camera?.track.stop()
      if (requestIsCurrent()) {
        setRecordingCamera(null)
        void captureAudioContext.current?.close()
        captureAudioContext.current = null
        recordingStream.current = null
        mediaRecorder.current = null
        setRecording(false)
        setTranscriptStream(null)
        setCaptureError(
          error instanceof DOMException && error.name === "NotAllowedError"
            ? t("Permission was denied. Allow access to the selected device and try again.")
            : error instanceof Error
              ? error.message
              : t("Could not start recording. Check your browser permissions and try again.")
        )
      }
    } finally {
      captureStartPending.current = false
      setPendingAction(null)
    }
  }
  const audioEnabled = addMicrophone || (videoSource === "screen" && shareAudio)
  // Never change providers mid-stream or silently enable a paid fallback.
  if (setup && !capturePending) {
    if (liveEnabled && (!audioEnabled || (liveProvider === "server" && inferenceOffline) ||
        (liveProvider === "openai" && !transcriptionApiAvailable))) setLiveEnabled(false)
    if (liveProvider === "openai" && !transcriptionApiAvailable)
      setLiveProvider("server")
    if (transcriptionProvider === "openai" && !transcriptionApiAvailable)
      setTranscriptionProvider("local")
  }
  const choosePreset = (value: FinalProvider) => {
    setTranscriptionProvider(value)
    // A final-transcript selection cannot authorize a new live stream.
    setLiveEnabled(false)
    setLiveProvider(value === "local" ? "server" : value)
    setDiarize(false)
  }
  const needsScreenAudio = Boolean(
    videoSource === "screen" && video.track && shareAudio && !computerInput && !shared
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
    (computerInput === audioDeviceId || mic?.getSettings().deviceId === computerInput)
  const compactReview = source === "live" && !blocked && !queue.checked
  const showOptions = !compactReview || reviewOptions
  const finalLabel = transcriptionProvider === "openai" ? "OpenAI"
    : transcriptionProvider === "device" ? t("On device") : t("Self-hosted")
  const changeVideo = (value: "camera" | "screen" | null) => {
    releaseLoopback()
    if (value) requestVideo(value, true)
    else releaseVideo()
    setShareAudio(true)
    setComputerInput("")
    if (!value) setAddMicrophone(true)
    setVideoSource(value)
    setCaptureError(null)
  }
  const retake = () => {
    setLiveEnabled(false)
    setAdvanced(false)
    setDiarize(false)
    setElapsedSeconds(0)
    if (videoSource) requestVideo(videoSource, shareAudio && !computerInput)
    selectFile(null)
  }
  const cameraSelector = (
    <>
      <div className="camera-facing" role="group" aria-busy={switchingCamera} aria-label={t("Switch camera")}>
        {(["user", "environment"] as const).map((facing) => (
          <button key={facing} type="button"
            disabled={capturePending || switchingCamera}
            aria-pressed={!video.error && cameraFacing === facing}
            onClick={() => {
              if (video.error || cameraFacing !== facing) void requestCamera(facing)
            }}>
            {!video.error && cameraFacing === facing && <Check size={16} aria-hidden="true" />}
            {facing === "user" ? t("Front") : t("Rear")}
          </button>
        ))}
      </div>
      {video.error && <small role="alert">{t("Video frozen. Select a camera to resume.")}</small>}
      {switchFailed && <small role="status">{t("Could not switch cameras.")}</small>}
    </>
  )
  const formContent = (
    <form
      className={source === "live" ? "live-capture-form" : "dialog-form"}
      onSubmit={(e) => {
        e.preventDefault()
        if (file && !blocked && !mutation.isPending)
          mutation.mutate()
      }}
    >
      {setup && (
        <CaptureInputs
          video={videoSource}
          microphone={addMicrophone}
          microphonePreview={addMicrophone && (
            mic ? (
              <InputLevel source="microphone" meter={microphoneLevel} fill={microphoneFill} signal={microphoneSignal} />
            ) : micError ? (
              <div className="input-retry">
                <p role="alert">{t(micError)}</p>
                <Button type="button" variant="outline" size="sm" onClick={requestMicrophone}>
                  {t("Retry microphone")}
                </Button>
              </div>
            ) : <small role="status">{t("Waiting for microphone access…")}</small>
          )}
          pending={capturePending}
          onVideo={changeVideo}
          onMicrophone={(enabled) => {
            if (!enabled) releaseMic()
            setAddMicrophone(enabled)
            setCaptureError(null)
          }}
        />
      )}
      {setup && videoSource && (
        <section className="screen-selection" aria-busy={switchingCamera}>
          {(video.track || switchingCamera) && (
            <>
              <video key={videoSource} ref={capturePreview} className="capture-preview" autoPlay muted playsInline
                aria-label={videoSource === "camera" ? t("Camera preview") : t("Screen preview")} />
              {canSwitchCamera ? cameraSelector : (
                <div className="preview-caption">
                  <small role="status">{t("Preview")}</small>
                  {videoSource === "screen" && (
                    <Button type="button" size="sm" variant="ghost" disabled={capturePending}
                      onClick={() => changeVideo(null)}>
                      {t("Stop sharing")}
                    </Button>
                  )}
                </div>
              )}
            </>
          )}
          {((video.pending && !switchingCamera) || loopback.pending) && <p role="status">{t("Waiting for device permission…")}</p>}
          {video.error && (
            <div className="input-retry">
              <p role="alert">{t(video.error)}</p>
              <Button type="button" size="sm" onClick={() => requestVideo(videoSource, shareAudio && !computerInput)}>
                {t("Retry")}
              </Button>
            </div>
          )}
          {videoSource === "screen" && video.track && (
            <div className="screen-sound">
              <label>
                {t("Include shared audio")}
                <input
                  type="checkbox"
                  checked={shareAudio}
                  disabled={capturePending}
                  onChange={(event) => {
                    if (!event.target.checked) {
                      video.removeAudio()
                      releaseLoopback()
                    }
                    setShareAudio(event.target.checked)
                    setComputerInput("")
                    setCaptureError(null)
                  }}
                />
              </label>
              {shared && <InputLevel source="shared" meter={sharedLevel} fill={sharedFill} signal={sharedSignal} />}
              {computerInput && <small>{t("Records all sound routed to the selected input.")}</small>}
            </div>
          )}
          {loopback.error && (
            <div className="input-retry">
              <p role="alert">{t(loopback.error)}</p>
              <Button type="button" size="sm" onClick={requestLoopback}>
                {t("Retry")}
              </Button>
            </div>
          )}
          {needsScreenAudio && (
            <div className="input-retry missing-sound">
              <p role="alert">{t("No shared audio.")}</p>
              <Button type="button" size="sm" variant="link" disabled={capturePending}
                aria-label={t("Choose a tab with audio")}
                onClick={() => requestVideo("screen", true)}>
                {t("Change tab")}
              </Button>
            </div>
          )}
        </section>
      )}
      {captureMode === "screen" && setup && video.track && shareAudio && (advanced || needsScreenAudio || computerInput) && (
        <details
          className="computer-audio-input"
          open={!!computerInput}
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
                const next = value === "__browser__" ? "" : value
                if (next === computerInput) return
                video.removeAudio()
                releaseLoopback()
                setComputerInput(next)
                setCaptureError(null)
              }}
            />
          ) : (
            <Button
              type="button"
              variant="outline"
              disabled={capturePending || (addMicrophone && !micError)}
              aria-busy={pendingAction === "inputs"}
              onClick={addMicrophone ? requestMicrophone : () => void revealMicrophones()}
            >
              {t("Show audio inputs")}
            </Button>
          )}
        </details>
      )}
      {setup && audioEnabled && (
        <>
          <RecordingPresets
            live={liveProvider}
            enabled={liveEnabled}
            onToggle={setLiveEnabled}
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
              setAdvanced(!advanced)
            }}
          >
            {t("Advanced options")} <ChevronDown size={15} />
          </Button>
        </>
      )}
      {setup && advanced && addMicrophone && (
          <div className="upload-input-mode">
            <label>{t("Microphone")}</label>
            {audioInputs.length > 0 ? (
              <>
                <ValueSelect
                  label={t("Microphone input")}
                  value={audioDeviceId}
                  disabled={recording || capturePending || mutation.isPending}
                  onChange={(value) => {
                    if (value !== audioDeviceId) releaseMic()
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
                disabled={capturePending || !micError}
                onClick={requestMicrophone}
              >
                <Mic size={15} /> {t("Enable microphone selection")}
              </Button>
            )}
          </div>
        )}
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
                <div className="recording-video" aria-busy={switchingCamera}>
                  <video
                    ref={capturePreview}
                    className="capture-preview"
                    style={recordingCamera ? { aspectRatio: recordingCamera.aspectRatio } : undefined}
                    aria-label={captureMode === "camera" ? t("Camera preview") : t("Screen preview")}
                    autoPlay
                    muted
                    playsInline
                  />
                  {recordingCamera && cameraSelector}
                </div>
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
              {recording && mic && (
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
            <label className="advanced-live">
              {t("Live transcription provider")}
              <ValueSelect
                label={t("Live transcription provider")}
                value={liveProvider}
                disabled={capturePending}
                items={[
                  { value: "server", label: t("Self-hosted"), disabled: inferenceOffline },
                  { value: "device", label: t("On device") },
                  { value: "openai", label: "OpenAI Realtime", disabled: !transcriptionApiAvailable },
                ]}
                onChange={(value) => {
                  if (value === "server" || value === "device" || value === "openai") {
                    setLiveProvider(value)
                    setLiveEnabled(false)
                  }
                }}
              />
            </label>
          )}
          {source === "live" && audioEnabled && liveEnabled && (
            <LiveTranscript
              mode={liveProvider}
              key={project.id}
              projectId={project.id}
              debugId={debugId}
              stream={transcriptStream}
              setup={setup}
              pending={capturePending}
            />
          )}
          {setup && (
            <Button
              type="button"
              disabled={capturePending || !inputsReady || duplicateInput}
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
              {captureHasAudio !== false && (
                <label className="spoken-language">
                  {t("Spoken language")}
                  <ValueSelect
                    label={t("Spoken language")}
                    value={language}
                    disabled={mutation.isPending || uploadDraftActive}
                    onChange={setLanguage}
                    className="min-w-0"
                    items={[
                      { value: "auto", label: t("Automatic") },
                      { value: "es", label: t("Spanish") },
                      { value: "en", label: t("English") },
                    ]}
                  />
                </label>
              )}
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
                        retake()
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
    </form>
  )

  if (source === "live") {
    if (!open) return null
    return (
      <CapturePage
        project={project.name}
        onChooseProject={setup && !capturePending ? onChooseProject : undefined}
        recording={recording}
        review={!!file}
        onLeave={requestLeave}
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
