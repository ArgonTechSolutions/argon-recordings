import {
  AccountControls,
  ProjectMembers,
  useAccountSession,
} from "@/components/accounts"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  ArrowLeft,
  ArrowRight,
  AudioLines,
  Check,
  ChevronRight,
  CircleHelp,
  FileVideo,
  Layers3,
  LoaderCircle,
  Menu,
  Moon,
  Pause,
  Play,
  Plus,
  Search,
  SkipBack,
  SkipForward,
  Sun,
  Upload,
  X,
} from "lucide-react"
import { useProjectEvents } from "@/lib/use-project-events"
import { navigationPassages } from "@/lib/transcript-navigation"
import { TranscriptionProgress } from "@/components/transcription-progress"
import { VisualMarks } from "@/components/visual-marks"
import { VisualEvidence } from "@/components/visual-evidence"
import { RecordingReports, ReportSource } from "@/components/recording-reports"
import { SpeakerReview, type Speakers } from "@/components/speaker-review"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Badge } from "@/components/ui/badge"
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { useTheme } from "@/components/theme-provider"
import {
  preview,
  request,
  type Health,
  type Project,
  type Recording,
  type SearchHit,
  type Transcript,
} from "@/lib/api"
import {
  DeleteRecording,
  RecordingActions,
} from "@/components/recording-actions"
import { MoveRecording } from "@/components/move-recording"
import { UploadDialog } from "@/components/upload-recording"
import { Corrections } from "@/components/corrections"
import { ValueSelect } from "@/components/value-select"
import "./workspace.css"

const stamp = (seconds: number) =>
  `${Math.floor(seconds / 60)
    .toString()
    .padStart(2, "0")}:${Math.floor(seconds % 60)
    .toString()
    .padStart(2, "0")}`
const size = (bytes: number) =>
  bytes < 1024 ** 2
    ? `${Math.round(bytes / 1024)} KB`
    : `${(bytes / 1024 ** 2).toFixed(1)} MB`
const isBusy = (r: Recording) =>
  ["queued", "running", "uploading"].includes(r.status)

function App() {
  const account = useAccountSession()
  const cache = useQueryClient()
  const { resolvedTheme, setTheme } = useTheme()
  const [sourceLink] = useState(() => {
    const query = new URLSearchParams(window.location.search)
    const at = Number(query.get("at") ?? 0)
    return {
      project: query.get("project") || undefined,
      recording: query.get("recording") || undefined,
      at: Number.isFinite(at) && at >= 0 ? at : 0,
    }
  })
  const [projectId, setProjectId] = useState<string | undefined>(
    sourceLink.project
  )
  const [recordingId, setRecordingId] = useState<string | undefined>(
    sourceLink.recording
  )
  const [page, setPage] = useState<"library" | "workspace">(
    preview || sourceLink.recording ? "workspace" : "library"
  )
  const [workspaceView, setWorkspaceView] = useState<"transcript" | "reports">(
    "transcript"
  )
  const [mobileMenu, setMobileMenu] = useState(false)
  const [uploadOpen, setUploadOpen] = useState(false)
  const [liveCaptureOpen, setLiveCaptureOpen] = useState(
    () =>
      !preview && new URLSearchParams(location.search).get("capture") === "live"
  )
  useEffect(() => {
    if (!mobileMenu) return
    const close = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMobileMenu(false)
    }
    document.addEventListener("keydown", close)
    return () => document.removeEventListener("keydown", close)
  }, [mobileMenu])
  const [renaming, setRenaming] = useState<Recording>()
  const [moving, setMoving] = useState<Recording>()
  const [deleting, setDeleting] = useState<Recording>()
  const [title, setTitle] = useState("")
  const [visualTool, setVisualTool] = useState<"evidence" | "marks" | null>(
    null
  )
  const [projectOpen, setProjectOpen] = useState(false)
  const [projectName, setProjectName] = useState("")
  const [searchMode, setSearchMode] = useState("hybrid")
  const [speakerFilter, setSpeakerFilter] = useState("all")
  const [frameLimit, setFrameLimit] = useState(20)
  const [query, setQuery] = useState("")
  const [debounced, setDebounced] = useState("")
  const [time, setTime] = useState(preview ? 43 : sourceLink.at)
  const [playing, setPlaying] = useState(false)
  const [speed, setSpeed] = useState(1)
  const [notice, setNotice] = useState("")
  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(""), 6000)
    return () => window.clearTimeout(timer)
  }, [notice])
  const audio = useRef<HTMLAudioElement>(null)
  const pendingSeek = useRef<number | null>(
    sourceLink.recording ? sourceLink.at : null
  )
  const projects = useQuery({
    queryKey: ["projects"],
    queryFn: () => request<Project[]>("/api/projects"),
  })
  const health = useQuery({
    queryKey: ["health"],
    queryFn: () => request<Health>("/api/health"),
    refetchInterval: preview ? false : 30000,
  })
  const activeProject = projectId
    ? projects.data?.find((p) => p.id === projectId)
    : projects.data?.[0]
  const canEdit = activeProject?.role !== "viewer"
  const recordings = useQuery({
    queryKey: ["recordings", activeProject?.id],
    enabled: !!activeProject,
    queryFn: () =>
      request<Recording[]>(`/api/projects/${activeProject!.id}/recordings`),
    refetchOnWindowFocus: false,
  })
  const eventsDisconnected = useProjectEvents(activeProject?.id)
  const current = recordingId
    ? recordings.data?.find((r) => r.id === recordingId)
    : recordings.data?.[0]
  const transcript = useQuery({
    queryKey: ["transcript", current?.id],
    enabled: page === "workspace" && current?.status === "ready",
    queryFn: () =>
      request<Transcript>(`/api/recordings/${current!.id}/transcript`),
  })
  const speakers = useQuery({
    queryKey: ["speakers", current?.id],
    enabled: page === "workspace" && !preview && current?.status === "ready",
    queryFn: () => request<Speakers>(`/api/recordings/${current!.id}/speakers`),
  })
  useEffect(() => {
    if (current?.speaker_job?.state === "completed") {
      void cache.invalidateQueries({ queryKey: ["speakers", current.id] })
      void cache.invalidateQueries({ queryKey: ["evidence", current.id] })
    }
  }, [
    cache,
    current?.id,
    current?.speaker_job?.id,
    current?.speaker_job?.state,
  ])
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(query), 250)
    return () => clearTimeout(timer)
  }, [query])
  const hits = useQuery({
    queryKey: ["search", activeProject?.id, debounced, searchMode],
    enabled: !!activeProject && !!debounced.trim(),
    queryFn: () =>
      request<SearchHit[]>(
        `/api/search?project_id=${activeProject!.id}&q=${encodeURIComponent(debounced)}&mode=${searchMode}`
      ),
  })
  const createProject = useMutation({
    mutationFn: () =>
      request<Project>("/api/projects", {
        method: "POST",
        body: JSON.stringify({ name: projectName }),
      }),
    onSuccess: async (p) => {
      await cache.invalidateQueries({ queryKey: ["projects"] })
      goToLibrary(p.id)
      setProjectOpen(false)
      setProjectName("")
      setPage("library")
    },
  })
  const renameRecording = useMutation({
    mutationFn: () =>
      request<Recording>(`/api/recordings/${renaming!.id}`, {
        method: "PATCH",
        body: JSON.stringify({ title: title.trim() }),
      }),
    onSuccess: () => {
      setRenaming(undefined)
      void cache.invalidateQueries({ queryKey: ["recordings"] })
      void cache.invalidateQueries({ queryKey: ["search"] })
    },
  })
  const retryRecording = useMutation({
    retry: false,
    mutationFn: (recording: Recording) => {
      const confirmation =
        recording.transcription_provider === "openai"
          ? "?confirm_openai_charges=true"
          : ""
      return request<Recording>(
        `/api/recordings/${recording.id}/retry${confirmation}`,
        { method: "POST" }
      )
    },
    onSuccess: () => {
      void cache.invalidateQueries({ queryKey: ["recordings"] })
    },
  })
  const audioAsset = current?.artifacts?.find((a) => a.kind === "audio")
  const frames = current?.artifacts?.filter((a) => a.kind === "frame") ?? []
  const nearest = frames.reduce<(typeof frames)[number] | undefined>(
    (best, frame) =>
      !best ||
      Math.abs((frame.time ?? 0) - time) < Math.abs((best.time ?? 0) - time)
        ? frame
        : best,
    undefined
  )
  const duration = current?.duration ?? 0
  const segments = transcript.data?.segments ?? []
  const passages = useMemo(
    () =>
      navigationPassages(
        transcript.data?.segments ?? [],
        current?.transcription_provider === "openai"
      ),
    [transcript.data, current?.transcription_provider]
  )
  const speakerPassages = new Map(
    speakers.data?.passages.map((p) => [p.segment_id, p])
  )
  const speakerLabel = (segmentId: string) => {
    const passage = speakerPassages.get(segmentId)
    if (!passage) return "Speaker data not loaded"
    const labels = passage.speaker_ids.map(
      (id) =>
        speakers.data?.speakers.find((n) => n.id === id)?.label ?? "Unknown"
    )
    if (passage.has_unknown) labels.push("Unknown")
    return labels.join(" / ") || "Unknown"
  }
  const visibleSegments =
    preview || speakerFilter === "all"
      ? passages
      : passages.filter((s) => {
          const passage = speakerPassages.get(s.id)
          return (
            passage &&
            (speakerFilter === "unknown"
              ? passage.has_unknown
              : passage.speaker_ids.includes(speakerFilter))
          )
        })
  const activeSegment = passages.find((s) => time >= s.start && time < s.end)
  const chooseRecording = (id: string, at = 0) => {
    if (current?.id !== id) {
      audio.current?.pause()
      setPlaying(false)
    }
    setRecordingId(id)
    if (sourceLink.recording && !preview && !liveCaptureOpen && activeProject) {
      history.replaceState(
        null,
        "",
        "?" +
          new URLSearchParams({
            project: activeProject.id,
            recording: id,
            at: String(at),
          })
      )
    }
    setPage("workspace")
    setWorkspaceView("transcript")
    setDebounced("")
    window.scrollTo(0, 0)
    setQuery("")
    setSpeakerFilter("all")
    setFrameLimit(20)
    setTime(at)
    pendingSeek.current = at
    if (current?.id === id && audio.current) audio.current.currentTime = at
  }
  const seek = useCallback(
    (at: number) => {
      const next = Math.max(0, Math.min(duration, at))
      setTime(next)
      if (audio.current) audio.current.currentTime = next
    },
    [duration]
  )
  const download = () => {
    const url = URL.createObjectURL(
      new Blob(
        [segments.map((s) => `[${stamp(s.start)}] ${s.text}`).join("\n\n")],
        { type: "text/plain;charset=utf-8" }
      )
    )
    const a = document.createElement("a")
    a.href = url
    a.download = `${current?.title ?? "recording"}-transcript.txt`
    a.click()
    URL.revokeObjectURL(url)
  }
  const totalReady =
    recordings.data?.filter((r) => r.status === "ready").length ?? 0

  const goToLibrary = (id = activeProject?.id) => {
    audio.current?.pause()
    setPlaying(false)
    setPage("library")
    setRecordingId(undefined)
    setProjectId(id)
    setQuery("")
    setDebounced("")
    setMobileMenu(false)
    if (!preview)
      history.replaceState(
        null,
        "",
        id ? "?" + new URLSearchParams({ project: id }) : location.pathname
      )
    window.scrollTo(0, 0)
  }
  const actions = (row: Recording, detail = false) => {
    if (preview) return null
    const owner = activeProject?.role === "owner"
    return (
      <RecordingActions
        recording={row}
        busy={isBusy(row)}
        download={detail && segments.length ? download : undefined}
        rename={
          canEdit
            ? () => {
                setTitle(row.title)
                renameRecording.reset()
                setRenaming(row)
              }
            : undefined
        }
        move={owner ? () => setMoving(row) : undefined}
        remove={owner ? () => setDeleting(row) : undefined}
      />
    )
  }
  const titleMatches = debounced.trim()
    ? (recordings.data?.filter((row) =>
        row.title.toLowerCase().includes(debounced.trim().toLowerCase())
      ) ?? [])
    : []
  const hasFrames = preview || frames.length > 0
  if (liveCaptureOpen && projects.isLoading)
    return <main className="loading-state">Opening recorder…</main>
  if (liveCaptureOpen && activeProject && canEdit) {
    const leave = (saved?: Recording) => {
      const params = new URLSearchParams({ project: activeProject.id })
      if (saved) {
        params.set("recording", saved.id)
        chooseRecording(saved.id)
      } else setPage("library")
      history.replaceState(null, "", "?" + params)
      setLiveCaptureOpen(false)
    }
    return (
      <UploadDialog
        open
        source="live"
        project={activeProject}
        onOpenChange={(value) => {
          if (!value) leave()
        }}
        onComplete={leave}
        maxUploadBytes={health.data?.max_upload_bytes}
        transcriptionApiAvailable={health.data?.transcription_api_available}
        diarizationAvailable={health.data?.diarization_available}
      />
    )
  }

  return (
    <div className="app-shell">
      <aside
        id="app-navigation"
        className={`sidebar ${mobileMenu ? "is-open" : ""}`}
      >
        <button
          className="sidebar-close"
          aria-label="Close navigation"
          onClick={() => setMobileMenu(false)}
        >
          <X size={18} />
        </button>
        <a href={preview ? "?preview=1" : "/"} className="brand">
          <span className="brand-mark">
            <Layers3 size={21} />
          </span>
          <span>
            argon<span className="brand-subtitle">RECORDINGS</span>
          </span>
        </a>
        <div className="section-label">
          Projects{" "}
          <button
            aria-label="New project"
            onClick={() => setProjectOpen(true)}
            disabled={preview}
          >
            <Plus size={15} />
          </button>
        </div>
        <nav aria-label="Projects" className="project-nav">
          {projects.data?.map((p) => (
            <button
              key={p.id}
              className={`nav-item ${activeProject?.id === p.id ? "selected-project" : ""}`}
              onClick={() => goToLibrary(p.id)}
            >
              <span className="project-dot" />
              <span>{p.name}</span>
              <small>{p.recording_count ?? 0}</small>
            </button>
          ))}
        </nav>
        <div className="sidebar-bottom">
          <AccountControls />
          <button
            className="theme-toggle"
            onClick={() =>
              setTheme(resolvedTheme === "dark" ? "light" : "dark")
            }
          >
            {resolvedTheme === "dark" ? <Sun size={16} /> : <Moon size={16} />}{" "}
            {resolvedTheme === "dark" ? "Light appearance" : "Dark appearance"}
          </button>
          <div className="argon-credit">
            An open-source project by{" "}
            <a
              href="https://www.argon.com.pe"
              target="_blank"
              rel="noopener noreferrer"
            >
              Argon
            </a>
          </div>
        </div>
      </aside>
      {mobileMenu && (
        <button
          className="mobile-backdrop"
          aria-label="Dismiss navigation overlay"
          onClick={() => setMobileMenu(false)}
        />
      )}
      <main className="main-shell">
        <header className="topbar">
          <div className="breadcrumbs">
            <button
              className="mobile-menu-button"
              aria-label="Open navigation"
              aria-expanded={mobileMenu}
              aria-controls="app-navigation"
              onClick={() => setMobileMenu(true)}
            >
              <Menu size={20} />
            </button>
            <span>Projects</span>
            <ChevronRight size={14} />
            <strong>
              {page === "library" ? "Recording library" : activeProject?.name}
            </strong>
          </div>
          <div className="top-actions">
            <Button
              size="sm"
              variant="outline"
              className="live-capture-action"
              onClick={() =>
                location.assign(
                  "?" +
                    new URLSearchParams({
                      project: activeProject!.id,
                      capture: "live",
                    })
                )
              }
              disabled={!activeProject || preview || !canEdit}
              aria-label="Record live"
            >
              <AudioLines size={14} /> <span>Record live</span>
            </Button>
            <Button
              size="sm"
              onClick={() => setUploadOpen(true)}
              disabled={!activeProject || preview || !canEdit}
              aria-label="Upload file"
            >
              <Upload size={14} /> <span>Upload file</span>
            </Button>
          </div>
        </header>
        {preview && (
          <div className="preview-banner">
            <span>
              <CircleHelp size={14} /> Design preview · all projects and
              transcript content are synthetic examples.
            </span>
            <a href="/">
              Exit preview <ArrowRight size={13} />
            </a>
          </div>
        )}
        <div className="content-shell">
          {page === "library" ? (
            <section className="page-heading">
              <h1>{activeProject?.name ?? "Recordings"}</h1>
              {account?.enabled &&
                activeProject?.role === "owner" &&
                !preview && <ProjectMembers projectId={activeProject.id} />}
            </section>
          ) : (
            <>
              <div className="recording-nav">
                <button className="library-back" onClick={() => goToLibrary()}>
                  <ArrowLeft size={16} /> All recordings
                </button>
                {current && recordings.data && recordings.data.length > 1 && (
                  <ValueSelect
                    label="Select recording"
                    className="switch-recording"
                    value=""
                    onChange={(id) => {
                      if (id) chooseRecording(id)
                    }}
                    items={[
                      { value: "", label: "Switch recording" },
                      ...recordings.data
                        .filter((row) => row.id !== current.id)
                        .map((row) => ({ value: row.id, label: row.title })),
                    ]}
                  />
                )}
              </div>
              {current && (
                <section className="page-heading">
                  <h1>{current.title}</h1>
                  {actions(current, true)}
                </section>
              )}
            </>
          )}
          {eventsDisconnected && (
            <p role="status" className="events-status">
              Live updates disconnected. Reconnecting…
            </p>
          )}
          {projects.isError ? (
            <div className="error-state" role="alert">
              <h2>The workspace API is unavailable.</h2>
              <p>
                Check that the local coordinator is running, then try again.
              </p>
              <Button
                variant="outline"
                onClick={() => cache.invalidateQueries()}
              >
                Try again
              </Button>
              <a href="?preview=1">
                Explore the design preview <ArrowRight size={14} />
              </a>
            </div>
          ) : projects.isLoading ? (
            <div className="loading-state">
              <LoaderCircle className="spin" /> Opening your workspace…
            </div>
          ) : !activeProject ? (
            <div className="first-project">
              <div className="empty-icon">
                <Layers3 size={32} />
              </div>
              <h2>{projectId ? "Project unavailable" : "No projects yet"}</h2>
              <Button onClick={() => setProjectOpen(true)}>
                <Plus size={15} /> Create your first project
              </Button>
              <a href="?preview=1">
                Take a look around first <ArrowRight size={14} />
              </a>
            </div>
          ) : (
            <>
              {recordings.isError && (
                <div role="alert" className="empty-search">
                  Could not load recordings.
                  <Button
                    variant="outline"
                    onClick={() => void recordings.refetch()}
                  >
                    Try again
                  </Button>
                </div>
              )}
              {recordings.isLoading && <p role="status">Loading recordings…</p>}
              {!!recordings.data?.length && (page === "library" || preview) && (
                <div className="library-toolbar">
                  <span className="project-counter">
                    {recordings.data.length}{" "}
                    {recordings.data.length === 1 ? "recording" : "recordings"}
                    {totalReady < recordings.data.length &&
                      ` · ${totalReady} ready`}
                  </span>
                  <div className="search-box">
                    <Search size={16} />
                    <input
                      aria-label="Search project transcripts"
                      placeholder="Search titles or speech"
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                    />
                    <ValueSelect
                      label="Search mode"
                      value={searchMode}
                      onChange={setSearchMode}
                      className="search-mode-select"
                      items={[
                        {
                          value: "hybrid",
                          label:
                            health.data?.search === "keyword"
                              ? "Keywords"
                              : "All matches",
                        },
                        ...(health.data?.search !== "keyword"
                          ? [{ value: "semantic", label: "Meaning" }]
                          : []),
                        { value: "keyword", label: "Exact words" },
                      ]}
                    />
                    {query && (
                      <button
                        aria-label="Clear search"
                        onClick={() => setQuery("")}
                      >
                        <X size={14} />
                      </button>
                    )}
                  </div>
                </div>
              )}
              {debounced.trim() ? (
                <section className="search-results">
                  <div className="section-label">
                    {titleMatches.length > 0
                      ? "Recordings"
                      : "Transcript matches"}
                  </div>
                  {titleMatches.map((row) => (
                    <button
                      className="search-hit"
                      key={row.id}
                      onClick={() => chooseRecording(row.id)}
                    >
                      <AudioLines size={16} />
                      <strong>{row.title}</strong>
                      <ArrowRight size={18} />
                    </button>
                  ))}
                  {titleMatches.length > 0 && (
                    <div className="section-label">Transcript matches</div>
                  )}
                  {hits.isFetching ? (
                    <div className="loading-state">
                      <LoaderCircle className="spin" /> Searching transcripts…
                    </div>
                  ) : hits.isError ? (
                    <p role="alert">
                      {hits.error?.message ?? "Search is unavailable."}
                    </p>
                  ) : hits.data?.length ? (
                    hits.data.map((hit, index) => (
                      <button
                        className="search-hit"
                        key={`${hit.recording_id}-${index}`}
                        onClick={() =>
                          chooseRecording(hit.recording_id, hit.start)
                        }
                      >
                        <span className="time-chip">{stamp(hit.start)}</span>
                        <div>
                          <strong>{hit.title}</strong>
                          <p>{hit.text}</p>
                        </div>
                        <ArrowRight size={18} />
                      </button>
                    ))
                  ) : (
                    <div className="empty-search">
                      <Search size={25} />
                      <h3>No matching passages</h3>
                    </div>
                  )}
                </section>
              ) : page === "library" ? (
                <>
                  <div className="recording-grid">
                    {recordings.data?.map((r) => {
                      const frame = r.artifacts?.find((a) => a.kind === "frame")
                      const created = new Date(r.created * 1000)
                      return (
                        <div className="recording-row" key={r.id}>
                          <button
                            className="recording-card"
                            onClick={() => chooseRecording(r.id)}
                          >
                            <span className="card-preview">
                              {frame ? (
                                <img src={frame.url} alt="" loading="lazy" />
                              ) : r.has_video ? (
                                <FileVideo size={22} />
                              ) : (
                                <AudioLines size={22} />
                              )}
                            </span>
                            <span className="recording-summary">
                              <strong>{r.title}</strong>
                              <span className="recording-metadata">
                                {r.duration != null && (
                                  <span>{stamp(r.duration)}</span>
                                )}
                                <time dateTime={created.toISOString()}>
                                  {created.toLocaleDateString(undefined, {
                                    month: "short",
                                    day: "numeric",
                                    year: "numeric",
                                  })}
                                </time>
                                <span>{size(r.bytes)}</span>
                              </span>
                            </span>
                            {r.status !== "ready" && (
                              <Badge variant="outline">
                                {isBusy(r) && (
                                  <LoaderCircle size={12} className="spin" />
                                )}
                                {r.status === "failed"
                                  ? "Needs attention"
                                  : r.status === "awaiting_upload"
                                    ? "Awaiting upload"
                                    : r.status === "queued"
                                      ? "Queued"
                                      : "Processing"}
                              </Badge>
                            )}
                            <ArrowRight size={16} />
                          </button>
                          {actions(r)}
                        </div>
                      )
                    })}
                  </div>
                  {recordings.isSuccess && !recordings.data.length && (
                    <div className="first-project">
                      <AudioLines size={32} />
                      <h2>No recordings yet</h2>
                      <p>
                        {canEdit
                          ? "Record live or upload an audio or video file to get started."
                          : "Recordings shared with this project will appear here."}
                      </p>
                    </div>
                  )}
                  {canEdit &&
                    !preview &&
                    health.data?.worker_configured === false && (
                      <div className="quiet-note">
                        <CircleHelp size={16} />
                        <span>
                          Uploads will wait safely in the queue until a worker
                          is connected.
                        </span>
                      </div>
                    )}
                </>
              ) : current ? (
                <>
                  {current.status === "ready" && !preview && (
                    <div
                      className="recording-tabs"
                      role="tablist"
                      aria-label="Recording view"
                      onKeyDown={(e) => {
                        if (
                          ["ArrowLeft", "ArrowRight", "Home", "End"].includes(
                            e.key
                          )
                        ) {
                          e.preventDefault()
                          const tabs = Array.from(
                            e.currentTarget.querySelectorAll<HTMLButtonElement>(
                              "[role=tab]"
                            )
                          )
                          const next =
                            e.key === "Home"
                              ? tabs[0]
                              : e.key === "End"
                                ? tabs[1]
                                : tabs.find(
                                    (t) =>
                                      t.getAttribute("aria-selected") !== "true"
                                  )
                          next?.focus()
                          next?.click()
                        }
                      }}
                    >
                      <button
                        role="tab"
                        aria-controls="recording-transcript-view"
                        tabIndex={workspaceView === "transcript" ? 0 : -1}
                        aria-selected={workspaceView === "transcript"}
                        onClick={() => setWorkspaceView("transcript")}
                      >
                        Transcript
                      </button>
                      <button
                        role="tab"
                        aria-controls="recording-reports-view"
                        tabIndex={workspaceView === "reports" ? 0 : -1}
                        aria-selected={workspaceView === "reports"}
                        onClick={() => setWorkspaceView("reports")}
                      >
                        Reports
                      </button>
                    </div>
                  )}
                  {current.status === "ready" && (
                    <div
                      className={`audio-dock ${workspaceView === "reports" && !preview ? "report-audio-dock" : ""}`}
                    >
                      <div className="audio-label">
                        <div className="audio-icon">
                          <AudioLines size={20} />
                        </div>
                        <div>
                          <strong>{current.title}</strong>
                          <span>
                            {preview
                              ? "Example timeline · no audio attached"
                              : current.has_audio === false
                                ? "Video only · no audio track"
                                : audioAsset
                                  ? "Original recording timeline"
                                  : "Audio unavailable"}
                          </span>
                        </div>
                      </div>
                      {current.has_audio === false ? (
                        <p className="audio-no-track" role="status">
                          This video was saved without an audio track or
                          transcript.
                        </p>
                      ) : (
                        <div className="audio-controls">
                          <button
                            aria-label="Back ten seconds"
                            onClick={() => seek(time - 10)}
                          >
                            <SkipBack size={17} />
                          </button>
                          <Button
                            size="icon-sm"
                            className="play-button"
                            disabled={!audioAsset}
                            aria-label={
                              playing ? "Pause recording" : "Play recording"
                            }
                            onClick={() => {
                              if (audio.current) {
                                if (playing) audio.current.pause()
                                else
                                  audio.current
                                    .play()
                                    .catch(() =>
                                      setNotice(
                                        "Audio playback could not start."
                                      )
                                    )
                              }
                            }}
                          >
                            {playing ? <Pause size={16} /> : <Play size={16} />}
                          </Button>
                          <button
                            aria-label="Forward ten seconds"
                            onClick={() => seek(time + 10)}
                          >
                            <SkipForward size={17} />
                          </button>
                          <span>{stamp(time)}</span>
                          <input
                            aria-label="Recording position"
                            type="range"
                            min={0}
                            max={duration || 1}
                            step={0.1}
                            value={Math.min(time, duration)}
                            onChange={(e) => seek(Number(e.target.value))}
                          />
                          <span>{stamp(duration)}</span>
                          <button
                            aria-label="Change playback speed"
                            className="speed-button"
                            onClick={() => {
                              const next = speed >= 2 ? 1 : speed + 0.25
                              setSpeed(next)
                              if (audio.current)
                                audio.current.playbackRate = next
                            }}
                          >
                            {speed}×
                          </button>
                        </div>
                      )}
                      {current.has_audio !== false && audioAsset && (
                        <audio
                          key={current.id}
                          ref={audio}
                          src={audioAsset.url}
                          preload="metadata"
                          onTimeUpdate={(e) =>
                            setTime(e.currentTarget.currentTime)
                          }
                          onPlay={() => setPlaying(true)}
                          onPause={() => setPlaying(false)}
                          onEnded={() => setPlaying(false)}
                          onLoadedMetadata={(e) => {
                            const at = Math.max(
                              0,
                              Math.min(
                                e.currentTarget.duration || duration,
                                pendingSeek.current ?? 0
                              )
                            )
                            e.currentTarget.currentTime = at
                            setTime(at)
                            pendingSeek.current = null
                            e.currentTarget.playbackRate = speed
                          }}
                        />
                      )}
                    </div>
                  )}
                  {current.status === "ready" &&
                  workspaceView === "reports" &&
                  !preview ? (
                    <RecordingReports
                      key={current.id}
                      recording={current}
                      canEdit={canEdit}
                      pauseSource={() => audio.current?.pause()}
                      seek={(at) => {
                        seek(at)
                        const source =
                          document.querySelector<HTMLDetailsElement>(
                            ".report-source"
                          )
                        if (source) {
                          source.open = true
                          if (window.innerWidth < 960)
                            source.scrollIntoView({
                              behavior: "smooth",
                              block: "nearest",
                            })
                        }
                      }}
                      source={
                        <ReportSource
                          recording={current}
                          transcript={transcript.data}
                          time={time}
                          seek={seek}
                          playing={playing}
                          toggle={() => {
                            if (audio.current) {
                              if (playing) audio.current.pause()
                              else {
                                document
                                  .querySelectorAll<HTMLVideoElement>(
                                    ".report-section video"
                                  )
                                  .forEach((video) => video.pause())
                                void audio.current
                                  .play()
                                  .catch(() =>
                                    setNotice("Audio playback could not start.")
                                  )
                              }
                            }
                          }}
                        />
                      }
                    />
                  ) : current.status !== "ready" ? (
                    <div className="processing-state">
                      <div className="empty-icon">
                        {isBusy(current) ? (
                          <LoaderCircle className="spin" size={30} />
                        ) : (
                          <AudioLines size={30} />
                        )}
                      </div>
                      <h2>
                        {current.status === "failed"
                          ? "Processing failed"
                          : current.status === "awaiting_upload"
                            ? "Waiting for the source file."
                            : current.status === "running"
                              ? "Processing recording"
                              : "Recording queued"}
                      </h2>
                      <p>
                        {current.error ??
                          current.job?.stage ??
                          "Waiting for upload"}
                      </p>
                      {isBusy(current) && (
                        <>
                          <progress
                            aria-label="Recording processing progress"
                            max={1}
                            value={current.job?.progress ?? 0}
                          />
                          <TranscriptionProgress job={current.job} />
                        </>
                      )}
                      {current.status === "failed" && (
                        <>
                          {current.transcription_provider === "openai" && (
                            <p>
                              Retrying sends unfinished audio to OpenAI. A
                              previous attempt may already have been billed.
                            </p>
                          )}
                          <Button
                            className="retry-recording"
                            disabled={retryRecording.isPending || !canEdit}
                            onClick={() => retryRecording.mutate(current)}
                          >
                            {retryRecording.isPending
                              ? "Queuing…"
                              : current.transcription_provider === "openai"
                                ? "Retry with OpenAI"
                                : "Retry recording"}
                          </Button>
                        </>
                      )}
                      {retryRecording.isError && (
                        <p role="alert">{retryRecording.error.message}</p>
                      )}
                    </div>
                  ) : (
                    <div
                      className={`recording-workspace ${hasFrames ? "" : "audio-only"}`}
                      id="recording-transcript-view"
                      role="tabpanel"
                    >
                      <section
                        className="transcript-panel"
                        aria-label="Transcript"
                      >
                        <div className="transcript-tools">
                          {canEdit && !!segments.length && (
                            <Corrections
                              key={current.id}
                              recordingId={current.id}
                              segments={segments}
                              time={time}
                            />
                          )}
                          {!preview && !!segments.length && (
                            <SpeakerReview
                              key={current.id}
                              recording={current}
                              state={speakers.data}
                              canEdit={canEdit}
                              time={time}
                              seek={seek}
                              filter={speakerFilter}
                              setFilter={setSpeakerFilter}
                              health={health.data}
                            />
                          )}
                        </div>
                        <div className="transcript-scroll">
                          {transcript.isLoading ? (
                            <div className="loading-state">
                              Loading transcript…
                            </div>
                          ) : transcript.isError ? (
                            <p role="alert">
                              The transcript could not be loaded.
                            </p>
                          ) : segments.length ? (
                            visibleSegments.map((s) => (
                              <button
                                key={`${s.id}-${s.start}`}
                                className={`passage ${activeSegment === s ? "is-current" : ""}`}
                                onClick={() => seek(s.start)}
                              >
                                <span
                                  className="passage-time"
                                  title={
                                    s.estimated
                                      ? "Estimated time within this passage"
                                      : undefined
                                  }
                                >
                                  {s.estimated && (
                                    <span aria-label="Estimated time">≈</span>
                                  )}
                                  {stamp(s.start)}
                                </span>
                                <span>
                                  {!preview && speakers.data?.model && (
                                    <small className="speaker-badge">
                                      {speakerLabel(s.id)}
                                    </small>
                                  )}
                                  {s.text}
                                </span>
                                {activeSegment === s && (
                                  <span className="passage-marker" />
                                )}
                              </button>
                            ))
                          ) : (
                            <div className="empty-search">
                              <p>
                                {current.has_audio === false
                                  ? "This video has no audio track. No transcript was generated."
                                  : "No speech was detected in this recording."}
                              </p>
                            </div>
                          )}
                        </div>
                        {!!segments.length && !visibleSegments.length && (
                          <p>No passages match this speaker.</p>
                        )}
                      </section>
                      <section
                        className="reference-panel"
                        aria-label="Visual reference"
                      >
                        {hasFrames && (
                          <>
                            <div className="panel-heading">
                              <div>
                                <FileVideo size={17} />
                                <h2>Visual reference</h2>
                              </div>
                              <span className="time-chip">
                                {stamp(nearest?.time ?? time)}
                              </span>
                            </div>
                            <div className="visual-stage">
                              {nearest ? (
                                <img
                                  src={nearest.url}
                                  alt={`Retained frame at ${stamp(nearest.time ?? 0)}`}
                                />
                              ) : (
                                <ExampleVisual />
                              )}
                            </div>
                            <div className="reference-caption">
                              <span>
                                <span className="reference-dot" />
                                {preview
                                  ? "Example visual reference"
                                  : nearest
                                    ? "Nearest retained frame"
                                    : "Audio recording"}
                              </span>
                              <span>
                                {nearest
                                  ? `${Math.abs((nearest.time ?? 0) - time).toFixed(1)}s from playhead`
                                  : "Source timeline"}
                              </span>
                            </div>
                            <div className="frame-strip">
                              {frames.length ? (
                                frames.slice(0, frameLimit).map((f) => (
                                  <button
                                    key={f.name}
                                    onClick={() => seek(f.time ?? 0)}
                                    aria-label={`Go to frame at ${stamp(f.time ?? 0)}`}
                                  >
                                    <img src={f.url} alt="" loading="lazy" />
                                    <span>{stamp(f.time ?? 0)}</span>
                                  </button>
                                ))
                              ) : preview ? (
                                <PreviewFrames time={time} onSeek={seek} />
                              ) : (
                                <p>No frames</p>
                              )}
                            </div>
                            {frames.length > frameLimit && (
                              <Button
                                size="sm"
                                variant="ghost"
                                onClick={() => setFrameLimit(frameLimit + 20)}
                              >
                                More frames
                              </Button>
                            )}
                          </>
                        )}
                        {!preview && (
                          <div className="visual-tool-actions">
                            <Button
                              size="sm"
                              variant="outline"
                              hidden={!hasFrames && !current.has_video}
                              onClick={() => setVisualTool("evidence")}
                            >
                              Visual tools
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => setVisualTool("marks")}
                            >
                              Timeline marks
                            </Button>
                          </div>
                        )}
                        <Dialog
                          open={visualTool !== null}
                          onOpenChange={(open) => {
                            if (!open) setVisualTool(null)
                          }}
                        >
                          <DialogContent
                            className="visual-tools-dialog"
                            aria-describedby={undefined}
                          >
                            <DialogHeader>
                              <DialogTitle>
                                {visualTool === "marks"
                                  ? "Timeline marks"
                                  : "Visual tools"}
                              </DialogTitle>
                            </DialogHeader>
                            <div className="tool-playback">
                              <Button
                                size="sm"
                                variant="outline"
                                disabled={!audioAsset}
                                aria-label={
                                  playing ? "Pause recording" : "Play recording"
                                }
                                onClick={() => {
                                  if (audio.current) {
                                    if (playing) audio.current.pause()
                                    else
                                      void audio.current
                                        .play()
                                        .catch(() =>
                                          setNotice(
                                            "Audio playback could not start."
                                          )
                                        )
                                  }
                                }}
                              >
                                {playing ? "Pause" : "Play"}
                              </Button>
                              <input
                                aria-label="Recording position"
                                type="range"
                                min={0}
                                max={duration}
                                step={0.1}
                                value={time}
                                onChange={(event) =>
                                  seek(Number(event.target.value))
                                }
                              />
                              <span>{stamp(time)}</span>
                              <Button
                                size="sm"
                                variant="ghost"
                                aria-label="Change playback speed"
                                onClick={() => {
                                  const next = speed >= 2 ? 1 : speed + 0.25
                                  setSpeed(next)
                                  if (audio.current)
                                    audio.current.playbackRate = next
                                }}
                              >
                                {speed}×
                              </Button>
                            </div>
                            {visualTool === "evidence" && (
                              <VisualEvidence
                                key={current.id}
                                recording={current}
                                canEdit={canEdit}
                                time={time}
                                playing={playing}
                                speed={speed}
                                seek={seek}
                              />
                            )}
                            {visualTool === "marks" && (
                              <VisualMarks
                                key={current.id}
                                recordingId={current.id}
                                projectId={current.project_id}
                                time={time}
                                duration={duration}
                                canEdit={canEdit}
                                seek={seek}
                              />
                            )}
                          </DialogContent>
                        </Dialog>
                      </section>
                    </div>
                  )}
                </>
              ) : null}
            </>
          )}
        </div>
      </main>
      {deleting && (
        <DeleteRecording
          recording={deleting}
          close={() => setDeleting(undefined)}
          onDeleted={() => {
            setDeleting(undefined)
            goToLibrary(deleting.project_id)
            setNotice("Recording deleted.")
          }}
        />
      )}
      {moving && (
        <MoveRecording
          recording={moving}
          projects={projects.data ?? []}
          close={() => setMoving(undefined)}
          onMoved={(moved) => {
            setProjectId(moved.project_id)
            chooseRecording(moved.id)
            history.replaceState(
              null,
              "",
              "?" +
                new URLSearchParams({
                  project: moved.project_id,
                  recording: moved.id,
                })
            )
            setNotice(
              "Recording moved to " +
                projects.data?.find((p) => p.id === moved.project_id)?.name
            )
          }}
        />
      )}
      <Dialog
        open={!!renaming}
        onOpenChange={(open) => {
          if (!open && !renameRecording.isPending) setRenaming(undefined)
        }}
      >
        <DialogContent aria-describedby={undefined}>
          <DialogHeader>
            <DialogTitle>Rename recording</DialogTitle>
          </DialogHeader>
          <form
            className="rename-form"
            onSubmit={(event) => {
              event.preventDefault()
              if (title.trim()) renameRecording.mutate()
            }}
          >
            <label>
              Recording name
              <Input
                autoFocus
                maxLength={150}
                value={title}
                onChange={(event) => setTitle(event.target.value)}
              />
            </label>
            <Button
              disabled={!title.trim() || renameRecording.isPending}
              type="submit"
            >
              {renameRecording.isPending ? "Saving…" : "Save name"}
            </Button>
            {renameRecording.isError && (
              <p role="alert">{renameRecording.error.message}</p>
            )}
          </form>
        </DialogContent>
      </Dialog>
      <Dialog open={projectOpen} onOpenChange={setProjectOpen}>
        <DialogContent aria-describedby={undefined}>
          <DialogHeader>
            <DialogTitle>Create project</DialogTitle>
          </DialogHeader>
          <form
            className="dialog-form"
            onSubmit={(e) => {
              e.preventDefault()
              createProject.mutate()
            }}
          >
            <label htmlFor="project-name">Project name</label>
            <Input
              id="project-name"
              autoFocus
              maxLength={100}
              placeholder="e.g. Product walkthroughs"
              value={projectName}
              onChange={(e) => setProjectName(e.target.value)}
              required
            />
            {createProject.error && (
              <p className="form-error" role="alert">
                {createProject.error.message}
              </p>
            )}
            <Button
              type="submit"
              disabled={
                createProject.isPending || !projectName.trim() || preview
              }
            >
              {createProject.isPending ? (
                <LoaderCircle className="spin" />
              ) : (
                <Plus size={15} />
              )}{" "}
              Create project
            </Button>
          </form>
        </DialogContent>
      </Dialog>
      {activeProject && (
        <UploadDialog
          open={uploadOpen}
          onOpenChange={setUploadOpen}
          source="file"
          project={activeProject}
          maxUploadBytes={health.data?.max_upload_bytes}
          transcriptionApiAvailable={health.data?.transcription_api_available}
          diarizationAvailable={health.data?.diarization_available}
          onComplete={(r) => {
            chooseRecording(r.id)
            setUploadOpen(false)
          }}
        />
      )}
      {((projectId && projects.isSuccess && !activeProject) ||
        (recordingId && recordings.isSuccess && !current)) && (
        <p role="alert">Recording link is unavailable.</p>
      )}
      {notice && (
        <div className="notice" role="status">
          {notice}
          <button aria-label="Dismiss message" onClick={() => setNotice("")}>
            <X size={14} />
          </button>
        </div>
      )}
    </div>
  )
}

function PreviewFrames({
  time,
  onSeek,
}: {
  time: number
  onSeek: (at: number) => void
}) {
  return [0, 30, 60, 90, 120].map((at) => (
    <button
      key={at}
      className={Math.abs(at - time) < 16 ? "selected-frame" : ""}
      onClick={() => onSeek(at)}
      aria-label={`Go to example frame at ${stamp(at)}`}
    >
      <div className="mini-frame">
        <span />
        <span />
        <span />
      </div>
      <span>{stamp(at)}</span>
    </button>
  ))
}

function ExampleVisual() {
  return (
    <div
      className="example-visual"
      aria-label="Synthetic example of a workspace invitation screen"
    >
      <div className="example-browser">
        <span />
        <span />
        <span />
        <small>workspace / invitations</small>
      </div>
      <div className="example-app">
        <aside>
          <span className="tiny-brand">a</span>
          <i />
          <i />
          <i />
          <i />
        </aside>
        <div className="example-form">
          <h3>
            A good place
            <br />
            to start.
          </h3>
          <p>Invite someone into the conversation.</p>
          <div className="fake-input">
            colleague@example.com <span>Reviewer⌄</span>
          </div>
          <div className="fake-invite">
            Send invitation <ArrowRight size={11} />
          </div>
          <div className="example-person">
            <span>JD</span>
            <div>
              Jordan Davis<small>Can view projects and recordings</small>
            </div>
            <Check size={12} />
          </div>
        </div>
      </div>
    </div>
  )
}

export default App
