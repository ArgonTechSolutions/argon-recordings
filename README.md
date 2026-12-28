# Argon Recordings

A self-hosted workspace for finding the useful moments in recordings. Built by Argon with React, shadcn/ui, and a small Python coordinator. No agent or generative-model account is required for the application workflow.

**Current stage: public source preview, not a public alpha.** Code license selection is pending. This is not yet a licensed open-source release.

## Interface language

Choose **English**, **Español** or **Automatic** on the sign-in screen, in the sidebar or in administration. Automatic mode uses the first supported language in the browser’s ordered preferences, including regional variants like `es-PE`, and falls back to English. The browser remembers manual choices for this site and shares them across tabs. Selecting Automatic clears the override. When storage is unavailable, a choice lasts until the page reloads.

This setting leaves recordings, transcripts and saved reports unchanged. New reports follow the predominant language of the selected transcript by default. Use **Report settings** to request English or Spanish explicitly. Spoken language and live preview language remain independent. See [MCP language selection](docs/AGENT-ACCESS.md#language) for connected agents.

## Implemented

- Projects and recording library, with a clearly labelled synthetic design preview.
- Upload audio or video, or open **Record live** to capture a microphone, camera or shared screen. Select the meeting tab and enable audio in the browser sharing prompt to include other participants. Opening the recorder requests microphone access. Choosing a camera or screen opens its preview. Check the local audio meters and video before pressing **Start recording**, which reuses those inputs. Live transcription is off by default. Browser capture requires HTTPS or localhost. Preview the take, then upload it for transcription. A silent video retains its visual evidence. Uploads show progress, support cancellation and enter a durable queue. The configurable file limit defaults to 256 MiB.
- SQLite-backed per-worker leases, fencing, idempotent publication, and bounded retry after worker loss. Urgent work gets a five-minute priority advantage; older normal work can overtake it.
- **Record live** opens with the microphone selected. Add a camera or a shared screen on the same page. On phones with multiple cameras, select **Front** or **Rear** in the preview. Browsers that support recording from a canvas also offer this control during a take. The last frame holds while the new camera opens, and the microphone keeps recording into the same file. Tap the selected video source during setup to return to audio only. **Administration → Users** sets each account’s default for final transcription. Automatic uses your server and asks how to proceed at save time if it is offline. The app never falls back to OpenAI automatically.
- **Live transcription** starts off for each take, including retakes and OpenAI accounts. Choose the final preset first, optionally change the live provider in **Advanced options**, then turn on live transcription. Changing providers turns it off again.
- **On device** runs Whisper Tiny in your browser (about 41 MB for the first model download) with Spanish or English selected separately. Self-hosted preview sends six-second audio clips to available Turbo workers and may skip clips if they fall behind. OpenAI Realtime streams audio through the coordinator using the configured API key and AI budget. Preview text is temporary. Saving processes the complete recording separately and can incur a second charge if OpenAI is selected.
- Administrators can enable **Account → Transcription debug** for this tab. The log retains the last 60 numeric samples for live previews and local final inference. It includes audio length, processing time, speed, and preview queue information. Speed over 1× means the chunk finished faster than its duration. Check for skipped clips and queue growth as well. Disabling diagnostics clears the log.
- Project owners can move a recording to another project where they can edit once active jobs have finished. The destination project's permissions apply to the recording, transcript and reports.
- Isolated CPU INT8 Turbo workers using explicit, checksum-verified local model files, with one worker by default. Recordings split into overlapping chunks with boundary reconciliation; additional workers can share one recording.
- No fixed recording-duration limit. Audio extraction and source-relative timestamps are preserved; visual references use explicit seeks with adaptive spacing and at most 256 frames per recording. Uploads use the configured per-file limit; retained audio must fit available work space and the WAV format budget.
- Audio/transcript navigation, nearest retained frame with time offset, multilingual semantic/keyword search, and transcript text download.
- Mark misheard text, find similar spelling variants in the recording, retry selected audio passages with a hint, and review proposals before acceptance. Prior text is retained in correction history.
- Light/dark appearance and responsive layouts using the supplied shadcn preset.
- In **Review** or on upload, choose the final transcription independently of the preview. Local downloads Cohere Transcribe 2 Nano Q4 (about 300 MB on first use) and transcribes in a browser worker with WebGPU or a slower WebAssembly fallback. Keep the page open. The browser needs to support decoding the source audio. Saving still uploads the recording and transcript to the project for playback, indexing, visuals and reports. The server skips speech recognition for these transcripts. The Local models are fetched from Hugging Face, which receives model requests only. File uploads default to self-hosted Turbo. Self-hosted and OpenAI support optional speaker labels. Local workers prepare the offline speaker models during installation. Automatic speaker counts remain experimental and labels can be edited in the transcript.
- Timeline marks, source-derived screenshots/clips, reviewed visual suggestions, and synchronized evidence playback.
- Invitation-only accounts, project permissions, OIDC/admin MFA, [remote MCP access](docs/AGENT-ACCESS.md) with browser sign-in and a hosted summary skill, report import and portable evidence ZIPs.
- Generate summaries, action lists and custom or visual reports in the Reports tab. Edit an existing report alongside its original text, comment on specific items and review proposed additions before applying them. Reports retain their version history, transcript citations and linked media. [AI reports](docs/AI-REPORTS.md)
- To record a Meet tab, add **Screen** and share the tab with audio. The [meeting invitation pilot](docs/MEETING-PROVIDERS.md) is currently hidden in the recorder.

Start with the [speakers → video → agent summary workflow](docs/FUNCTIONAL-WORKFLOW.md). Model optimization is deferred while the functional workflow is prepared for owner use; local checks do not establish installed/private-recording acceptance.

Project-wide glossary management, range retention/pruning, original expiry and re-upload restoration are later milestones. Originals are retained in this version; nothing automatically deletes them. There is no idle-aware scheduler or general job-cancel endpoint yet. Failed recordings can be retried from their retained source without re-uploading. See [the plan](docs/PLAN.md) and [validation status](docs/STATUS.md).

## Easy installation

For separate coordinator and inference hosts, see [remote worker installations](docs/REMOTE-WORKERS.md). Local mode remains the default.

On Linux x86-64 with Python 3.11+ and Docker 28+/cgroup v2:

```bash
python3 recordings.py init
# Edit recordings.toml: app port, curated search model, Docker sudo if needed.
python3 recordings.py up
```

The launcher builds and installs dependencies inside Docker, prepares verified local models, and starts the web/API/background worker on your configured localhost port. Set `app.max_upload_mb = 2048` for 2 GiB uploads (default 256 MiB) and restart to apply the change. Search choices are `large` (default), `base`, `small`, or `off`. Self-hosted transcription uses Turbo CPU INT8. `stop` preserves data, `start` reuses the installation, and `evaluate` measures the selected embedding model on the host. Temporary internal worker credentials live in dedicated RAM-backed volumes, with a separate credential for each worker. See [installation and Philemon testing](docs/INSTALL.md) for Docker permissions, benchmark model reuse, SSH access, resource caps and upgrades.

## Local build and preview

Prerequisites: Docker on Linux x86-64. No host Node/Python inference packages are necessary. Commands below are for an explicitly started **local, single-user preview**, not a production installation.

```bash
# Explicit, checksum-verified embedding model download (~579 MB).
docker build -f backend/Dockerfile -t argon-recordings-api:local .
docker run --rm --name argon-recordings-prepare-search --cpus=2 --memory=1g --memory-swap=1g \
  -v "$PWD":/workspace -w /workspace -e PYTHONPATH=/workspace/backend \
  argon-recordings-api:local python scripts/prepare_embeddings.py models/e5-large large

docker build -t argon-recordings:local .
docker run --rm --name argon-recordings-local \
  --cpus=2 --memory=2g --memory-swap=2g \
  -p 127.0.0.1:8000:8000 \
  -v argon-recordings-data:/data \
  -v "$PWD/models/e5-large":/models/embeddings:ro \
  -e RECORDINGS_EMBEDDING_DIR=/models/embeddings \
  argon-recordings:local
```

Open http://localhost:8000. `/?preview=1` shows synthetic example content, with uploads disabled. Stop the container to end the preview; the named volume retains your data. No service is installed automatically. Build-time resources are separate from run-time limits.

The default local preview has loopback-host and same-origin checks but **no user authentication**. Bind/publish only to loopback and do not expose it on a LAN, Tailscale, or the public internet. Worker authentication is separate; its endpoints are disabled unless `RECORDINGS_WORKER_TOKEN` is supplied privately to the coordinator. There is no generated or committed credential. Team access and remote MCP require account mode.

## Search and corrections

The default embedding profile is quantized **multilingual E5-large**. English, Spanish, and cross-language queries use token-aware overlapping chunks and hybrid ranking. Vectors live in SQLite; retrieval is exact cosine similarity, with no separate vector service. See [model/backend evaluation](docs/EMBEDDING-EVALUATION.md) for measured tradeoffs and limits. Initial indexing and model loading can make the first search slower; new publications and accepted corrections refresh their index automatically. Text queries remain local.

To use a smaller profile, prepare `models/e5-base base` or `models/e5-small small`, mount that directory, and set `RECORDINGS_EMBEDDING_PROFILE=base` or `small`. With no `RECORDINGS_EMBEDDING_DIR`, keyword search remains usable. Model changes rebuild incompatible stored vectors. Retained audio, transcript text, and embeddings stay on the coordinator's disk-backed data volume.

Select a word in the transcript and choose **Correct text**, or enter the misheard text manually. Provide the correct term/hint, select matching passages, and queue the retries. Discovery searches spelling variants throughout the same recording; it cannot identify every acoustic error or recover wholly omitted words. Each selected passage must be at most 60 seconds; a request may select up to ten. The existing one-job worker processes queued corrections when no original transcription is claimable. It crops the retained audio and supplies the hint as Turbo `initial_prompt` and `hotwords`. Hints guide recognition; they do not guarantee a replacement. Review the proposed text and **Accept** or **Dismiss** it. Accepted changes preserve previous text, update keyword search, and rebuild the recording's embedding index. Queued/running retries can be dismissed; stale workers cannot publish afterward.

This milestone adds only new SQLite tables/indexes, leaving the foundation tables and sources intact. Unknown schema versions still fail closed. Back up the data volume before upgrading an installation. No remote installation or real-data upgrade has been performed as part of development.

## Worker integration

Build the worker independently:

```bash
docker build -f backend/Dockerfile.worker -t argon-recordings-worker:local .
```

The one-job CLI accepts `--api-url`, `--model-dir`, and `--work-dir`. Supply the same worker credential privately through the environment. It must reach the coordinator through a loopback endpoint, such as an explicitly configured private tunnel. The supported split-host installer profile is described in [remote worker installations](docs/REMOTE-WORKERS.md).

Use the Turbo model directory produced by the benchmark package, including `benchmark-manifest.json`; its repository, immutable revision, and all required file hashes are checked. The selected model is `mobiuslabsgmbh/faster-whisper-large-v3-turbo` at `0a363e9161cbc7ed1431c9597a8ceaf0c4f78fcf`.

Run the worker container with two CPU equivalents, two inference threads, 6 GiB RAM, no swap, read-only root/model mounts, a disk-backed writable work directory, and no Docker socket. There is no default job deadline. The bundled installer accepts an optional `resources.job_timeout_seconds` (zero disables it). Model downloads are not part of the worker. No persistent polling process is started by the one-job CLI. Keeping one worker instance within an aggregate resource budget is an operator responsibility; an expired lease fences publication but cannot instantly terminate a remote native inference call.

## Development and validation

Frontend: Node 24, npm lockfile, React/TypeScript/Vite. Backend: Python 3.11 container and declared dependencies.

```bash
cd web
npm ci
npm run build
npm run lint
node --test ../scripts/language-check.mjs
```

Backend tests use temporary data and synthetic speech inference. The real embedding integration test is opt-in:

```bash
docker build -f backend/Dockerfile -t argon-recordings-api:local .
docker run --rm --name argon-recordings-backend-tests --cpus=2 --memory=1g --memory-swap=1g \
  -v "$PWD":/workspace -w /workspace -e PYTHONPATH=/workspace/backend \
  argon-recordings-api:local \
  sh -lc 'python -m pytest -q backend/tests && python scripts/export_contract.py --check'
```

For the real embedding check, add a 3 GiB container memory limit and `-e TEST_EMBEDDING_DIR=/workspace/models/e5-large` to the test command after preparing the weights. `scripts/evaluate_embeddings.py models/e5-large --profile large` reproduces the bounded bilingual retrieval fixture; its timings must be measured on Philemon before claiming Philemon performance.

`docs/openapi.json` is generated from the real FastAPI routes. To update it, run `PYTHONPATH=backend python scripts/export_contract.py`. Generate `web/src/lib/schema.d.ts` with isolated `openapi-typescript@7.13.0` and `typescript@5.9.3`; the frontend retains the preset's TypeScript 6. This avoids an incompatible code-generator peer override.

The synthetic admin/account UI smoke is `scripts/admin-browser-check.mjs`; it covers desktop navigation, the mobile drawer, budgets, logs and update confirmation without a live deployment. It uses the same browser runtime below; `PLAYWRIGHT_MODULE` can override its default `/opt/browser/node_modules/playwright-core/index.mjs`.

The disposable Chromium harness is `scripts/browser-check.mjs`, with its runtime in `scripts/Dockerfile.browser`. It runs a temporary loopback server entirely inside its container and terminates it on completion. Its live-API checks seed synthetic audio/transcripts and do not establish speech quality or deployment acceptance. Configure `EVIDENCE_DIR` to a writable, disk-backed directory; the root defaults to `/evidence`. Use a bounded container command such as `timeout 120s node scripts/browser-check.mjs`.

The exact supplied frontend command was:

```text
npx shadcn@latest init --preset b5xcvlbv6 --template vite --pointer
```

It resolved to shadcn 4.22.1 during initialization. Installed dependencies are recorded in the npm lockfile. Component style: base-sera; base color: mauve; Inter font; Lucide icons; pointer cursors. Preserve these design choices when expanding the interface.

## Updates

### Manual updates

From the existing Git installation, as its installation owner:

```bash
python3 recordings.py --config recordings.toml update
python3 recordings.py --config recordings.toml status
```

The updater requires a clean checkout on `main` with the supported origin. It fetches `origin/main`, permits only a fast-forward, stops the selected host's services, creates a verified backup, rebuilds, and restarts services if they were running. Local deployments update the main app and all local workers together. A stopped installation stays stopped. Configuration, models, credentials and data volumes are preserved. See [archive conversion, update prerequisites and recovery](docs/INSTALL.md#git-updates).

Use `python3 recordings.py --config recordings.toml update --keep-backups` to retain every previous backup after success. Without that flag, the existing verified-backup retention policy applies. On failure, read the terminal output and retain the backup path it prints. Backups are recovery artifacts: **there is no automatic database restore**. Inspect the host and follow the linked recovery instructions before restarting or retrying; never remove data volumes to repair an update.

For a split installation, run the update on **both hosts**, one at a time: remote inference worker first, then the coordinator/main app. Wait for active processing to finish before updating. Verify the worker installation before proceeding to the coordinator, then verify worker reconnection in **Administration → System**. A coordinator update does not update a remote host. Protocol-specific release instructions take precedence over this normal order.

### Updates from the admin panel using the host runner

The admin panel uses the same manual updater through an opt-in host runner. The runner must execute outside the containers so it survives their replacement. Install this version manually on both hosts before enabling panel updates; an older app or worker image does not contain the runner bridge.

On each installation host, as the installation owner, run:

```bash
python3 recordings.py --config recordings.toml admin-runner
```

This is a foreground, long-running process; keep its terminal open or have your normal host process supervisor run this exact command with an absolute config path and the installation directory as its working directory. Stop it with Ctrl+C to disable panel updates. It uses the installation's existing Docker permissions and existing worker transport credentials; remote host claims are additionally signed with the existing transport key and checked against a read-only public peer-certificate mount, with a two-minute freshness window and replay protection. Inference credentials alone cannot claim or complete host updates. Keep host clocks synchronized. It needs no new API key, SSH listener, Docker socket mount, or browser-held host credential. If `docker.sudo=true`, the runner requires working noninteractive `sudo -n` for the existing Docker commands; it cannot answer a password prompt. Do not enable a host service implicitly as part of an application update.

1. Sign in to **Administration** with administrator MFA, then open **System**. Worker status shows last authenticated contact, online/offline state, active task leases, and speaker-identification availability. Offline means no authenticated contact for 130 seconds, not proof that the host has stopped. A host source revision identifies its checkout, not an independently verified running image.
2. Check that the selected host's update runner is **Connected**. **Main app & local workers** updates the coordinator/local installation; **Remote worker-1** updates the separate worker installation. Runners become unavailable after 90 seconds without contact.
3. Finish active work, choose **Update host**, and confirm. Requests always update the configured `origin/main`; the browser cannot supply a shell command, repository, or Git ref. Only one update may be queued or running at a time. For a split installation, update the remote worker first, verify it, then update the main app.
4. Follow **Recent updates**: queued → running → completed/failed. Queued requests can be cancelled; running updates cannot. The app may become temporarily unavailable during its own update; keep the page open and it retries status automatically. Completion means the existing updater exited successfully; check host status and worker reconnection afterward.

The runner polls about every ten seconds. It writes a private host log to `.recordings/admin-runner/update.log` and retains an outcome receipt in `.recordings/admin-runner/receipt.json` until the coordinator acknowledges it. Paths are relative to the config directory. Receipts survive app/worker container replacement, and reporting is retried after temporary connection failures. A claimed update is **never automatically rerun**. If the runner itself is interrupted, it reports the retained update as failed when restarted; inspect the log, host processes and retained backups before retrying. If services cannot restart, restore connectivity manually so the receipt can be delivered. A running entry with an offline runner requires host inspection; it is not evidence of continued progress.

### Operational logs

**Administration → Logs** shows categories for errors, usage summaries, updates and system events, filterable by the main app or individual worker. The panel uses a sidebar on desktop. Mobile has a compact single-row header with a menu button and logo; the drawer contains navigation, account details and sign-out. Logs refresh every ten seconds; use **Older logs** to page through retained entries.

The app records startup, server errors, report-generation cost/token summaries and update outcomes. Workers report processing-cycle summaries and error types; accepted task-failure reports are recorded by the app as well. Repeated identical events within a minute are grouped with an occurrence count. Only the latest 10,000 entries are kept. These are curated operational events, not a live dump of Docker stdout: raw exceptions, request bodies, credentials, transcripts and media are excluded. Detailed diagnostics remain in the relevant host/container log. A disconnected worker cannot deliver new events until it reconnects, and events from before this version are not imported.

### Monthly AI budgets

**Administration → AI & budgets** sets a default monthly cap for each user, with optional user overrides. An override replaces the default; **Use default** removes it. Blank means unlimited, including an explicit unlimited override; zero blocks paid calls. Server-wide AI limits remain independent and can still stop generation. Caps are enforced atomically before every paid call against its conservative cost bound, including pending and uncertain charges. A report can therefore stop before a draft is saved.

Users can open **Account → Monthly AI usage** to see their own estimated current-month spending, effective cap and remaining amount. Usage is attributed to the user who requested generation, across their projects, and resets on the first day of each UTC month. This is estimated API usage, separate from provider billing; existing local/unattributed jobs are not assigned to a user retroactively.

Transcription progress reports source audio covered, passages produced, and elapsed time. An approximate transcription ETA appears after at least three passages, 30 seconds of covered audio, and 30 seconds elapsed. Silence, model loading, and changing host load can affect the estimate; publishing is a separate stage. Workers report every five seconds; the UI receives commit-driven server-sent events without recording-status polling. Preparation creates a concrete chunk plan; processing reports completed chunks out of that total. Whisper passages remain variable length.

Live recording updates use `GET /api/projects/{pid}/events` (same-origin SSE). Each connection receives recording snapshots; reconnecting or returning to a visible tab refreshes current state instead of replaying historical events. Idle streams send a keepalive every 15 seconds without database reads. Snapshot generation is shared among viewers of a project, commits are coalesced, and each slow viewer has a single pending snapshot. Disconnections show a reconnecting status; native EventSource retries after three seconds. Reverse proxies must allow long-lived responses and disable buffering/caching for this endpoint. The bundled API bounds shutdown draining to five seconds so open streams cannot indefinitely delay updates.

The event broker is in memory and supports the current single API process with multiple viewers. Keep one API process; multiple API workers/replicas or database writes outside this process require a shared event broker before deployment. Account mode enforces project permissions on SSE and other project routes. SSE preserves the existing loopback and same-origin boundary. Correction-review polling remains separate from recording status.

## Accounts and administration

New installer configurations use invitation-only accounts. Run `python3 recordings.py setup-admin` after startup, then `python3 recordings.py setup-admin-mfa` to authorize passkey enrollment at `/admin/`. Administration prefers passkeys; optional `auth.allow_totp=true` enables Google Authenticator-compatible codes. Save the one-time recovery codes. Existing configurations retain private preview mode until explicitly enabled. See [account setup, existing-data adoption and OIDC](docs/ACCOUNTS.md). Public exposure remains a separate release gate.

## Isolated workers

The installer runs one API container and one worker by default. Workers have no account database or application data mount. Optional extra workers share a durable chunk queue and the configured aggregate CPU/RAM budget. See [worker architecture and configuration](docs/WORKERS.md). Smart visual retention and automatic scaling remain later work.

### Persistent updater services and release checks

After installing this version on both hosts, stop any idle foreground runners with Ctrl+C. As the installation owner on each host, run:

```bash
sudo -v
python3 recordings.py --config recordings.toml setup-admin-runner
```

This explicit setup installs a root-owned systemd unit keyed to the absolute config path, runs the runner as the installation owner, enables it at boot, and restarts it on failure. SSH/Windows terminals may be closed afterward. After a successful panel update, the runner acknowledges its durable receipt and re-executes itself to load the new host code. For `docker.sudo=true` it also installs a dedicated root-owned sudoers drop-in granting that account passwordless `/usr/bin/docker`. **Docker access is effectively host-root access**; the installation owner and checked-out updater source are trusted. The service needs no new key and preserves the existing configuration/data. It refuses foreign files and rolls back its own artifacts if startup fails. It refuses setup while a foreground runner holds its lock or a retained update receipt needs investigation.

The setup command prints the unit name. Inspect it with `sudo -n systemctl status UNIT` and `sudo -n journalctl -u UNIT -n 40`. To disable it, wait until no update is running and use `sudo systemctl disable --now UNIT`. Its dedicated sudoers file is `/etc/sudoers.d/UNIT_WITHOUT_SERVICE_SUFFIX`; removing that marked file revokes the Docker grant created by this setup (other existing Docker permissions remain independent).

Each runner checks the configured trusted `origin/main` every five minutes; **Check for updates** requests a fresh check on the next polling cycle. The panel shows unknown/checking, up to date, update available, failed and expired states. It uses server time for freshness. Checks compare the checkout with the remote release and verify the installed runtime fingerprint against source; an inconsistent installation is a failed check, not proof of being current. No update or service stop occurs during a check. Only a fresh available result enables update admission, and queued/running/prepared work or live chunk leases block it. Continue to pause new work while deploying; this is not a global maintenance lock. Upgrade remote workers first, then the coordinator. Old runners still send authenticated heartbeats, but must be upgraded to supply release checks.
