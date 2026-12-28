import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { spawn, execFileSync } from "node:child_process"
const { chromium } = await import(
  process.env.PLAYWRIGHT_MODULE ?? "/opt/browser/node_modules/playwright-core/index.mjs"
)

const deviceCheck = Boolean(process.env.DEVICE_CHECK)
const gpuCheck = process.env.DEVICE_CHECK === "gpu"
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
  OPENAI_API_KEY: "test-only", // Offline fixture, no preparation worker or API requests.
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
    args: [...(deviceCheck ? [...(gpuCheck?["--enable-unsafe-webgpu","--enable-features=Vulkan","--use-angle=swiftshader","--enable-unsafe-swiftshader"]:["--disable-gpu"]), "--use-file-for-fake-audio-capture=/nano/es_419-1664__row_000265.wav"] : []),"--no-sandbox", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"],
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
      if (constraints[0].audio) window.micCalls = (window.micCalls ?? 0) + 1
      if (constraints[0].video) window.cameraCalls = (window.cameraCalls ?? 0) + 1
      window.lastCaptureConstraints = constraints[0]
      const stream = await getUserMedia(...constraints)
      if (constraints[0].audio) window.micTrack = stream.getAudioTracks()[0]
      if (constraints[0].video) window.cameraTrack = stream.getVideoTracks()[0]
      window.lastCaptureStream = stream
      return stream
    }
    const makeTone = async () => {
      const audio = new AudioContext()
      const tone = audio.createOscillator()
      const output = audio.createMediaStreamDestination()
      tone.connect(output)
      tone.start()
      await audio.resume()
      window.stopTestSystemAudio = () => {
        tone.stop()
        return audio.close()
      }
      return output.stream
    }
    const enumerate = navigator.mediaDevices.enumerateDevices.bind(navigator.mediaDevices)
    navigator.mediaDevices.enumerateDevices = async () => [
      ...await enumerate(),
      { kind: "audioinput", deviceId: "loopback", label: "Test Stereo Mix" },
    ]
    navigator.mediaDevices.getUserMedia = async (options) => {
      if (options.audio?.deviceId?.exact !== "loopback") return window.realGetUserMedia(options)
      window.loopbackOptions = options.audio
      window.loopbackStream = await makeTone()
      return window.loopbackStream
    }
    const startRecording = MediaRecorder.prototype.start
    MediaRecorder.prototype.start = function (...args) {
      window.recorderStarts = (window.recorderStarts ?? 0) + 1
      window.recorderTracks = this.stream.getTracks()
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
    navigator.mediaDevices.getDisplayMedia = async (options) => {
      window.displayCalls = (window.displayCalls ?? 0) + 1
      window.displayOptions = options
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
      window.lastDisplayStream = stream
      if (window.testSharedAudio) {
        stream.addTrack((await makeTone()).getAudioTracks()[0])
        window.testDisplayStream = stream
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
  let dialog = page.getByRole("dialog")
  assert.equal(await page.getByRole("dialog").count(), 1)
  assert.equal(await dialog.getByRole("combobox", { name: "Recording source" }).count(), 0)
  assert.equal(await page.evaluate(() => window.micCalls ?? 0), 0)
  const checkDialogFit = async (width) => {
    await page.setViewportSize({ width, height: 820 })
    await page.locator("[data-slot=select-content]:visible").waitFor({state:"hidden"})
    await page.waitForTimeout(200)
    const layout = await dialog.evaluate((element) => {
      const rect = element.getBoundingClientRect()
      return {
        left: rect.left,
        right: rect.right,
        viewport: window.innerWidth,
        document: Math.max(document.documentElement.scrollWidth, element.scrollWidth),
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
  const choose = async name => {
    await dialog.getByRole("button",{name,exact:true}).click()
  }
  const openLive = async () => {
    const library = page.getByRole("button",{name:"Back to library",exact:true})
    if (await library.isVisible()) await library.click()
    await page.getByRole("button", { name: "Record live", exact: true }).click()
    dialog = page.getByTestId("live-capture-page")
    await dialog.waitFor()
    await dialog.getByLabel("Microphone level").waitFor()
    assert.equal(await page.evaluate(() => window.micCalls), 1)
    assert.equal(await page.evaluate(() => window.recorderTracks), undefined)
    assert.equal(await dialog.getByRole("switch", {name:"Live transcription"}).isChecked(), false)
    assert.equal(await dialog.getByLabel("Include my microphone").isChecked(), true)
    assert.equal(await page.getByRole("dialog").count(), 0)
  }
  page.on("dialog", prompt => prompt.accept())
  const onlinePreview = async () => {
    // The preview response below is simulated. Keep media preparation offline.
    await page.route("**/api/health", async route => {
      const response = await route.fetch()
      await route.fulfill({json:{...await response.json(),workers_online:1,preparation_online:false}})
    })
    await page.goto(base+"/?project="+secondProject.id)
  }
  if (deviceCheck) {
    await onlinePreview()
    let admin=0
    await page.route("**/api/auth/session?audience=app",route=>route.fulfill({json:{
      enabled:true,csrf:null,oidc:false,user:{id:"test-user",name:"Test",email:"test@example.invalid",admin,recording_preset:admin?"device":"auto"}
    }}))
    await page.route("**/api/account/usage",route=>route.fulfill({json:{period:"Test",usage_usd:0,cap_usd:null}}))
    const openAccount=async()=>{
      await page.setViewportSize({width:1280,height:900})
      await page.getByRole("button",{name:"Account",exact:true}).click()
      await page.getByRole("dialog",{name:"Account"}).waitFor()
    }
    const debugToggle=page.getByRole("checkbox",{name:"Transcription debug"})
    await page.reload()
    await openAccount()
    assert.equal(await debugToggle.count(),0)
    admin=1
    await page.reload()
    await openAccount()
    assert.equal(await debugToggle.isChecked(),false)
    await debugToggle.check()
    await page.keyboard.press("Escape")
    // Pinned public model fixtures and a Spanish test recording, mounted read-only.
    const requests = []
    page.on("request", req => { if(req.method()==="POST") requests.push(req.url()) })
    page.on("console", msg => { if(msg.type()==="error" || msg.type()==="warning") console.log(msg.text().slice(0,300)) })
    await page.route("https://huggingface.co/**", route=>{
      const url=new URL(route.request().url())
      const root=url.pathname.includes("whisper-tiny")?"/whisper":"/nano"
      const file=path.join(root,url.pathname.split("/").slice(5).join("/"))
      if(!file.startsWith(root+"/") || !fs.existsSync(file)) return route.fulfill({status:404})
      return route.fulfill({path:file,headers:{"Access-Control-Allow-Origin":"*"}})
    })
    // Seed only the model cache. Passing a 238 MB encoder through CDP
    // would require several extra base64 copies inside the test runner.
    await page.evaluate(async ({manifest,gpuCheck})=>{
      const cache=await caches.open("cohere-transcribe-web-v1")
      const adapter=gpuCheck ? await navigator.gpu?.requestAdapter():null
      if(gpuCheck && !adapter) throw Error("No WebGPU adapter")
      const encoder=adapter?.features?.has("shader-f16")?"encoder-fp16.":"encoder."
      for (const [name,meta] of Object.entries(manifest.files)) {
        if(gpuCheck && !(name.startsWith(encoder) || name.startsWith("align.") || ["decoder.json","decoder.bin"].includes(name))) continue
        if (!gpuCheck && !/^(encoder|decoder|align)\.onnx/.test(name)) continue
        const response=await fetch("/test-model/"+name)
        if(!response.ok) throw Error(name)
        await cache.put("https://huggingface.co/rjwittams/cohere-transcribe-2-nano-onnx-q4/resolve/9cc0018099d977756fb517f2f03c118a7661b661/"+name+"?v="+meta.sha256.slice(0,16),response)
      }
    },{manifest:JSON.parse(fs.readFileSync("/nano/manifest.json","utf8")),gpuCheck})
    await openLive()
    assert.ok(await dialog.getByRole("radio",{name:"On device"}).isChecked())
    assert.equal(await dialog.getByLabel("Preview language").count(),0)
    await dialog.getByRole("switch").check()
    await dialog.getByText("Whisper Tiny ready").waitFor({timeout:60000})
    await choose("Start recording")
    await dialog.getByRole("region",{name:"Transcript preview"}).filter({hasText:/[a-z]{3}/i,hasNotText:"Listening"}).waitFor({timeout:45000})
    await dialog.getByText(/Whisper Tiny.*× realtime/).waitFor()
    console.log("Whisper Tiny",await dialog.getByRole("region",{name:"Transcript preview"}).innerText())
    await choose("Stop recording")
    await choose("Transcription · On device")
    const finalEngine = dialog.getByRole("group",{name:"Final transcription"})
    await finalEngine.waitFor()
    assert.ok(await finalEngine.getByRole("radio",{name:"On device"}).isChecked())
    assert.equal(requests.filter(url=>url.includes("live-transcript")||url.includes("realtime/")).length,0)
    await checkDialogFit(320)
    await page.screenshot({path:path.join(evidence,"local-review.png"),fullPage:true})
    await page.getByLabel("Recording title").fill("On-device speech")
    const created=page.waitForResponse(res=>res.request().method()==="POST"&&res.url().endsWith("/recordings"),{timeout:190000})
    created.catch(()=>{})
    await choose("Save recording")
    if(gpuCheck) {
      await Promise.race([
        dialog.getByText(/Transcribing on GPU/).waitFor({timeout:90000}),
        dialog.getByRole("alert").waitFor({timeout:91000}).then(async()=>{throw Error(await dialog.getByRole("alert").innerText())}),
      ])
      console.log("WebGPU inference started")
    }
    const res=await Promise.race([created,dialog.getByRole("alert").waitFor({timeout:191000}).then(async()=>{throw Error(await dialog.getByRole("alert").innerText())})])
    const payload=res.request().postDataJSON()
    console.log(res.status(),JSON.stringify(payload.device_segments).slice(0,380))
    assert.equal(res.status(),201)
    assert.equal(payload.transcription_provider,"device")
    assert.ok(payload.device_segments[0].words.length>1)
    assert.match(payload.device_segments.map(s=>s.text).join(" "),/polvos|manos|secos/i)
    await page.getByRole("heading",{name:"On-device speech",exact:true}).waitFor()
    const record = await res.json()
    // Exercise the ordinary media worker without loading any server ASR model.
    execFileSync("python",["-c",`
import httpx, os, sys
from argon_recordings.worker import run_once
with httpx.Client(base_url=sys.argv[1], headers={"Authorization":"Bearer "+os.environ["RECORDINGS_WORKER_TOKEN"]}, timeout=60) as client:
    assert run_once(client, None)
`,base], {env,stdio:"inherit"})
    const ready=await (await page.request.get(base+"/api/recordings/"+record.id)).json()
    assert.equal(ready.status,"ready")
    assert.equal(ready.transcription_provider,"device")
    const transcript=await (await page.request.get(base+"/api/recordings/"+record.id+"/transcript")).json()
    assert.deepEqual(transcript.segments.map(s=>s.text),payload.device_segments.map(s=>s.text))
    await openAccount()
    const samples=page.getByRole("list",{name:"Transcription samples"})
    await samples.waitFor()
    assert.match(await samples.innerText(),/Whisper Tiny.*× realtime.*Queued/)
    assert.match(await samples.innerText(),/Nano Q4.*× realtime/)
    assert.doesNotMatch(await samples.innerText(),/manos|polvos|speech/i)
    await page.screenshot({path:path.join(evidence,"transcription-debug.png")})
    await debugToggle.uncheck()
    assert.equal(await page.evaluate(()=>sessionStorage.getItem("recordings:transcription-debug:test-user")),null)
    await page.keyboard.press("Escape")
    if(!gpuCheck) {
      admin=0
      await page.goto(base+"/?project="+secondProject.id)
      await openLive()
      await choose("Advanced options")
      await dialog.getByRole("combobox",{name:"Live transcription provider"}).click()
      await page.getByRole("option",{name:"On device"}).click()
      assert.equal(await dialog.getByRole("switch").isChecked(),false)
      await dialog.getByRole("switch").check()
      await dialog.getByText("Whisper Tiny ready").waitFor({timeout:60000})
      await choose("Start recording")
      await dialog.getByRole("region",{name:"Transcript preview"}).filter({hasText:/[a-z]{3}/i,hasNotText:"Listening"}).waitFor({timeout:45000})
      assert.equal(await dialog.getByText(/× realtime/).count(),0)
      await choose("Stop recording")
      await choose("Transcription · Self-hosted")
      await finalEngine.waitFor()
      assert.ok(await finalEngine.getByRole("radio",{name:"Self-hosted"}).isChecked())
      await finalEngine.getByRole("radio",{name:"On device"}).check()
      await choose("Save recording")
      await choose("Cancel transcription")
      await dialog.getByText(/Local transcription canceled/).waitFor()
      assert.equal(requests.filter(url=>url.endsWith("/recordings")).length,1)
      await finalEngine.getByRole("radio",{name:"Self-hosted"}).check()
      await page.getByLabel("Recording title").fill("Local preview with Turbo")
      const mixed=page.waitForResponse(res=>res.request().method()==="POST"&&res.url().endsWith("/recordings"))
      await choose("Save recording")
      const mixedPayload=(await mixed).request().postDataJSON()
      assert.equal(mixedPayload.transcription_provider,"local")
      assert.equal(mixedPayload.device_segments,undefined)
      await page.getByRole("heading",{name:"Local preview with Turbo",exact:true}).waitFor()
      console.log("Passed cancellation and Local preview with Self-hosted final upload.")
    }
    assert.deepEqual(errors,[])
    console.log("Passed local preview, independent review selection and device transcription through final transcript.")
  } else {
  await openLive()
  assert.ok(await dialog.getByRole("button", { name: "Start recording" }).isEnabled())
  assert.equal(await dialog.getByRole("button",{name:"Advanced options"}).getAttribute("aria-expanded"),"false")
  assert.equal(await page.evaluate(()=>window.micCalls),1)
  await page.waitForFunction(() => document.querySelector(".microphone-input meter")?.value > 0)
  await page.waitForFunction(() => {
    const row = document.querySelector(".microphone-input")
    const fill = row.querySelector(".level-fill").getBoundingClientRect()
    return fill.height >= row.clientHeight && fill.width > 10 && row.clientHeight <= 48
  })
  await page.evaluate(() => { window.initialMic = window.micTrack })
  const icons = await page.evaluate(async () => {
    const manifest = await (await fetch(document.querySelector('link[rel=manifest]').href)).json()
    const apple = document.querySelector('link[rel=apple-touch-icon]')
    return Promise.all([...manifest.icons, {src:apple.href, sizes:apple.sizes.value}].map(async icon => {
      const img = new Image()
      img.src = icon.src
      await img.decode()
      return [icon.sizes,img.naturalWidth + 'x' + img.naturalHeight]
    }))
  })
  assert.deepEqual(icons, ["192x192","512x512","512x512","180x180"].map(size=>[size,size]))
  assert.equal(await dialog.locator('input[type="file"]').count(), 0)
  assert.equal(await dialog.getByRole("button", {name:"Save recording"}).count(), 0)
  await checkDialogFit(320)
  await page.screenshot({path:path.join(evidence,"microphone-320.png")})
  await page.setViewportSize({width:1280,height:900})
  assert.equal(await dialog.getByRole("combobox").count(),0)
  assert.equal(await dialog.getByText(/Google Meet|Change source/).count(),0)
  await choose("Camera")
  await page.waitForFunction(() => document.querySelector(".screen-selection video")?.videoWidth > 0)
  assert.equal(await dialog.getByRole("group",{name:"Switch camera"}).count(),0)
  await page.evaluate(() => { window.testSharedAudio = true })
  assert.equal(await dialog.getByRole("button",{name:"Camera"}).getAttribute("aria-pressed"),"true")
  await choose("Screen")
  await dialog.getByLabel("Shared audio level").waitFor()
  assert.equal(await page.evaluate(() => window.cameraTrack.readyState), "ended")
  assert.equal(await dialog.getByText("Computer audio input",{exact:true}).count(),0)
  assert.equal(await dialog.getByRole("button",{name:"Camera"}).getAttribute("aria-pressed"),"false")
  assert.equal(await dialog.getByLabel("Include my microphone").isChecked(),true)
  await checkDialogFit(320)
  await page.screenshot({path: path.join(evidence,"live-capture-dialog-320.png"),fullPage:true})
  await page.setViewportSize({ width: 1280, height: 900 })
  await choose("Screen")
  assert.equal(await dialog.getByLabel("Include shared audio").count(),0)
  assert.equal(await page.evaluate(()=>window.micCalls),1)
  assert.ok(await dialog.getByRole("radio",{name:"Self-hosted"}).isDisabled())
  assert.equal(await dialog.getByRole("checkbox",{name:/Queue for self-hosted/}).count(),0)
  assert.ok(await page.evaluate(() => window.initialMic.readyState === "live" &&
    window.lastDisplayStream.getTracks().every(track => track.readyState === "ended")))
  await page.evaluate(() => window.stopTestSystemAudio())
  await choose("Camera")
  await dialog.getByLabel("Camera preview").waitFor()
  // A late grant after leaving must never keep the input open.
  await page.getByLabel("Include my microphone").uncheck()
  assert.equal(await page.evaluate(() => window.initialMic.readyState), "ended")
  await page.evaluate(() => {
    navigator.mediaDevices.getUserMedia = async () => { throw new DOMException("Denied","NotAllowedError") }
  })
  await page.getByLabel("Include my microphone").check()
  await dialog.getByRole("alert").filter({hasText:"Allow microphone access"}).waitFor()
  assert.ok(await dialog.getByRole("button",{name:"Start recording"}).isDisabled())
  await page.evaluate(() => {
    window.capturePermissionRequests = 0
    navigator.mediaDevices.getUserMedia = () =>
      new Promise((resolve) => {
        window.capturePermissionRequests++
        window.resolveCapturePermission = resolve
      })
  })
  await choose("Retry microphone")
  await page.waitForFunction(
    () => typeof window.resolveCapturePermission === "function"
  )
  assert.equal(await page.evaluate(() => window.capturePermissionRequests), 1)
  await dialog.getByRole("button", {name:"Back to library"}).click()
  await page.waitForTimeout(100)
  assert.equal(await page.evaluate(() => window.cameraTrack.readyState), "ended")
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
  await onlinePreview()
  await page.route("**/live-transcript", route => {
    assert.ok(route.request().postDataBuffer().length <= 192000)
    return route.fulfill({json:{text:"Synthetic self-hosted caption"}})
  })
  await openLive()
  await page.evaluate(() => { window.initialMic = window.micTrack })
  await choose("Advanced options")
  const mic = dialog.getByRole("combobox", {name:"Microphone input"})
  await mic.waitFor()
  await mic.click()
  const device = page.getByRole("option").nth(1)
  await device.click()
  const selectedId = await page.evaluate(async () => (await navigator.mediaDevices.enumerateDevices()).find(d=>d.kind==="audioinput" && d.deviceId).deviceId)
  await dialog.getByRole("combobox",{name:"Live transcription provider"}).filter({hasText:"Self-hosted"}).waitFor()
  await dialog.getByRole("switch").check()
  await page.getByText("Sound detected",{exact:true}).waitFor()
  assert.equal(await page.evaluate(()=>window.micCalls),2)
  assert.equal(await page.evaluate(()=>window.initialMic.readyState),"ended")
  assert.equal(await page.evaluate(()=>window.micTrack.readyState),"live")
  assert.equal(await dialog.getByRole("button",{name:"Stop recording"}).count(),0)
  await checkDialogFit(320)
  assert.ok((await dialog.getByRole("button",{name:"Start recording"}).boundingBox()).height>=60)
  await page.screenshot({path:path.join(evidence,"setup-320.png")})
  await dialog.getByRole("button", { name: "Start recording" }).click()
  await page.getByRole("heading",{name:"Recording in progress"}).waitFor()
  assert.equal(await page.evaluate(()=>window.micCalls),2)
  assert.equal(await page.evaluate(()=>window.lastCaptureConstraints.audio.deviceId.exact),selectedId)
  assert.ok(await page.evaluate(() => window.recorderTracks.includes(window.micTrack)))
  await dialog.getByRole("button", {name:"Mute microphone", exact:true}).click()
  await dialog.getByText("Microphone muted",{exact:true}).waitFor()
  await dialog.getByRole("button", {name:"Unmute microphone"}).click()
  await dialog.getByText("Sound detected",{exact:true}).waitFor()
  await dialog.getByText("Synthetic self-hosted caption").waitFor()
  await checkDialogFit(320)
  await page.screenshot({path:path.join(evidence,"recording-320.png")})
  assert.match(await dialog.getByLabel("Recording duration").innerText(), /00:0[5-9]/)
  await dialog.getByRole("button", { name: "Stop recording" }).click()
  await page.getByRole("heading",{name:"Review your recording"}).waitFor()
  const audioPreview = page.locator("audio.recording-preview")
  await audioPreview.waitFor()
  await checkDialogFit(320)
  await dialog.getByText(/No processor is online/).waitFor()
  await page.screenshot({path:path.join(evidence,"review-compact-320.png")})
  await choose("Transcription · Self-hosted")
  const finalChoices = dialog.getByRole("group",{name:"Final transcription"})
  await finalChoices.getByRole("radio",{name:"On device"}).check()
  assert.ok(await dialog.getByText(/Cohere Nano Q4/).isVisible())
  await finalChoices.getByRole("radio",{name:"Self-hosted"}).check()
  await page.screenshot({path:path.join(evidence,"review-320.png")})
  await page.setViewportSize({width:1280,height:900})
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

  await page.locator(".queue-details").getByText("Self-hosted", {exact:true}).waitFor()
  await page.locator(".queue-status").getByText(/No processor is online/).waitFor()
  assert.equal(await page.locator(".processing-state progress").count(), 0)
  // Use the actual upload, REST and event paths. No worker runs in this fixture.
  const queuePage = await context.newPage()
  await queuePage.setViewportSize({width:320,height:820})
  const library = base + "/?project=" + secondProject.id
  await queuePage.goto(library)
  await queuePage.getByRole("button",{name:"Upload file",exact:true}).click()
  await queuePage.locator("input[type=file]").setInputFiles({
    name:"queued.wav", mimeType:"audio/wav", buffer:Buffer.from("synthetic queue fixture"),
  })
  assert.ok(await queuePage.getByRole("radio",{name:"Self-hosted"}).isDisabled())
  await queuePage.getByRole("checkbox",{name:/Queue for self-hosted/}).check()
  await queuePage.getByRole("radio",{name:"OpenAI",exact:true}).check()
  assert.ok(!await queuePage.getByRole("checkbox",{name:/Queue for self-hosted/}).isChecked())
  await queuePage.getByLabel("Identify speakers").check()
  await queuePage.getByText(/OpenAI can only start after preparation/).waitFor()
  await queuePage.getByRole("button",{name:"Upload recording",exact:true}).click()
  await queuePage.getByRole("heading",{name:"Recording queued"}).waitFor()
  const saved = (await (await queuePage.request.get(listUrl)).json()).find(r=>r.filename==="queued.wav")
  assert.equal(saved.transcription_provider,"openai")
  assert.equal(saved.diarize,true)
  assert.equal(saved.job.state,"queued")
  await queuePage.goto(library)
  const queuedCard = queuePage.locator(".recording-card").filter({hasText:"OpenAI"})
  await queuedCard.waitFor()
  await queuePage.reload()
  await queuedCard.click()
  await queuePage.locator(".queue-details").getByText("OpenAI",{exact:true}).waitFor()
  await queuePage.locator(".queue-details").getByText("Requested",{exact:true}).waitFor()
  await queuePage.getByText(/OpenAI has not received the audio/).waitFor()
  await queuePage.evaluate(() => {
    Object.defineProperty(navigator,"languages",{value:["es-PE"], configurable:true})
    window.dispatchEvent(new Event("languagechange"))
  })
  await queuePage.getByText(/El audio aún no se ha enviado a OpenAI/).waitFor()
  await queuePage.getByText("Solicitada",{exact:true}).waitFor()
  assert.ok(await queuePage.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await queuePage.route("**/api/health", async route => {
    const response = await route.fetch()
    await route.fulfill({json:{...await response.json(),workers_online:0,preparation_online:true}})
  })
  await queuePage.goto(library + "&recording=" + saved.id)
  await queuePage.getByText(/Waiting for a processor to prepare/).waitFor()
  assert.equal(await queuePage.getByText(/No processor is online/).count(),0)
  await queuePage.close()

  await openLive()
  await choose("Camera")
  await page.getByLabel("Include my microphone").uncheck()
  await dialog.getByRole("button", { name: "Start recording" }).click()
  await dialog.getByRole("button", { name: "Stop recording" }).waitFor()
  await page.waitForTimeout(1300)
  await dialog.getByRole("button", { name: "Stop recording" }).click()
  await page.getByRole("heading",{name:"Review your recording"}).waitFor()
  await page.locator("video.recording-preview").waitFor()
  await page.getByText(
    "This video has no audio track. It will be saved without a transcript."
  ).waitFor()
  assert.equal(await page.getByRole("group",{name:"Final transcription"}).count(), 0)
  await page.getByLabel("Recording title").fill("Captured silent video test")
  await dialog.getByRole("button", { name: "Save recording" }).click()
  await page.getByRole("heading", { name: "Captured silent video test" }).waitFor()
  const silentList = await (await page.request.get(listUrl)).json()
  const capturedVideo = silentList.find((item) => item.title === "Captured silent video test")
  assert.ok(capturedVideo)
  assert.ok(fs.statSync(path.join(data, "sources", capturedVideo.id)).size > 0)

  await openLive()
  await choose("Screen")
  await page.getByLabel("Include my microphone").check()
  await dialog.getByRole("alert").filter({hasText:"No shared audio"}).waitFor()
  assert.equal(await page.evaluate(() => window.displayOptions.audio), true)
  await page.waitForFunction(() => document.querySelector(".screen-selection video")?.videoWidth > 0)
  assert.equal(await dialog.getByRole("button", {name:"Start recording"}).isDisabled(), true)
  assert.equal(await dialog.getByRole("button", {name:"Stop recording"}).count(), 0)
  await page.evaluate(() => { window.previousScreen = window.lastDisplayStream })
  await choose("Choose a tab with audio")
  await page.waitForFunction(() => window.displayCalls === 2)
  assert.equal(await page.evaluate(() => window.previousScreen.getVideoTracks()[0].readyState), "ended")
  await choose("Stop sharing")
  await choose("Screen")
  await dialog.getByRole("alert").filter({hasText:"No shared audio"}).waitFor()
  await page.evaluate(() => window.lastDisplayStream.getVideoTracks()[0].dispatchEvent(new Event("ended")))
  await dialog.getByRole("alert").filter({hasText:"Screen sharing ended"}).waitFor()
  assert.equal(await page.evaluate(() => window.lastDisplayStream.getVideoTracks()[0].readyState), "ended")
  assert.equal(await page.evaluate(() => window.micTrack.readyState),"live")
  await choose("Retry")
  await dialog.getByRole("alert").filter({hasText:"No shared audio"}).waitFor()
  await page.getByLabel("Include shared audio").uncheck()
  await page.getByLabel("Include my microphone").uncheck()
  await dialog.getByRole("button", { name: "Start recording" }).click()
  await page.getByRole("button", { name: "Stop recording" }).waitFor()
  await page.waitForTimeout(1300)
  await dialog.getByRole("button", { name: "Stop recording" }).click()
  await page.getByRole("heading",{name:"Review your recording"}).waitFor()
  await page.locator("video.recording-preview").waitFor()
  assert.equal(await page.evaluate(() => window.displayCalls), 4)
  await page.getByLabel("Recording title").fill("Captured silent screen test")
  await dialog.getByRole("button", { name: "Save recording" }).click()
  await page.getByRole("heading", { name: "Captured silent screen test" }).waitFor()
  const screenList = await (await page.request.get(listUrl)).json()
  const capturedScreen = screenList.find((item) => item.title === "Captured silent screen test")
  assert.ok(capturedScreen)
  assert.ok(fs.statSync(path.join(data, "sources", capturedScreen.id)).size > 0)
  await openLive()
  await choose("Screen")
  await page.getByLabel("Include shared audio").uncheck()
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
  for (const mode of ["Camera and microphone", "Screen", "Loopback"]) {
    const title = mode + " with audio"
    await openLive()
    if (mode === "Screen") await page.evaluate(() => { window.testSharedAudio = true })
    await choose(mode !== "Camera and microphone" ? "Screen" : "Camera")
    await page.waitForFunction(() => document.querySelector(".screen-selection video")?.videoWidth > 0)
    if (mode !== "Camera and microphone") {
      await page.getByLabel("Include my microphone").check()
      if (mode === "Loopback") {
        await dialog.getByRole("alert").filter({hasText:"No shared audio"}).waitFor()
        // Keep technical instructions collapsed until requested.
        await page.evaluate(() => {
          Object.defineProperty(navigator, "languages", { value: ["es-PE"], configurable: true })
          window.dispatchEvent(new Event("languagechange"))
        })
        await dialog.getByRole("alert").filter({hasText:"No se comparte audio"}).waitFor()
        const computer = dialog.getByRole("combobox",{name:"Entrada de audio del equipo"})
        assert.equal(await computer.isVisible(), false)
        await checkDialogFit(320)
        await page.waitForFunction(() => document.querySelector(".microphone-input meter")?.value > 0.2)
        await page.screenshot({path:path.join(evidence,"computer-audio-es-320.png"),fullPage:true})
        await dialog.locator(".computer-audio-input summary").click()
        await computer.click()
        await page.getByRole("option",{name:"Test Stereo Mix"}).click()
        await page.evaluate(() => {
          delete navigator.languages
          window.dispatchEvent(new Event("languagechange"))
        })
        await dialog.getByRole("combobox",{name:"Computer audio input"}).getByText("Test Stereo Mix").waitFor()
        await page.setViewportSize({width:1280,height:900})
      }
    }
    await page.getByLabel("Microphone level").waitFor()
    await dialog.getByText("Sound detected",{exact:true}).first().waitFor()
    if (mode !== "Camera and microphone") {
      await page.getByLabel("Shared audio level").waitFor()
      await dialog.getByText("Sound detected",{exact:true}).nth(1).waitFor()
      await checkDialogFit(320)
      await page.screenshot({path:path.join(evidence,"test-screen-320.png")})
      await page.setViewportSize({width:1280,height:900})
    }
    await dialog.getByRole("button", { name: "Start recording" }).click()
    await dialog.getByRole("button", { name: "Stop recording" }).waitFor()
    assert.equal(await page.evaluate(() => window.micCalls), 1)
    assert.ok(await page.evaluate(() => window.micTrack.readyState === "live" &&
      window.recorderTracks.includes(window.cameraTrack ?? window.lastDisplayStream.getVideoTracks()[0])))
    if (mode === "Camera and microphone") {
      assert.equal(await page.evaluate(() => window.cameraCalls),1)
      assert.ok(await page.evaluate(() => window.recorderTracks.includes(window.micTrack)))
    }
    await dialog.getByText("Sound detected",{exact:true}).first().waitFor()
    if (mode !== "Camera and microphone") {
      await dialog.getByText("Sound detected",{exact:true}).nth(1).waitFor()
      await page.waitForFunction(() => document.querySelector(".shared-audio-level meter")?.value > 0.1)
    }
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
    if (mode !== "Camera and microphone") {
      assert.equal(await page.evaluate(() => window.displayCalls),1)
      if (mode === "Loopback") {
        assert.equal(await page.evaluate(() => window.displayOptions.audio),true)
        assert.equal(await page.evaluate(() => window.loopbackOptions.echoCancellation),false)
        assert.equal(await page.evaluate(() => window.loopbackStream.getAudioTracks()[0].readyState),"ended")
      }
      assert.equal(await page.evaluate(() => window.micCalls),1)
      // The shared tab produces a 440 Hz tone. Check the saved mix, not only the track list.
      const pcm = execFileSync("ffmpeg", ["-v","error","-i",source,"-vn","-ar","8000","-ac","1","-f","f32le","pipe:1"])
      const samples = new Float32Array(pcm.buffer, pcm.byteOffset, pcm.length / 4)
      let sin = 0, cos = 0
      samples.forEach((v, i) => {
        sin += v * Math.sin(2 * Math.PI * 440 * i / 8000)
        cos += v * Math.cos(2 * Math.PI * 440 * i / 8000)
      })
      assert.ok(Math.hypot(sin,cos) / samples.length > 0.05, "Saved recording lost the shared tab audio")
      await page.evaluate(() => window.stopTestSystemAudio())
    }
  }
  // Simulate the phone's lens selection while keeping Chromium's real tracks
  // and recorder. Fail if a second camera is opened before releasing the first.
  await openLive()
  await page.evaluate(() => {
    const devices = navigator.mediaDevices
    const list = devices.enumerateDevices.bind(devices)
    const open = devices.getUserMedia.bind(devices)
    window.firstMic = window.micTrack
    devices.enumerateDevices = async () => [
      ...(await list()).filter(d => d.kind !== "videoinput"),
      ...["user","environment"].map(deviceId => ({ kind: "videoinput", deviceId })),
    ]
    devices.getUserMedia = async options => {
      if (!options.video) return open(options)
      if (window.cameraTrack?.readyState === "live" || options.audio !== false)
        throw new Error("Only the camera should reopen")
      const {facingMode, deviceId} = options.video
      if (window.pauseSwitch && facingMode?.exact) {
        window.pauseSwitch = false
        await new Promise(resolve => { window.resumeSwitch = resolve })
      }
      if (window.rejectSwitch && facingMode?.exact) {
        window.rejectSwitch = false
        throw new DOMException("Unavailable", "OverconstrainedError")
      }
      const facing = facingMode?.exact ?? facingMode?.ideal ?? deviceId?.exact
      if (window.denyCamera) throw new DOMException("Denied", "NotAllowedError")
      // Give each lens a distinct colour and aspect ratio so the saved frames,
      // independently of the preview, prove which lens reached the recorder.
      window.cameraCalls = (window.cameraCalls ?? 0) + 1
      const canvas = document.createElement("canvas")
      const front = facing === "user"
      canvas.width = front ? 360 : 480
      canvas.height = 270
      const ctx = canvas.getContext("2d")
      const stream = canvas.captureStream(20)
      const track = window.cameraTrack = stream.getVideoTracks()[0]
      const timer = setInterval(() => {
        if (track.readyState === "ended") return clearInterval(timer)
        ctx.fillStyle = front ? "#a14438" : "#285e97"
        ctx.fillRect(0,0,canvas.width,canvas.height)
        ctx.fillStyle = "white"
        ctx.font = "24px sans-serif"
        ctx.fillText(front ? "Frontal" : "Trasera", 20, 40)
        ctx.fillRect(Math.floor(performance.now()/10) % canvas.width, 244, 16, 6)
      }, 50)
      const settings = track.getSettings()
      track.getSettings = () => ({...settings, deviceId:facing, facingMode:facing})
      return stream
    }
  })
  await choose("Camera")
  const selectedLens = name => dialog.getByRole("button",{name,exact:true,pressed:true}).waitFor()
  await selectedLens("Front")
  await page.waitForFunction(() => document.querySelector(".screen-selection video")?.videoWidth > 0)
  await page.evaluate(() => { window.pauseSwitch = true })
  const rear = dialog.getByRole("button",{name:"Rear",exact:true})
  const beforeSwitch = await rear.boundingBox()
  await choose("Rear")
  await page.waitForFunction(() => !!window.resumeSwitch)
  assert.ok(await rear.isDisabled())
  assert.ok(await dialog.getByRole("button",{name:"Start recording"}).isDisabled())
  assert.equal((await rear.boundingBox()).y, beforeSwitch.y)
  await page.evaluate(() => window.resumeSwitch())
  await selectedLens("Rear")
  await choose("Front")
  await selectedLens("Front")
  await page.evaluate(() => {
    window.rejectSwitch = true
    Object.defineProperty(navigator, "languages", { value: ["es-PE"], configurable: true })
    window.dispatchEvent(new Event("languagechange"))
  })
  await choose("Trasera")
  await dialog.getByText("No se pudo cambiar de cámara.").waitFor()
  await selectedLens("Frontal")
  await choose("Trasera")
  await selectedLens("Trasera")
  await page.waitForFunction(() => document.querySelector(".screen-selection video")?.videoWidth > 0)
  for (const width of [320,390]) {
    await checkDialogFit(width)
    assert.ok(await dialog.getByRole("group",{name:"Cambiar cámara"}).locator("button")
      .evaluateAll(buttons => buttons.length === 2 && buttons.every(b => b.offsetHeight >= 44)))
    await page.screenshot({path:path.join(evidence,"camera-es-"+width+".png")})
  }
  await page.evaluate(() => { window.chosenCamera = window.cameraTrack })
  await choose("Iniciar grabación")
  await dialog.getByRole("button",{name:"Detener grabación"}).waitFor()
  await selectedLens("Trasera")
  assert.ok(await page.evaluate(() => window.micCalls === 1 && window.cameraCalls === 5 &&
    document.querySelector(".recording-video video").srcObject.getVideoTracks()[0] === window.chosenCamera &&
    window.recorderTracks.includes(window.firstMic)))
  await page.waitForTimeout(900)
  const liveSwitch = dialog.getByRole("group",{name:"Cambiar cámara"})
  const firstPosition = await liveSwitch.boundingBox()
  await page.evaluate(() => { window.pauseSwitch = true; delete window.resumeSwitch })
  await choose("Frontal")
  await page.waitForFunction(() => !!window.resumeSwitch)
  assert.ok(await dialog.getByRole("button",{name:"Frontal"}).isDisabled())
  assert.ok(await dialog.getByRole("button",{name:"Detener grabación"}).isEnabled())
  await page.waitForTimeout(500)
  await page.evaluate(() => window.resumeSwitch())
  await selectedLens("Frontal")
  await page.waitForFunction(() => document.querySelector(".recording-video video")?.videoWidth === 360)
  assert.equal((await liveSwitch.boundingBox()).y, firstPosition.y)
  for (const width of [320,390]) {
    await checkDialogFit(width)
    await page.screenshot({path:path.join(evidence,"switch-live-es-"+width+".png")})
  }
  await page.waitForTimeout(600)
  await page.evaluate(() => { window.rejectSwitch = true })
  await choose("Trasera")
  await dialog.getByText("No se pudo cambiar de cámara.").waitFor()
  await selectedLens("Frontal")
  await page.evaluate(() => { window.denyCamera = true })
  await choose("Trasera")
  await dialog.getByText("Imagen en pausa. Elige una cámara para continuar.").waitFor()
  await page.evaluate(() => { window.denyCamera = false })
  await choose("Trasera")
  await selectedLens("Trasera")
  await page.waitForTimeout(950)
  assert.ok(await page.evaluate(() => window.recorderStarts === 1 && window.micCalls === 1 &&
    window.firstMic.readyState === "live" && window.recorderTracks.includes(window.firstMic) &&
    window.chosenCamera.readyState === "ended"))
  await page.evaluate(() => {
    delete navigator.languages
    window.dispatchEvent(new Event("languagechange"))
  })
  await choose("Stop recording")
  const take = page.locator("video.recording-preview")
  await take.waitFor()
  const switched = path.join(evidence, "switched.webm")
  fs.writeFileSync(switched, Buffer.from(await take.evaluate(async v =>
    Array.from(new Uint8Array(await (await fetch(v.src)).arrayBuffer())))))
  const pixels = execFileSync("ffmpeg", ["-v","error","-i",switched,"-an","-vf",
    "fps=5,scale=1:1","-pix_fmt","rgb24","-f","rawvideo","pipe:1"])
  let sequence = ""
  for (let i = 0; i < pixels.length; i += 3) {
    const diff = pixels[i] - pixels[i+2]
    sequence += diff > 30 ? "F" : diff < -30 ? "R" : "?"
  }
  assert.match(sequence,/^R{2,}F{2,}R{2,}$/)
  const lensAudio = JSON.parse(execFileSync("ffprobe", ["-v","error","-select_streams","a",
    "-show_entries","packet=pts_time","-of","json",switched])).packets.map(p => Number(p.pts_time))
  assert.ok(lensAudio.at(-1) > 3 && lensAudio.every((t,i) => !i || (t > lensAudio[i-1] && t - lensAudio[i-1] < 0.2)))
  console.log("Single take, rear/front/rear at 5 fps:", sequence, "continuous audio seconds:", lensAudio.at(-1))
  assert.ok(await page.evaluate(() => window.cameraTrack.readyState === "ended" &&
    window.recorderTracks.every(track => track.readyState === "ended")))
  await choose("Record again")
  await selectedLens("Rear")
  // Stopping must work even when a switch is still waiting for permission.
  await page.getByLabel("Include my microphone").uncheck()
  await choose("Start recording")
  await page.waitForTimeout(700)
  await choose("Front")
  await selectedLens("Front")
  await page.waitForTimeout(600)
  assert.ok(await page.evaluate(() => window.recorderTracks.length === 1 && window.recorderTracks[0].kind === "video"))
  await page.evaluate(() => { window.pauseSwitch = true; delete window.resumeSwitch })
  await choose("Rear")
  await page.waitForFunction(() => !!window.resumeSwitch)
  await choose("Stop recording")
  await take.waitFor()
  await page.evaluate(() => { window.late = window.cameraTrack; window.resumeSwitch() })
  await page.waitForFunction(() => window.cameraTrack !== window.late && window.cameraTrack.readyState === "ended")
  await choose("Record again")
  await selectedLens("Front")
  // If the browser cannot record a canvas, keep direct camera capture working.
  await page.evaluate(() => { HTMLCanvasElement.prototype.captureStream = undefined })
  await choose("Start recording")
  await dialog.getByRole("button",{name:"Stop recording"}).waitFor()
  assert.equal(await dialog.getByRole("group",{name:"Switch camera"}).count(),0)
  assert.ok(await page.evaluate(() => window.recorderTracks.includes(window.cameraTrack)))
  await page.waitForTimeout(700)
  await choose("Stop recording")
  await take.waitFor()
  await page.setViewportSize({width:1280,height:900})
  await choose("Back to library")
  await page.reload()

  // Losing shared audio must stop the take even when there is still live video.
  await openLive()
  await page.evaluate(() => { window.testSharedAudio = true })
  await choose("Screen")
  await page.getByLabel("Include my microphone").uncheck()
  await dialog.getByText("Sound detected",{exact:true}).waitFor()
  await page.evaluate(() => { window.testDisplayStream.getAudioTracks()[0].enabled = false })
  await dialog.getByText(/No shared sound/).waitFor({timeout:10000})
  await page.evaluate(() => { window.testDisplayStream.getAudioTracks()[0].enabled = true })
  await dialog.getByText("Sound detected",{exact:true}).waitFor()
  await dialog.getByRole("button",{name:"Start recording"}).click()
  await page.waitForFunction(() => document.querySelector(".shared-audio-level meter")?.value > 0.1)
  await page.waitForTimeout(1000)
  await page.evaluate(() => window.testDisplayStream.getAudioTracks()[0].dispatchEvent(new Event("ended")))
  await dialog.getByRole("alert").filter({hasText:"Shared audio ended"}).waitFor()
  await dialog.locator("video.recording-preview").waitFor()
  assert.equal(await page.evaluate(() => window.testDisplayStream.getTracks().every(t => t.readyState === "ended")),true)
  await page.evaluate(() => window.stopTestSystemAudio())
  await dialog.getByRole("button", {name:"Back to library"}).click()
  await page.route("**/api/health", async route => {
    const result = await route.fetch()
    await route.fulfill({json:{...await result.json(),transcription_api_available:true}})
  })
  const packets = []
  await page.route("**/realtime/**", route => {
    const url = new URL(route.request().url())
    const final = url.searchParams.get("finish") === "true"
    packets.push(Number(url.searchParams.get("sequence")))
    if (!final) assert.equal(route.request().postDataBuffer().length,48000)
    const text = final ? "Complete preview" : "Streaming preview " + packets.length + " " + "Earlier speech. ".repeat(160)
    return route.fulfill({json:{text,final:true}})
  })
  await page.route("**/api/auth/session?audience=app",route=>route.fulfill({json:{
    enabled:true,csrf:null,oidc:false,user:{id:"test-user",name:"Test",email:"test@example.invalid",admin:0,recording_preset:"openai"}
  }}))
  const liveRequests = []
  page.on("request", request => {
    if (/\/(realtime\/|live-transcript|live-audio\.js)/.test(request.url())) liveRequests.push(request.url())
  })
  await openLive()
  assert.ok(await dialog.getByRole("radio",{name:"OpenAI",exact:true}).isChecked())
  await choose("Start recording")
  await dialog.getByRole("button",{name:"Stop recording"}).waitFor()
  await page.waitForTimeout(1800)
  await choose("Stop recording")
  await dialog.getByRole("button",{name:"Transcription · OpenAI"}).waitFor()
  assert.equal(await dialog.getByRole("region",{name:"Transcript preview"}).count(),0)
  assert.deepEqual(liveRequests,[])
  assert.equal(packets.length,0)
  await choose("Record again")
  assert.equal(await dialog.getByRole("switch").isChecked(),false)
  await page.evaluate(() => {
    Object.defineProperty(navigator,"languages",{value:["es-PE"],configurable:true})
    window.dispatchEvent(new Event("languagechange"))
  })
  await dialog.getByRole("button",{name:"Iniciar grabación"}).waitFor()
  await checkDialogFit(320)
  await page.screenshot({path:path.join(evidence,"preset-es-320.png")})
  await checkDialogFit(390)
  await page.waitForFunction(() => document.querySelector(".microphone-input meter")?.value > 0.2)
  await page.screenshot({path:path.join(evidence,"preset-es-390.png")})
  await page.evaluate(() => { window.testSharedAudio = true })
  await choose("Pantalla")
  await page.waitForFunction(() => document.querySelector(".screen-selection video")?.videoWidth > 0)
  await checkDialogFit(390)
  await page.waitForFunction(() => document.querySelector(".microphone-input meter")?.value > 0.2)
  await page.screenshot({path:path.join(evidence,"screen-es-390.png")})
  await choose("Pantalla")
  await page.evaluate(() => window.stopTestSystemAudio())
  assert.equal(await page.evaluate(() => window.micCalls), 2)
  assert.deepEqual(liveRequests, [])
  const toggle = dialog.getByRole("switch",{name:"Transcripción en vivo"})
  await toggle.check()
  await dialog.getByText(/se cobran aparte/).waitFor()
  await dialog.getByRole("radio",{name:"En el dispositivo"}).check()
  assert.equal(await toggle.isChecked(),false)
  await dialog.getByRole("radio",{name:"OpenAI",exact:true}).check()
  assert.equal(await toggle.isChecked(),false)
  await toggle.check()
  await choose("Opciones avanzadas")
  await dialog.getByRole("combobox",{name:"Proveedor de transcripción en vivo"}).filter({hasText:"OpenAI Realtime"}).waitFor()
  await choose("Opciones avanzadas")
  await page.evaluate(() => {
    delete navigator.languages
    window.dispatchEvent(new Event("languagechange"))
  })
  await page.setViewportSize({width:1280,height:900})
  await dialog.getByText(/billed separately/).waitFor()
  await dialog.getByRole("button",{name:"Start recording"}).click()
  const preview = dialog.getByRole("region",{name:"Transcript preview"})
  const atBottom = el => el.scrollHeight > el.clientHeight && el.scrollHeight - el.clientHeight - el.scrollTop <= 4
  await preview.filter({hasText:"Streaming preview 2"}).waitFor()
  assert.ok(await preview.evaluate(atBottom))
  await preview.evaluate(el => { el.scrollTop = 36 })
  const latest = dialog.getByRole("button",{name:"Jump to latest"})
  await latest.waitFor()
  await preview.filter({hasText:"Streaming preview 4"}).waitFor()
  assert.equal(await preview.evaluate(el => el.scrollTop),36)
  assert.ok((await preview.innerText()).startsWith("Streaming preview 1 "))
  await latest.click()
  await latest.waitFor({state:"hidden"})
  await preview.filter({hasText:"Streaming preview 5"}).waitFor()
  assert.ok(await preview.evaluate(atBottom))
  await preview.evaluate(el => { el.scrollTop = 0 })
  await latest.waitFor()
  await preview.evaluate(el => { el.scrollTop = el.scrollHeight })
  await latest.waitFor({state:"hidden"})
  await preview.filter({hasText:"Streaming preview 6"}).waitFor()
  assert.ok(await preview.evaluate(atBottom))
  await dialog.getByRole("button",{name:"Stop recording"}).click()
  await dialog.getByText("Complete preview").waitFor()
  await choose("Transcription · OpenAI")
  assert.ok(await dialog.getByRole("radio",{name:"OpenAI",exact:true}).isChecked())
  await choose("Record again")
  assert.equal(await dialog.getByRole("switch").isChecked(), false)
  await page.unroute("**/api/auth/session?audience=app")
  const beforeChange = await page.evaluate(() => window.micCalls)
  await dialog.locator(".capture-destination").click()
  await page.locator(".project-picker").getByText("Integration workspace").click()
  await dialog.getByRole("button",{name:"Save to Integration workspace",exact:true}).waitFor()
  await dialog.getByLabel("Microphone level").waitFor()
  assert.equal(await page.evaluate(() => window.micCalls), beforeChange)
  await dialog.locator(".capture-destination").click()
  await page.locator(".project-picker").getByRole("button",{name:"New project"}).click()
  await page.getByLabel("Project name",{exact:true}).fill("Created during setup")
  await page.getByRole("button",{name:"Create project",exact:true}).click()
  await dialog.getByRole("button",{name:"Save to Created during setup",exact:true}).waitFor()
  await dialog.getByLabel("Microphone level").waitFor()
  assert.equal(await page.evaluate(() => window.micCalls), beforeChange)
  assert.deepEqual(packets,packets.map((_,i)=>i))
  await dialog.getByRole("button", {name:"Back to library"}).click()
  const origin = (await (await fetch(base+"/api/projects")).json()).find(p=>p.name==="Integration workspace")
  const [demo] = await (await fetch(base+"/api/projects/"+origin.id+"/recordings")).json()
  await page.goto(base+"/?project="+origin.id+"&recording="+demo.id)
  await page.getByRole("button",{name:/Recording actions for/}).click()
  await page.getByRole("menuitem",{name:"Move to project"}).click()
  await page.getByRole("combobox",{name:"Destination project"}).click()
  await page.getByRole("option",{name:secondProject.name}).click()
  await page.getByRole("button",{name:"Move recording",exact:true}).click()
  await page.waitForURL("**/?project="+secondProject.id+"&recording="+demo.id)
  await page.getByRole("heading",{name:demo.title,exact:true}).waitFor()
  assert.ok((await (await fetch(listUrl)).json()).some(r=>r.id===demo.id))
  const pickerPage = await context.newPage()
  pickerPage.on("pageerror", error => errors.push(error.message))
  await pickerPage.setViewportSize({width:320,height:650})
  const many = Array.from({length:32}, (_,i) => ({
    ...origin,id:"extra-"+i,name:i===31 ? "Reunión familiar" : "Proyecto "+(i+1),
  }))
  await pickerPage.route("**/api/projects", async route => {
    if (route.request().method() !== "GET") return route.continue()
    const rows = await (await route.fetch()).json()
    await route.fulfill({json:[...rows,...many,{...origin,id:"readonly",name:"Reunión privada",role:"viewer"}]})
  })
  await pickerPage.route("**/api/projects/extra-*/recordings*", route => route.fulfill({json:[]}))
  await pickerPage.route("**/api/projects/readonly/recordings*", route => route.fulfill({json:[]}))
  await pickerPage.goto(base)
  await pickerPage.getByRole("button",{name:"Record live",exact:true}).click()
  const picker = pickerPage.locator(".project-picker")
  await picker.getByText("Reunión familiar").waitFor()
  assert.ok(await picker.locator(".guide-body").evaluate(el=>el.scrollHeight>el.clientHeight && el.scrollWidth<=el.clientWidth))
  await pickerPage.waitForTimeout(250)
  await pickerPage.screenshot({path:path.join(evidence,"project-picker.png")})
  const projectSearch = picker.getByRole("searchbox")
  await projectSearch.fill("REUNION")
  assert.equal(await picker.locator(".guide-choice").count(),1)
  await picker.getByText("Reunión familiar").waitFor()
  await projectSearch.fill("Equipo móvil")
  await picker.getByText("No matching projects").waitFor()
  await picker.getByRole("button",{name:"New project"}).click()
  assert.equal(await pickerPage.getByLabel("Project name",{exact:true}).inputValue(),"Equipo móvil")
  await pickerPage.getByRole("button",{name:"Cancel",exact:true}).click()
  await picker.getByText("No matching projects").waitFor()
  await picker.getByRole("button",{name:"New project"}).click()
  await pickerPage.getByRole("button",{name:"Create project",exact:true}).click()
  await pickerPage.getByTestId("live-capture-page").waitFor()
  await pickerPage.getByRole("button",{name:"Save to Equipo móvil",exact:true}).waitFor()
  await pickerPage.close()
  for (const entry of ["Record live", "Upload file"]) {
    const firstPage = await context.newPage()
    let created = false
    await firstPage.route("**/api/projects", async route => {
      if (route.request().method() === "POST") created = true
      if (created) return route.continue()
      await route.fulfill({ status: 200, contentType: "application/json", body: "[]" })
    })
    await firstPage.setViewportSize({width:320,height:700})
    await firstPage.goto(base)
    await firstPage.getByRole("button", {name:entry,exact:true}).click()
    await firstPage.getByLabel("Project name",{exact:true}).fill("First project for "+entry)
    await firstPage.waitForTimeout(250)
    await firstPage.screenshot({path:path.join(evidence,"first-"+entry+".png")})
    await firstPage.getByRole("button",{name:"Create project",exact:true}).click()
    if (entry === "Record live") {
      await firstPage.getByTestId("live-capture-page").waitFor()
      await firstPage.getByRole("button",{name:"Save to First project for "+entry,exact:true}).waitFor()
    } else {
      await firstPage.getByText("Choose a file",{exact:true}).waitFor()
      await firstPage.getByText("Save to First project for "+entry,{exact:true}).waitFor()
    }
    await firstPage.close()
  }
  assert.deepEqual(errors, [])
  console.log("Passed upload dialog, standalone live capture, live transcription opt-in, no live requests by default, hidden Meet invitations, microphone, camera, screen, late-permission cleanup, empty-project state and responsive dialog checks.")
  }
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
