import { useCallback, useEffect, useRef, useState } from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import {
  ArrowRight,
  AudioLines,
  FileVideo,
  Mic,
  Pause,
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

export function UploadDialog({
  open,
  onOpenChange,
  source,
  project,
  maxUploadBytes,
  transcriptionApiAvailable,
  diarizationAvailable,
  onComplete,
}: {
  open: boolean
  onOpenChange: (value: boolean) => void
  source: "file" | "live"
  project: Project
  maxUploadBytes?: number
  transcriptionApiAvailable?: boolean
  diarizationAvailable?: boolean
  onComplete: (recording: Recording) => void
}) {
  const cache = useQueryClient()
  const [file, setFile] = useState<File | null>(null)
  const [title, setTitle] = useState("")
  const [language, setLanguage] = useState("auto")
  const [urgent, setUrgent] = useState(false)
  const [captureMode, setCaptureMode] = useState(source === "file" ? "file" : "microphone")
  const [transcriptionProvider, setTranscriptionProvider] = useState("local")
  const [diarize, setDiarize] = useState(false)
  const [addMicrophone, setAddMicrophone] = useState(true)
  const [recording, setRecording] = useState(false)
  const [captureHasAudio, setCaptureHasAudio] = useState<boolean | null>(null)
  const [capturePending, setCapturePending] = useState(false)
  const [captureError, setCaptureError] = useState<string | null>(null)
  const [captureMessage, setCaptureMessage] = useState<string | null>(null)
  const [uploadDraftActive, setUploadDraftActive] = useState(false)
  const [percent, setPercent] = useState(0)
  const abort = useRef<AbortController | null>(null)
  const draft = useRef<{ id: string; projectId: string } | null>(null)
  const projectIdRef = useRef(project.id)
  const mediaStream = useRef<MediaStream | null>(null)
  const microphoneStream = useRef<MediaStream | null>(null)
  const recordingStream = useRef<MediaStream | null>(null)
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

  const releaseCapture = () => {
    recordingStream.current
      ?.getTracks()
      .filter((track) => !mediaStream.current?.getTracks().includes(track))
      .forEach((track) => track.stop())
    mediaStream.current?.getTracks().forEach((track) => track.stop())
    microphoneStream.current?.getTracks().forEach((track) => track.stop())
    if (captureAudioContext.current) void captureAudioContext.current.close()
    mediaStream.current = null
    microphoneStream.current = null
    recordingStream.current = null
    captureAudioContext.current = null
    if (capturePreview.current) capturePreview.current.srcObject = null
    setRecording(false)
  }

  const stopCapture = () => {
    if (mediaRecorder.current?.state === "recording") {
      mediaRecorder.current.stop()
    } else {
      releaseCapture()
    }
  }

  useEffect(() => {
    if (recording && capturePreview.current && mediaStream.current) {
      capturePreview.current.srcObject = mediaStream.current
      void capturePreview.current.play().catch(() => undefined)
    }
  }, [recording, captureMode])

  useEffect(
    () => () => {
      if (mediaRecorder.current?.state === "recording")
        mediaRecorder.current.stop()
      releaseCapture()
      if (previewUrl.current) URL.revokeObjectURL(previewUrl.current)
    },
    []
  )
  const mutation = useMutation({
    mutationFn: async () => {
      if (!file) throw new Error("Choose a file first")
      if (!maxUploadBytes)
        throw new Error("Upload settings unavailable. Try again.")
      if (file.size > maxUploadBytes)
        throw new Error(`Choose a file up to ${size(maxUploadBytes)}`)
      abort.current = new AbortController()
      setPercent(0)
      if (!draft.current || draft.current.projectId !== project.id) {
        const uploadProjectId = project.id
        const r = await request<Recording>(
          `/api/projects/${uploadProjectId}/recordings`,
          {
            method: "POST",
            signal: abort.current.signal,
            body: JSON.stringify({
              title,
              filename: file.name,
              language,
              priority: urgent ? "urgent" : "normal",
              transcription_provider: transcriptionProvider,
              diarize,
            }),
          }
        )
        if (projectIdRef.current !== uploadProjectId)
          throw new Error(
            "The project changed before this recording could upload."
          )
        draft.current = { id: r.id, projectId: project.id }
        setUploadDraftActive(true)
      }
      if (draft.current.projectId !== projectIdRef.current)
        throw new Error(
          "The project changed before this recording could upload."
        )
      return uploadSource(
        draft.current.id,
        file,
        setPercent,
        abort.current.signal
      )
    },
    onSuccess: async (r) => {
      await Promise.all([
        cache.invalidateQueries({ queryKey: ["recordings"] }),
        cache.invalidateQueries({ queryKey: ["projects"] }),
      ])
      clearUploadDraft()
      setSelectedFile(null)
      setTitle("")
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
      "The project changed. Start a new recording in the selected project."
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
  }, [project.id, source, resetMutation, clearUploadDraft, setSelectedFile])
  const selectFile = (chosen: File | null) => {
    captureRequestToken.current++
    if (recording) stopCapture()
    setSelectedFile(chosen)
    setCaptureHasAudio(null)
    setTitle(chosen?.name.replace(/\.[^.]+$/, "") ?? "")
    setCaptureError(null)
    setCaptureMessage(null)
    clearUploadDraft()
    mutation.reset()
  }

  const startCapture = async () => {
    setCaptureError(null)
    setCaptureMessage(null)
    if (!window.isSecureContext) {
      setCaptureError(
        "Camera, microphone, and screen capture require HTTPS or localhost. Open this app securely and try again."
      )
      return
    }
    if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
      setCaptureError(
        "Audio and video recording are not supported in this browser."
      )
      return
    }
    if (captureStartPending.current) return
    if (!maxUploadBytes) {
      setCaptureError(
        "Upload settings are unavailable. Wait for them to load before recording."
      )
      return
    }
    captureStartPending.current = true
    discardCapture.current = false
    setCapturePending(true)
    const requestToken = ++captureRequestToken.current
    const requestIsCurrent = () =>
      requestToken === captureRequestToken.current && open

    try {
      let stream: MediaStream
      if (captureMode === "screen") {
        if (!navigator.mediaDevices.getDisplayMedia) {
          setCaptureError("Screen capture is not supported in this browser.")
          return
        }
        stream = await navigator.mediaDevices.getDisplayMedia({
          video: true,
          audio: true,
        })
        mediaStream.current = stream
        if (!requestIsCurrent()) {
          releaseCapture()
          return
        }
        if (stream.getAudioTracks().length === 0) {
          setCaptureMessage(
            addMicrophone
              ? "This browser or shared screen did not provide system audio. Microphone audio will be recorded instead."
              : "No audio will be recorded. This video can be saved, but it will not produce a transcript."
          )
        }
      } else if (captureMode === "camera") {
        stream = await navigator.mediaDevices.getUserMedia({
          video: true,
          audio: true,
        })
        mediaStream.current = stream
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
        stream = await navigator.mediaDevices.getUserMedia({ audio: true })
        mediaStream.current = stream
        if (!requestIsCurrent()) {
          releaseCapture()
          return
        }
      }

      if (captureMode === "screen" && addMicrophone) {
        const microphone = await navigator.mediaDevices.getUserMedia({
          audio: true,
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
        stream.getAudioTracks().length === 0
      ) {
        stream.getTracks().forEach((track) => track.stop())
        setCaptureError(
          "No microphone audio track is available. Check the browser permission and try again."
        )
        return
      }

      let recorderStream = stream
      if (captureMode === "screen" && microphoneStream.current) {
        const screenAudioTracks = stream.getAudioTracks()
        const microphoneAudioTracks = microphoneStream.current.getAudioTracks()
        if (screenAudioTracks.length > 0 && microphoneAudioTracks.length > 0) {
          const context = new AudioContext()
          captureAudioContext.current = context
          await context.resume()
          if (!requestIsCurrent()) {
            releaseCapture()
            return
          }
          const mixedAudio = context.createMediaStreamDestination()
          context.createMediaStreamSource(stream).connect(mixedAudio)
          context
            .createMediaStreamSource(microphoneStream.current)
            .connect(mixedAudio)
          recorderStream = new MediaStream([
            ...stream.getVideoTracks(),
            ...mixedAudio.stream.getAudioTracks(),
          ])
        } else {
          recorderStream = new MediaStream([
            ...stream.getVideoTracks(),
            ...(screenAudioTracks.length > 0
              ? screenAudioTracks
              : microphoneAudioTracks),
          ])
        }
      }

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
      setCaptureHasAudio(hasAudio)
      if (!hasAudio) {
        setTranscriptionProvider("local")
        setDiarize(false)
      }
      setSelectedFile(null)
      setTitle("")
      setRecording(true)
      recorder.ondataavailable = (event) => {
        if (event.data.size === 0) return
        const nextBytes = captureBytes.current + event.data.size
        if (nextBytes > maxUploadBytes) {
          captureOverflowed.current = true
          setCaptureError(
            `Recording stopped at the ${size(maxUploadBytes)} upload limit. Start a shorter recording.`
          )
          if (recorder.state === "recording") recorder.stop()
          return
        }
        captureBytes.current = nextBytes
        captureParts.current.push(event.data)
      }
      recorder.onerror = () => {
        setCaptureError(
          "The browser could not record this session. Please try again."
        )
        releaseCapture()
      }
      recorder.onstop = () => {
        const mimeType = recorder.mimeType || "audio/webm"
        const extension = mimeType.includes("mp4") ? "mp4" : "webm"
        const blob = new Blob(captureParts.current, { type: mimeType })
        captureParts.current = []
        captureBytes.current = 0
        releaseCapture()
        if (discardCapture.current) {
          discardCapture.current = false
          captureParts.current = []
          captureBytes.current = 0
          setCaptureError(
            "The project changed during recording. Start a new capture in the selected project."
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
            setTitle(capturedFile.name.replace(/\.[^.]+$/, ""))
            setCaptureMessage(
              `The partial take is ready to review and upload (${size(blob.size)}).`
            )
            clearUploadDraft()
            mutation.reset()
          } else {
            setCaptureError(
              `Recording reached the ${size(maxUploadBytes)} upload limit before a playable chunk was captured.`
            )
          }
          return
        }
        if (blob.size === 0) {
          setCaptureError(
            "No recording data was captured. Check the selected devices and try again."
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
        setTitle(capturedFile.name.replace(/\.[^.]+$/, ""))
        setCaptureMessage("Recording ready to review.")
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
      recorder.start(250)
    } catch (error) {
      releaseCapture()
      if (requestIsCurrent())
        setCaptureError(
          error instanceof DOMException && error.name === "NotAllowedError"
            ? "Permission was denied. Allow access to the selected device and try again."
            : error instanceof Error
              ? error.message
              : "Could not start recording. Check your browser permissions and try again."
        )
    } finally {
      captureStartPending.current = false
      setCapturePending(false)
    }
  }
  return (
    <Dialog
      open={open}
      onOpenChange={(value) => {
        if (!mutation.isPending) {
          if (!value) captureRequestToken.current++
          if (!value && recording) stopCapture()
          onOpenChange(value)
        }
      }}
    >
      <DialogContent aria-describedby={undefined} className="max-h-[calc(100dvh-2rem)] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{source === "file" ? "Upload a recording" : "Record live"}</DialogTitle>
        </DialogHeader>
        <form
          className="dialog-form"
          onSubmit={(e) => {
            e.preventDefault()
            if (captureMode !== "meet") mutation.mutate()
          }}
        >
          {source === "live" && (
            <label className="upload-input-mode">
              Live recording
              <ValueSelect
                label="Live recording type"
                value={captureMode}
                disabled={mutation.isPending || recording}
                onChange={(value) => {
                  captureRequestToken.current++
                  setCaptureMode(value)
                  setCaptureError(null)
                  setCaptureMessage(null)
                  setSelectedFile(null)
                  setCaptureHasAudio(null)
                  setTitle("")
                  clearUploadDraft()
                }}
                className="w-full"
                items={[
                  { value: "microphone", label: "Microphone" },
                  { value: "camera", label: "Camera and microphone" },
                  { value: "camera-only", label: "Camera only" },
                  { value: "screen", label: "Screen" },
                  { value: "meet", label: "Invite to Google Meet" },
                ]}
              />
            </label>
          )}
          {captureMode === "meet" ? (
            <MeetingCapture key={project.id} project={project} apiAvailable={transcriptionApiAvailable}
              diarizationAvailable={diarizationAvailable} openRecording={onComplete}
              recordTab={() => {setCaptureMode("screen"); setAddMicrophone(true)}} />
          ) : (<>
          {captureMode === "file" ? (
            <label
              className={`file-drop ${file ? "has-file" : ""}`}
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault()
                if (!mutation.isPending)
                  selectFile(e.dataTransfer.files[0] ?? null)
              }}
            >
              <input
                type="file"
                accept="audio/*,video/*"
                disabled={mutation.isPending}
                onChange={(e) => selectFile(e.target.files?.[0] ?? null)}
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
              <strong>{file?.name ?? "Choose a file or drop it here"}</strong>
              <span>
                {file
                  ? size(file.size)
                  : maxUploadBytes
                    ? `Audio or video · up to ${size(maxUploadBytes)}`
                    : "Loading upload limit…"}
              </span>
            </label>
          ) : (
            <div className="capture-panel">
              {recording && captureMode !== "microphone" && (
                <video
                  ref={capturePreview}
                  className="capture-preview"
                  autoPlay
                  muted
                  playsInline
                />
              )}
              {recording && captureMode === "microphone" && (
                <div className="capture-audio-status">
                  <Mic size={17} /> Microphone is recording
                </div>
              )}
              {captureMode === "screen" && !recording && (
                <label className="priority-option capture-microphone-option">
                  <input
                    type="checkbox"
                    checked={addMicrophone}
                    onChange={(event) => setAddMicrophone(event.target.checked)}
                  />
                  <span>
                    Include my microphone
                    <small>
                      System audio depends on the browser and screen you share.
                    </small>
                  </span>
                </label>
              )}
              {!recording && !file && (
                <span>
                  {captureMode === "camera-only"
                    ? "The camera will record without audio."
                    : capturePending
                      ? "Waiting for device permission…"
                      : "Choose your device when prompted by the browser."}
                </span>
              )}
              {file && (
                <>
                  <strong>{file.name}</strong>
                  <span>{size(file.size)}</span>
                </>
              )}
              {recording ? (
                <Button type="button" variant="default" onClick={stopCapture}>
                  <Pause size={14} /> Stop recording
                </Button>
              ) : (
                <Button
                  type="button"
                  variant={file ? "outline" : "default"}
                  disabled={mutation.isPending || capturePending}
                  onClick={() => void startCapture()}
                >
                  <Mic size={14} /> {file ? "Record again" : "Start recording"}
                </Button>
              )}
            </div>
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
              This video has no audio track. It will be saved without a
              transcript.
            </p>
          )}
          {captureError && (
            <p role="alert" className="form-error">
              {captureError}
            </p>
          )}
          {(source === "file" || file) && <>
          <label htmlFor="recording-title">Recording title</label>
          <Input
            id="recording-title"
            placeholder="Give this conversation a name"
            required
            maxLength={150}
            value={title}
            disabled={mutation.isPending || uploadDraftActive}
            onChange={(e) => setTitle(e.target.value)}
          />
          <div className="upload-options">
            <label>
              Spoken language
              <ValueSelect
                label="Spoken language"
                value={language}
                disabled={mutation.isPending || uploadDraftActive}
                onChange={setLanguage}
                className="w-full"
                items={[
                  { value: "auto", label: "Detect automatically" },
                  { value: "es", label: "Spanish" },
                  { value: "en", label: "English" },
                ]}
              />
            </label>
            {captureHasAudio !== false && (
              <>
                <label>
                  Transcription engine
                  <ValueSelect
                    label="Transcription engine"
                    value={transcriptionProvider}
                    disabled={mutation.isPending || uploadDraftActive}
                    onChange={(value) => {
                      setTranscriptionProvider(value)
                      if (value === "local" && !diarizationAvailable)
                        setDiarize(false)
                    }}
                    className="w-full"
                    items={[
                      { value: "local", label: "Self-hosted" },
                      ...(transcriptionApiAvailable
                        ? [{ value: "openai", label: "OpenAI API" }]
                        : []),
                    ]}
                  />
                  {transcriptionApiAvailable === false && (
                    <small>An administrator can enable the OpenAI API for this workspace.</small>
                  )}
                  {transcriptionProvider === "openai" && (
                    <small>
                      Audio is sent to OpenAI and billed to this workspace.
                    </small>
                  )}
                </label>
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
                    Identify speakers
                    <small>
                      {transcriptionProvider === "local" &&
                      !diarizationAvailable
                        ? "Waiting for a diarization worker."
                        : "Separate the transcript by speaker."}
                    </small>
                  </span>
                </label>
              </>
            )}
            <label className="priority-option">
              <input
                type="checkbox"
                checked={urgent}
                disabled={mutation.isPending || uploadDraftActive}
                onChange={(e) => setUrgent(e.target.checked)}
              />
              <span>
                Prioritize this recording
                <small>Moves ahead of recent normal jobs.</small>
              </span>
            </label>
          </div>
          {mutation.isPending && (
            <div className="upload-progress">
              <progress max={100} value={percent} />
              <span>
                {percent < 100 ? `Uploading ${percent}%` : "Finishing upload…"}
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
              Retrying keeps these settings. Choose a new source to change them.
            </p>
          )}
          <div className="upload-dialog-footer">
            {mutation.isPending ? (
              <Button
                type="button"
                variant="outline"
                onClick={() => abort.current?.abort()}
              >
                Cancel upload
              </Button>
            ) : (
              <Button
                type="submit"
                disabled={!file || !title.trim() || !maxUploadBytes || preview}
              >
                {captureHasAudio === false || source === "live"
                  ? "Save recording"
                  : "Upload recording"}{" "}
                <ArrowRight size={14} />
              </Button>
            )}
          </div>
          </>}
          </>)}
        </form>
      </DialogContent>
    </Dialog>
  )
}
