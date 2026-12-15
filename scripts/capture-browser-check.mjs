import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { spawn, execFileSync } from "node:child_process"
const { chromium } = await import(
  process.env.PLAYWRIGHT_MODULE ?? "/opt/browser/node_modules/playwright-core/index.mjs"
)

const evidence = process.env.EVIDENCE_DIR ?? "/evidence"
fs.mkdirSync(evidence, { recursive: true })
const data = fs.mkdtempSync(path.join(evidence, "capture-data-"))
const env = {
  ...process.env,
  PYTHONPATH: "/workspace/backend:/workspace/backend/tests",
  RECORDINGS_DATA: data,
  RECORDINGS_STATIC: "/workspace/web/dist",
  RECORDINGS_WORKER_TOKEN: "synthetic-capture-test",
  RECORDINGS_MAX_UPLOAD_MB: "2",
}
execFileSync("python", ["scripts/seed_browser.py", data], { env, stdio: "inherit" })
const server = spawn(
  "python",
  [
    "-m",
    "uvicorn",
    "meeting_fixture:browser_app",
    "--factory",
    "--host",
    "127.0.0.1",
    "--port",
    process.env.PORT ?? "8765",
    "--timeout-graceful-shutdown",
    "3",
  ],
  { env, stdio: ["ignore", "pipe", "pipe"] }
)
const base = `http://localhost:${process.env.PORT ?? "8765"}`
const serverLog = fs.createWriteStream(path.join(evidence, "capture-server.log"))
server.stdout.pipe(serverLog)
server.stderr.pipe(serverLog)
let browser
try {
  for (let attempt = 0; ; attempt++) {
    try {
      if ((await fetch(base + "/api/health")).ok) break
    } catch {}
    if (attempt > 80) throw new Error("Synthetic app server did not start")
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  const secondProjectResponse = await fetch(base + "/api/projects", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Capture destination" }),
  })
  assert.equal(secondProjectResponse.status, 201)
  const secondProject = await secondProjectResponse.json()
  browser = await chromium.launch({
    executablePath: "/usr/bin/chromium",
    headless: true,
    args: ["--no-sandbox", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"],
  })
  const context = await browser.newContext({
    permissions: ["camera", "microphone"],
    viewport: { width: 1280, height: 900 },
  })
  const page = await context.newPage()
  const errors = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.addInitScript(() => {
    const getUserMedia = navigator.mediaDevices.getUserMedia.bind(
      navigator.mediaDevices
    )
    window.realGetUserMedia = async (...constraints) => {
      const stream = await getUserMedia(...constraints)
      window.lastCaptureStream = stream
      return stream
    }
    navigator.mediaDevices.getUserMedia = window.realGetUserMedia
    const createAudioSource = AudioContext.prototype.createMediaStreamSource
    AudioContext.prototype.createMediaStreamSource = function (stream) {
      if (window.testMixedInputs) {
        window.testMixedInputs.push(stream === window.testDisplayStream ? "screen" : "microphone")
      }
      return createAudioSource.call(this, stream)
    }
    const startRecording = MediaRecorder.prototype.start
    MediaRecorder.prototype.start = function (...args) {
      startRecording.apply(this, args)
      if (window.forceMediaLimitEvent) {
        window.forceMediaLimitEvent = false
        window.setTimeout(() => {
          const bytes = new Uint8Array(2 * 1024 * 1024 + 1)
          this.dispatchEvent(
            new BlobEvent("dataavailable", {
              data: new Blob([bytes], { type: this.mimeType }),
            })
          )
        }, 1000)
      }
    }
    navigator.mediaDevices.getDisplayMedia = async () => {
      const canvas = document.createElement("canvas")
      canvas.width = 320
      canvas.height = 180
      const context = canvas.getContext("2d")
      let frame = 0
      const draw = () => {
        if (!context) return
        context.fillStyle = frame++ % 2 ? "#214e46" : "#354c73"
        context.fillRect(0, 0, canvas.width, canvas.height)
      }
      draw()
      const timer = window.setInterval(draw, 200)
      const stream = canvas.captureStream(10)
      if (window.testMixedInputs) {
        const audio = new AudioContext()
        const tone = audio.createOscillator()
        const output = audio.createMediaStreamDestination()
        tone.connect(output)
        tone.start()
        await audio.resume()
        stream.addTrack(output.stream.getAudioTracks()[0])
        window.testDisplayStream = stream
        window.stopTestSystemAudio = () => {
          tone.stop()
          return audio.close()
        }
      }
      stream.getVideoTracks()[0]?.addEventListener(
        "ended",
        () => window.clearInterval(timer),
        { once: true }
      )
      return stream
    }
  })
  await page.goto(`${base}/?project=${secondProject.id}`)
  await page.getByRole("button", { name: "Upload file", exact: true }).waitFor()
  await page.getByRole("button", { name: "Record live", exact: true }).waitFor()
  await page.getByRole("button", { name: "Upload file", exact: true }).click()
  const dialog = page.getByRole("dialog")
  assert.equal(await page.getByRole("dialog").count(), 1)
  assert.equal(await dialog.getByRole("combobox", { name: "Recording source" }).count(), 0)
  const checkDialogFit = async (width) => {
    await page.setViewportSize({ width, height: 820 })
    const layout = await dialog.evaluate((element) => {
      const rect = element.getBoundingClientRect()
      return {
        left: rect.left,
        right: rect.right,
        viewport: window.innerWidth,
        document: document.documentElement.scrollWidth,
      }
    })
    assert.ok(
      layout.left >= 0 &&
        layout.right <= layout.viewport &&
        layout.document <= layout.viewport,
      JSON.stringify(layout)
    )
  }
  await page.screenshot({
    path: path.join(evidence, "capture-dialog-desktop.png"),
    fullPage: true,
  })
  for (const width of [390, 320]) {
    await checkDialogFit(width)
    await page.screenshot({
      path: path.join(evidence, "capture-dialog-" + width + ".png"),
      fullPage: true,
    })
  }
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.keyboard.press("Escape")
  await page.getByRole("dialog").waitFor({ state: "hidden" })
  await page.getByRole("button", { name: "Record live", exact: true }).click()
  assert.equal(await page.getByRole("dialog").count(), 1)
  assert.equal(await dialog.getByRole("button", { name: "Start recording" }).count(), 1)
  assert.equal(await dialog.locator('input[type="file"]').count(), 0)
  assert.equal(await dialog.getByRole("button", {name:"Save recording"}).count(), 0)
  await checkDialogFit(320)
  await page.screenshot({path:path.join(evidence,"microphone-320.png")})
  await page.setViewportSize({width:1280,height:900})
  assert.equal(await dialog.getByRole("combobox", { name: "Live recording type" }).count(), 1)
  await dialog.getByRole("combobox", { name: "Live recording type" }).click()
  await page.getByRole("option", { name: "Invite to Google Meet" }).click()
  await page.getByLabel("Google Meet link").fill("https://meet.google.com/abc-defg-hij")
  await page.getByLabel("Recording title").fill("Meet pilot browser check")
  await page.getByRole("button", {name: "Invite participant",exact:true}).click()
  await page.getByText("Audio imported", {exact:true}).waitFor()
  const imported=(await (await fetch(base+"/api/projects/"+secondProject.id+"/recordings")).json()).find(r=>r.title==="Meet pilot browser check")
  assert.equal(imported.filename,"meeting.mp3")
  const probe=JSON.parse(execFileSync("ffprobe",["-v","error","-show_streams","-of","json",path.join(data,"sources",imported.id)]))
  assert.deepEqual(probe.streams.map(s=>s.codec_name),["mp3"])
  await dialog.getByRole("button", {name: "Open recording"}).click()
  await page.getByRole("heading", {name: "Meet pilot browser check", exact:true}).waitFor()
  await page.getByRole("button", {name: "Record live",exact:true}).click()
  await dialog.getByRole("combobox", {name: "Live recording type"}).click()
  await page.getByRole("option", {name: "Invite to Google Meet"}).click()
  await page.getByRole("button", {name: "Record a Meet tab"}).click()
  assert.equal(await page.getByLabel("Include my microphone").isChecked(),true)
  await checkDialogFit(320)
  await page.screenshot({path: path.join(evidence,"live-capture-dialog-320.png"),fullPage:true})
  await page.setViewportSize({ width: 1280, height: 900 })
  await dialog.getByRole("combobox", {name: "Live recording type"}).click()
  await page.getByRole("option", {name: "Microphone",exact:true}).click()
  await page.evaluate(() => {
    window.capturePermissionRequests = 0
    navigator.mediaDevices.getUserMedia = () =>
      new Promise((resolve) => {
        window.capturePermissionRequests++
        window.resolveCapturePermission = resolve
      })
  })
  await dialog.getByRole("button", { name: "Start recording" }).click()
  await page.waitForFunction(
    () => typeof window.resolveCapturePermission === "function"
  )
  assert.equal(await page.evaluate(() => window.capturePermissionRequests), 1)
  await page.keyboard.press("Escape")
  await page.waitForTimeout(100)
  const latePermission = await page.evaluate(async () => {
    const context = new AudioContext()
    const oscillator = context.createOscillator()
    const destination = context.createMediaStreamDestination()
    oscillator.connect(destination)
    oscillator.start()
    navigator.mediaDevices.getUserMedia = window.realGetUserMedia
    window.resolveCapturePermission(destination.stream)
    await new Promise((resolve) => setTimeout(resolve, 100))
    const states = destination.stream.getTracks().map((track) => track.readyState)
    await oscillator.stop()
    await context.close()
    return states
  })
  assert.ok(latePermission.every((state) => state === "ended"), latePermission.join(","))
  await page.getByRole("button", { name: "Record live", exact: true }).click()
  await dialog.getByRole("button", { name: "Start recording" }).click()
  await page.getByText("Microphone is recording", { exact: true }).waitFor()
  await page.waitForTimeout(1300)
  await dialog.getByRole("button", { name: "Stop recording" }).click()
  await page.getByText("Recording ready to review.", { exact: true }).waitFor()
  const audioPreview = page.locator("audio.recording-preview")
  await audioPreview.waitFor()
  const audio = await audioPreview.evaluate((element) => ({
    ready: element.readyState,
    duration: element.duration,
  }))
  assert.ok(audio.ready >= 1 && audio.duration > 0, JSON.stringify(audio))
  await page.getByLabel("Recording title").fill("Captured microphone test")
  await dialog.getByRole("button", { name: "Save recording" }).click()
  await page.getByRole("heading", { name: "Captured microphone test" }).waitFor()
  const listUrl = base + "/api/projects/" + secondProject.id + "/recordings"
  const recordings = await (await page.request.get(listUrl)).json()
  const capturedAudio = recordings.find((item) => item.title === "Captured microphone test")
  assert.ok(capturedAudio)
  assert.ok(fs.statSync(path.join(data, "sources", capturedAudio.id)).size > 0)

  await page.getByRole("button", { name: "Record live", exact: true }).click()
  await dialog.getByRole("combobox", { name: "Live recording type" }).click()
  await page.getByRole("option", { name: "Camera only" }).click()
  await dialog.getByRole("button", { name: "Start recording" }).click()
  await dialog.getByRole("button", { name: "Stop recording" }).waitFor()
  await page.waitForTimeout(1300)
  await dialog.getByRole("button", { name: "Stop recording" }).click()
  await page.getByText("Recording ready to review.", { exact: true }).waitFor()
  await page.locator("video.recording-preview").waitFor()
  await page.getByText(
    "This video has no audio track. It will be saved without a transcript."
  ).waitFor()
  assert.equal(await page.getByLabel("Transcription engine").count(), 0)
  await page.getByLabel("Recording title").fill("Captured silent video test")
  await dialog.getByRole("button", { name: "Save recording" }).click()
  await page.getByRole("heading", { name: "Captured silent video test" }).waitFor()
  const silentList = await (await page.request.get(listUrl)).json()
  const capturedVideo = silentList.find((item) => item.title === "Captured silent video test")
  assert.ok(capturedVideo)
  assert.ok(fs.statSync(path.join(data, "sources", capturedVideo.id)).size > 0)

  await page.getByRole("button", { name: "Record live", exact: true }).click()
  await dialog.getByRole("combobox", { name: "Live recording type" }).click()
  await page.getByRole("option", { name: "Screen" }).click()
  await page.getByLabel("Include my microphone").uncheck()
  await dialog.getByRole("button", { name: "Start recording" }).click()
  await page.getByRole("button", { name: "Stop recording" }).waitFor()
  await page.waitForTimeout(1300)
  await dialog.getByRole("button", { name: "Stop recording" }).click()
  await page.getByText("Recording ready to review.", { exact: true }).waitFor()
  await page.locator("video.recording-preview").waitFor()
  await page.getByLabel("Recording title").fill("Captured silent screen test")
  await dialog.getByRole("button", { name: "Save recording" }).click()
  await page.getByRole("heading", { name: "Captured silent screen test" }).waitFor()
  const screenList = await (await page.request.get(listUrl)).json()
  const capturedScreen = screenList.find((item) => item.title === "Captured silent screen test")
  assert.ok(capturedScreen)
  assert.ok(fs.statSync(path.join(data, "sources", capturedScreen.id)).size > 0)
  await page.getByRole("button", { name: "Record live", exact: true }).click()
  await dialog.getByRole("combobox", { name: "Live recording type" }).click()
  await page.getByRole("option", { name: "Screen" }).click()
  await page.getByLabel("Include my microphone").uncheck()
  await page.evaluate(() => {
    window.forceMediaLimitEvent = true
  })
  await dialog.getByRole("button", { name: "Start recording" }).click()
  await page.getByText(/Recording stopped at the 2.0 MB upload limit/).waitFor()
  await page.getByText(/partial take is ready to review and upload/).waitFor()
  const partialVideo = page.locator("video.recording-preview")
  await partialVideo.waitFor()
  await page.waitForFunction(() => document.querySelector("video.recording-preview")?.readyState >= 1)
  const partialDuration = await partialVideo.evaluate((video) => video.duration)
  assert.ok(partialDuration > 0)
  await page.getByLabel("Recording title").fill("Capture limit partial take")
  await dialog.getByRole("button", { name: "Save recording" }).click()
  await page.getByRole("heading", { name: "Capture limit partial take" }).waitFor()
  const afterLimit = await (await page.request.get(listUrl)).json()
  const partialRecording = afterLimit.find((item) => item.title === "Capture limit partial take")
  assert.ok(partialRecording)
  assert.ok(fs.statSync(path.join(data, "sources", partialRecording.id)).size <= 2 * 1024 * 1024)
  for (const mode of ["Camera and microphone", "Screen"]) {
    const title = mode + " with audio"
    await page.getByRole("button", { name: "Record live", exact: true }).click()
    await dialog.getByRole("combobox", { name: "Live recording type" }).click()
    await page.getByRole("option", {
      name: mode,
      exact: true,
    }).click()
    if (mode === "Screen") {
      await page.getByLabel("Include my microphone").check()
      await page.evaluate(() => { window.testMixedInputs = [] })
    }
    await dialog.getByRole("button", { name: "Start recording" }).click()
    await dialog.getByRole("button", { name: "Stop recording" }).waitFor()
    await page.waitForTimeout(1300)
    await dialog.getByRole("button", { name: "Stop recording" }).click()
    await page.locator("video.recording-preview").waitFor()
    await page.getByLabel("Recording title").fill(title)
    await dialog.getByRole("button", { name: "Save recording" }).click()
    await page.getByRole("heading", { name: title, exact: true }).waitFor()
    const recordings = await (await page.request.get(listUrl)).json()
    const source = path.join(data, "sources", recordings.find((r) => r.title === title).id)
    const streams = JSON.parse(execFileSync("ffprobe", [
      "-v", "error", "-show_entries", "stream=codec_type", "-of", "json", source,
    ], { encoding: "utf8", timeout: 15000 })).streams
    assert.deepEqual(streams.map((s) => s.codec_type).sort(), ["audio", "video"])
    if (mode === "Screen") {
      assert.deepEqual(await page.evaluate(() => window.testMixedInputs), ["screen", "microphone"])
      await page.evaluate(() => window.stopTestSystemAudio())
    }
  }
  const emptyProjectPage = await context.newPage()
  await emptyProjectPage.route("**/api/projects", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: "[]" })
  )
  await emptyProjectPage.goto(base)
  await emptyProjectPage.getByRole("button", { name: "Upload file", exact: true }).waitFor()
  assert.equal(await emptyProjectPage.getByRole("button", { name: "Upload file", exact: true }).isDisabled(), true)
  assert.equal(await emptyProjectPage.getByRole("button", { name: "Record live", exact: true }).isDisabled(), true)
  assert.equal(await emptyProjectPage.getByRole("dialog").count(), 0)
  await emptyProjectPage.close()
  assert.deepEqual(errors, [])
  console.log("Passed separate upload and live-capture dialogs, Meet participant and tab-capture entry, microphone, camera, screen, late-permission cleanup, empty-project state and responsive dialog checks.")
} finally {
  if (browser) await browser.close()
  if (server.exitCode === null) {
    server.kill("SIGTERM")
    await new Promise((resolve) => {
      if (server.exitCode !== null) resolve()
      else server.once("exit", resolve)
    })
  }
  serverLog.end()
}
