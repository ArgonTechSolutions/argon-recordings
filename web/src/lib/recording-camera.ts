// MediaRecorder requires a fixed set of tracks for the entire take. Keep the
// encoder attached to one canvas while the phone releases and reopens lenses.
export function createRecordingCamera(
  preview: HTMLVideoElement,
  source: MediaStreamTrack
) {
  const canvas = document.createElement("canvas")
  if (typeof canvas.captureStream !== "function") return null
  const settings = source.getSettings()
  const width = preview.videoWidth || settings.width
  const height = preview.videoHeight || settings.height
  if (!width || !height) return null
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext("2d", { alpha: false })
  if (!context) return null

  const paint = (video: HTMLVideoElement) => {
    if (
      video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA ||
      !video.videoWidth ||
      !video.videoHeight
    )
      return
    // A different lens or orientation may deliver a different aspect ratio.
    const scale = Math.min(
      canvas.width / video.videoWidth,
      canvas.height / video.videoHeight
    )
    const w = video.videoWidth * scale
    const h = video.videoHeight * scale
    if (w < canvas.width || h < canvas.height)
      context.fillRect(0, 0, canvas.width, canvas.height)
    context.drawImage(
      video,
      (canvas.width - w) / 2,
      (canvas.height - h) / 2,
      w,
      h
    )
  }

  let track: MediaStreamTrack
  try {
    track = canvas.captureStream(30).getVideoTracks()[0]
  } catch {
    return null
  }
  if (track?.readyState !== "live") return null
  paint(preview)

  const follow = (video: HTMLVideoElement, input?: MediaStreamTrack) => {
    if (!input) {
      // Keep the last picture and the timeline advancing, even without audio.
      const timer = window.setInterval(
        () => context.drawImage(canvas, 0, 0),
        250
      )
      return () => window.clearInterval(timer)
    }
    const frames = typeof video.requestVideoFrameCallback === "function"
    let handle: number
    const next = () => {
      if (track.readyState !== "live" || input.readyState !== "live") return
      paint(video)
      handle = frames
        ? video.requestVideoFrameCallback(next)
        : requestAnimationFrame(next)
    }
    next()
    return () => {
      if (frames) video.cancelVideoFrameCallback(handle)
      else cancelAnimationFrame(handle)
    }
  }

  return { track, follow, aspectRatio: width / height }
}
