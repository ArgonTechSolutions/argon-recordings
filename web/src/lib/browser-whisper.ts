// A dedicated worker keeps model loading and inference off the recorder's UI thread.
// The capture queue issues one inference at a time.
export function browserWhisper(onReady: () => void, onFailure: () => void) {
  const worker = new Worker(
    new URL("./browser-whisper.worker.ts", import.meta.url),
    { type: "module" }
  )
  let current:
    { resolve: (text: string) => void; reject: () => void } | undefined
  let closed = false
  let timer = window.setTimeout(fail, 120000)
  function close() {
    closed = true
    clearTimeout(timer)
    worker.terminate()
    current?.reject()
    current = undefined
  }
  function fail() {
    if (closed) return
    close()
    onFailure()
  }
  worker.onerror = fail
  worker.onmessageerror = fail
  worker.onmessage = ({ data }) => {
    if (closed) return
    clearTimeout(timer)
    if (data.type === "ready") {
      onReady()
      if (current) timer = window.setTimeout(fail, 60000)
    } else if (data.type === "caption") {
      current?.resolve(data.text)
      current = undefined
    } else fail()
  }
  return {
    close,
    transcribe(pcm: ArrayBuffer, language: string) {
      return new Promise<string>((resolve, reject) => {
        if (closed || current) return reject()
        current = { resolve, reject }
        clearTimeout(timer)
        timer = window.setTimeout(fail, 120000)
        worker.postMessage({ pcm, language }, [pcm])
      })
    },
  }
}
