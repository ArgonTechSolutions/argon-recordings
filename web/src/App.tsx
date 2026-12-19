import { LanguageSelect } from "@/components/language-select"
import { useTranslation } from "@/lib/i18n"
import {
  AccountControls,
  ProjectMembers,
  useAccountSession,
} from "@/components/accounts"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  ArrowDownToLine,
  ArrowLeft,
  ArrowRight,
  AudioLines,
  Check,
  ChevronRight,
  CircleHelp,
  FileVideo,
  Folder,
  Layers3,
  LoaderCircle,
  Menu,
  Pencil,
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
  const t = useTranslation()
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
    () => !preview && new URLSearchParams(location.search).get("capture") === "live"
  )
  useEffect(() => {
    if (!mobileMenu) return
    const close = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMobileMenu(false)
    }
    document.addEventListener("keydown", close)
    return () => document.removeEventListener("keydown", close)
  }, [mobileMenu])
  const [renameOpen, setRenameOpen] = useState(false)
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
    enabled: current?.status === "ready",
    queryFn: () =>
      request<Transcript>(`/api/recordings/${current!.id}/transcript`),
  })
  const speakers = useQuery({
    queryKey: ["speakers", current?.id],
    enabled: !preview && current?.status === "ready",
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
      setProjectId(p.id)
      setProjectOpen(false)
      setProjectName("")
      setPage("library")
    },
  })
  const renameRecording = useMutation({
    mutationFn: () =>
      request<Recording>(`/api/recordings/${current!.id}`, {
        method: "PATCH",
        body: JSON.stringify({ title: title.trim() }),
      }),
    onSuccess: () => {
      setRenameOpen(false)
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
    () => navigationPassages(transcript.data?.segments ?? [], current?.transcription_provider === "openai"),
    [transcript.data, current?.transcription_provider]
  )
  const speakerPassages = new Map(
    speakers.data?.passages.map((p) => [p.segment_id, p])
  )
  const speakerLabel = (segmentId: string) => {
    const passage = speakerPassages.get(segmentId)
    if (!passage) return t("Speaker data not loaded")
    const labels = passage.speaker_ids.map(
      (id) =>
        speakers.data?.speakers.find((n) => n.id === id)?.label ?? t("Unknown")
    )
    if (passage.has_unknown) labels.push(t("Unknown"))
    return labels.join(" / ") || t("Unknown")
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
  const activeSegment = passages.find(
    (s) => time >= s.start && time < s.end
  )
  const chooseRecording = (id: string, at = 0) => {
    if (current?.id !== id) {
      audio.current?.pause()
      setPlaying(false)
    }
    setRecordingId(id)
    setPage("workspace")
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

  if (liveCaptureOpen && projects.isLoading)
    return <main className="loading-state">{t("Opening recorder…")}</main>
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
    return <UploadDialog
      open source="live" project={activeProject}
      onOpenChange={value => { if (!value) leave() }}
      onComplete={leave}
      maxUploadBytes={health.data?.max_upload_bytes}
      transcriptionApiAvailable={health.data?.transcription_api_available}
      diarizationAvailable={health.data?.diarization_available}
    />
  }

  return (
    <div className="app-shell">
      <aside
        id="app-navigation"
        className={`sidebar ${mobileMenu ? "is-open" : ""}`}
      >
        <button
          className="sidebar-close"
          aria-label={t("Close navigation")}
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
        <nav aria-label={t("Main navigation")}>
          <button
            className={page === "library" ? "nav-item active" : "nav-item"}
            onClick={() => {
              setPage("library")
              setMobileMenu(false)
            }}
          >
            <Folder size={17} /> {t("Recording library")}
          </button>
          <button
            className={page === "workspace" ? "nav-item active" : "nav-item"}
            disabled={!current}
            onClick={() => {
              setPage("workspace")
              setMobileMenu(false)
            }}
          >
            <AudioLines size={17} /> {t("Recording workspace")}
          </button>
        </nav>
        <div className="section-label">
          {t("Projects")}{" "}
          <button
            aria-label={t("New project")}
            onClick={() => setProjectOpen(true)}
            disabled={preview}
          >
            <Plus size={15} />
          </button>
        </div>
        <nav aria-label={t("Projects")} className="project-nav">
          {projects.data?.map((p) => (
            <button
              key={p.id}
              className={`nav-item ${activeProject?.id === p.id ? "selected-project" : ""}`}
              onClick={() => {
                setProjectId(p.id)
                setRecordingId(undefined)
                setPage("library")
                setQuery("")
                setMobileMenu(false)
              }}
            >
              <span className="project-dot" />
              <span>{p.name}</span>
              <small>{p.recording_count ?? 0}</small>
            </button>
          ))}
        </nav>
        <div className="sidebar-bottom">
          <AccountControls />
          <LanguageSelect />
          <button
            className="theme-toggle"
            onClick={() =>
              setTheme(resolvedTheme === "dark" ? "light" : "dark")
            }
          >
            {resolvedTheme === "dark" ? <Sun size={16} /> : <Moon size={16} />}{" "}
            {resolvedTheme === "dark" ? t("Light appearance") : t("Dark appearance")}
          </button>
          <div className="argon-credit">
            {t("An open-source project by")}{" "}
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
          aria-label={t("Dismiss navigation overlay")}
          onClick={() => setMobileMenu(false)}
        />
      )}
      <main className="main-shell">
        <header className="topbar">
          <div className="breadcrumbs">
            <button
              className="mobile-menu-button"
              aria-label={t("Open navigation")}
              aria-expanded={mobileMenu}
              aria-controls="app-navigation"
              onClick={() => setMobileMenu(true)}
            >
              <Menu size={20} />
            </button>
            <span>{t("Workspace")}</span>
            <ChevronRight size={14} />
            <strong>{activeProject?.name ?? t("Recording library")}</strong>
          </div>
          <div className="top-actions">
            <Button
              size="sm"
              variant="outline"
              className="live-capture-action"
              onClick={() => location.assign("?" + new URLSearchParams({ project: activeProject!.id, capture: "live" }))}
              disabled={!activeProject || preview || !canEdit}
              aria-label={t("Record live")}
            >
              <AudioLines size={14} /> <span>{t("Record live")}</span>
            </Button>
            <Button
              size="sm"
              onClick={() => setUploadOpen(true)}
              disabled={!activeProject || preview || !canEdit}
              aria-label={t("Upload file")}
            >
              <Upload size={14} /> <span>{t("Upload file")}</span>
            </Button>
          </div>
        </header>
        {preview && (
          <div className="preview-banner">
            <span>
              <CircleHelp size={14} /> {t("Design preview · all projects and transcript content are synthetic examples.")}
            </span>
            <a href="/">
              {t("Exit preview")}{" "}<ArrowRight size={13} />
            </a>
          </div>
        )}
        <div className="content-shell">
          {account?.enabled && activeProject?.role === "owner" && !preview && (
            <ProjectMembers projectId={activeProject.id} />
          )}
          <section className="page-heading">
            <div>
              <h1>
                {page === "workspace" && current
                  ? current.title
                  : (activeProject?.name ?? t("Recordings"))}
              </h1>
            </div>
            <span className="project-counter">
              <Folder size={16} />
              {recordings.data?.length ?? 0} {recordings.data?.length === 1 ? t("recording") : t("recordings")} <span> / </span>{" "}
              {totalReady === 1 ? t("1 ready") : <>{totalReady} {t("ready")}</>}
            </span>
          </section>
          {eventsDisconnected && (
            <p role="status" className="events-status">
              {t("Live updates disconnected. Reconnecting…")}
            </p>
          )}
          {projects.isError ? (
            <div className="error-state" role="alert">
              <h2>{t("The workspace API is unavailable.")}</h2>
              <p>
                {t("Check that the local coordinator is running, then try again.")}
              </p>
              <Button
                variant="outline"
                onClick={() => cache.invalidateQueries()}
              >
                {t("Try again")}
              </Button>
              <a href="?preview=1">
                {t("Explore the design preview")}{" "}<ArrowRight size={14} />
              </a>
            </div>
          ) : projects.isLoading ? (
            <div className="loading-state">
              <LoaderCircle className="spin" /> {t("Opening your workspace…")}
            </div>
          ) : !activeProject ? (
            <div className="first-project">
              <div className="empty-icon">
                <Layers3 size={32} />
              </div>
              <h2>{t("No projects yet")}</h2>
              <Button onClick={() => setProjectOpen(true)}>
                <Plus size={15} /> {t("Create your first project")}
              </Button>
              <a href="?preview=1">
                {t("Take a look around first")}{" "}<ArrowRight size={14} />
              </a>
            </div>
          ) : (
            <>
              <div className="library-toolbar">
                <div className="view-tabs">
                  <button
                    className={page === "library" ? "selected" : ""}
                    onClick={() => setPage("library")}
                  >
                    <Folder size={15} /> {t("Library")}
                  </button>
                  <button
                    className={page === "workspace" ? "selected" : ""}
                    disabled={!current}
                    onClick={() => setPage("workspace")}
                  >
                    <AudioLines size={15} /> {t("Transcript workspace")}
                  </button>
                </div>
                <div className="search-box">
                  <Search size={16} />
                  <input
                    aria-label={t("Search project transcripts")}
                    placeholder={t("Search this project…")}
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                  />
                  <ValueSelect
                    label={t("Search mode")}
                    value={searchMode}
                    onChange={setSearchMode}
                    className="search-mode-select"
                    items={[
                      {
                        value: "hybrid",
                        label:
                          health.data?.search === "keyword"
                            ? t("Keywords")
                            : t("All matches"),
                      },
                      ...(health.data?.search !== "keyword"
                        ? [{ value: "semantic", label: t("Meaning") }]
                        : []),
                      { value: "keyword", label: t("Exact words") },
                    ]}
                  />
                  {query && (
                    <button
                      aria-label={t("Clear search")}
                      onClick={() => setQuery("")}
                    >
                      <X size={14} />
                    </button>
                  )}
                </div>
              </div>
              {debounced.trim() ? (
                <section className="search-results">
                  <div className="section-label">
                    {t("Matches")} <span>{hits.data?.length ?? 0} {hits.data?.length === 1 ? t("result") : t("results")}</span>
                  </div>
                  {hits.isFetching ? (
                    <div className="loading-state">
                      <LoaderCircle className="spin" /> {t("Searching transcripts…")}
                    </div>
                  ) : hits.isError ? (
                    <p role="alert">
                      {hits.error?.message ?? t("Search is unavailable.")}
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
                      <h3>{t("No matching passages yet")}</h3>
                    </div>
                  )}
                </section>
              ) : page === "library" ? (
                <>
                  <div className="recording-grid">
                    {recordings.data?.map((r, i) => (
                      <button
                        className="recording-card"
                        key={r.id}
                        onClick={() => chooseRecording(r.id)}
                      >
                        <div className={`card-preview tone-${i % 3}`}>
                          {r.artifacts?.find((a) => a.kind === "frame") ? (
                            <img
                              src={
                                r.artifacts.find((a) => a.kind === "frame")!.url
                              }
                              alt={t("Retained visual reference")}
                              loading="lazy"
                            />
                          ) : (
                            <>
                              {r.has_video === false ? (
                                <AudioLines size={36} strokeWidth={1.2} />
                              ) : (
                                <FileVideo size={36} strokeWidth={1.2} />
                              )}
                              <span>
                                {preview
                                  ? t("Example recording")
                                  : r.status === "ready"
                                    ? t("Audio recording")
                                    : t("Visual references appear after processing")}
                              </span>
                            </>
                          )}
                          <span className="duration-chip">
                            {r.duration ? stamp(r.duration) : "—"}
                          </span>
                        </div>
                        <div className="card-body">
                          <div className="card-meta">
                            <Badge variant="outline">
                              {r.status === "ready" ? (
                                <Check size={11} />
                              ) : isBusy(r) ? (
                                <LoaderCircle size={11} className="spin" />
                              ) : r.has_video === false ? (
                                <AudioLines size={11} />
                              ) : (
                                <FileVideo size={11} />
                              )}
                              {r.status === "ready"
                                ? t("Ready")
                                : r.status === "failed"
                                  ? t("Needs attention")
                                  : r.status === "awaiting_upload"
                                    ? t("Awaiting upload")
                                    : t("Processing queue")}
                            </Badge>
                            <span>{size(r.bytes)}</span>
                          </div>
                          <h3>{r.title}</h3>
                          <div className="card-footer">
                            <span>
                              {r.status === "ready"
                                ? t("Open transcript")
                                : (r.job?.stage ? t.stage(r.job.stage) : t("Awaiting upload"))}
                            </span>
                            <ArrowRight size={16} />
                          </div>
                        </div>
                      </button>
                    ))}
                    <button
                      className="upload-card"
                      onClick={() => setUploadOpen(true)}
                      disabled={preview}
                    >
                      <div className="upload-icon">
                        <Upload size={22} />
                      </div>
                      <h3>{t("Bring another conversation.")}</h3>
                      <p>
                        {t("Upload audio or video, or record with your microphone.")}
                        <br />
                        {t("We’ll help you find your way through it.")}
                      </p>
                      <span>
                        {t("Add recording")} <Plus size={14} />
                      </span>
                    </button>
                  </div>
                  {!preview && !health.data?.worker_configured && (
                    <div className="quiet-note">
                      <CircleHelp size={16} />
                      <span>
                        {t("Uploads will wait safely in the queue until a worker is connected.")}
                      </span>
                    </div>
                  )}
                </>
              ) : current ? (
                <>
                  <div className="workspace-topline">
                    <button onClick={() => setPage("library")}>
                      <ArrowLeft size={15} /> {t("All recordings")}
                    </button>
                    <label>
                      <ValueSelect
                        label={t("Select recording")}
                        value={current.id}
                        onChange={(id) => chooseRecording(id)}
                        className="recording-select"
                        items={
                          recordings.data?.map((r) => ({
                            value: r.id,
                            label: r.title,
                          })) ?? []
                        }
                      />
                    </label>
                    {canEdit && (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={preview}
                        onClick={() => {
                          setTitle(current.title)
                          renameRecording.reset()
                          setRenameOpen(true)
                        }}
                      >
                        <Pencil size={14} /> {t("Rename")}
                      </Button>
                    )}
                    {!preview && activeProject.role === "owner" && !isBusy(current) && (
                      <MoveRecording key={current.id} recording={current} projects={projects.data ?? []}
                        onMoved={moved => {
                          setProjectId(moved.project_id)
                          chooseRecording(moved.id)
                          history.replaceState(null, "", "?" + new URLSearchParams({project:moved.project_id, recording:moved.id}))
                          setNotice(t("Recording moved to ") + projects.data?.find(p => p.id === moved.project_id)?.name)
                        }} />
                    )}
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={!segments.length}
                      onClick={download}
                    >
                      <ArrowDownToLine size={13} /> {t("Download transcript")}
                    </Button>
                  </div>
                  {current.status === "ready" && !preview && (
                    <div
                      className="recording-tabs"
                      role="tablist"
                      aria-label={t("Recording view")}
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
                        {t("Transcript")}
                      </button>
                      <button
                        role="tab"
                        aria-controls="recording-reports-view"
                        tabIndex={workspaceView === "reports" ? 0 : -1}
                        aria-selected={workspaceView === "reports"}
                        onClick={() => setWorkspaceView("reports")}
                      >
                        {t("Reports")}
                      </button>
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
                                    setNotice(t("Audio playback could not start."))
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
                          ? t("Processing failed")
                          : current.status === "awaiting_upload"
                            ? t("Waiting for the source file.")
                            : current.status === "running"
                              ? t("Processing recording")
                              : t("Recording queued")}
                      </h2>
                      <p>
                        {current.error ? t.label(current.error) : current.job?.stage ? t.stage(current.job.stage) : t("Waiting for upload")}
                      </p>
                      {isBusy(current) && (
                        <>
                          <progress
                            aria-label={t("Recording processing progress")}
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
                              {t("Retrying sends unfinished audio to OpenAI. A previous attempt may already have been billed.")}
                            </p>
                          )}
                          <Button
                            className="retry-recording"
                            disabled={retryRecording.isPending || !canEdit}
                            onClick={() => retryRecording.mutate(current)}
                          >
                            {retryRecording.isPending
                              ? t("Queuing…")
                              : current.transcription_provider === "openai"
                                ? t("Retry with OpenAI")
                                : t("Retry recording")}
                          </Button>
                        </>
                      )}
                      {retryRecording.isError && (
                        <p role="alert">{retryRecording.error.message}</p>
                      )}
                    </div>
                  ) : (
                    <div
                      className={`recording-workspace ${current.has_video === false ? "audio-only" : ""}`}
                      id="recording-transcript-view"
                      role="tabpanel"
                    >
                      <section
                        className="transcript-panel"
                        aria-label={t("Transcript")}
                      >
                        <div className="panel-heading">
                          <div>
                            <AudioLines size={17} />
                            <h2>{t("Transcript")}</h2>
                            <span>{passages.length} {passages.length === 1 ? t("passage") : t("passages")}</span>
                          </div>
                          <Badge variant="outline">
                            {current.language === "auto"
                              ? t("Detected language")
                              : current.language === "es"
                                ? t("Spanish")
                                : t("English")}
                          </Badge>
                        </div>
                        {canEdit && (
                          <Corrections
                            key={current.id}
                            recordingId={current.id}
                            segments={segments}
                            time={time}
                          />
                        )}
                        {!preview && (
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
                        <div className="transcript-scroll">
                          {transcript.isLoading ? (
                            <div className="loading-state">
                              {t("Loading transcript…")}
                            </div>
                          ) : transcript.isError ? (
                            <p role="alert">
                              {t("The transcript could not be loaded.")}
                            </p>
                          ) : segments.length ? (
                            visibleSegments.map((s) => (
                              <button
                                key={`${s.id}-${s.start}`}
                                className={`passage ${activeSegment === s ? "is-current" : ""}`}
                                onClick={() => seek(s.start)}
                              >
                                <span className="passage-time" title={s.estimated ? t("Estimated time within this passage") : undefined}>
                                  {s.estimated && <span aria-label={t("Estimated time")}>≈</span>}{stamp(s.start)}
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
                                  ? t("This video has no audio track. No transcript was generated.")
                                  : t("No speech was detected in this recording.")}
                              </p>
                            </div>
                          )}
                        </div>
                        {!!segments.length && !visibleSegments.length && (
                          <p>{t("No passages match this speaker.")}</p>
                        )}
                      </section>
                      <section
                        className="reference-panel"
                        aria-label={t("Visual reference")}
                      >
                        <div className="panel-heading">
                          <div>
                            <FileVideo size={17} />
                            <h2>{t("Visual reference")}</h2>
                          </div>
                          <span className="time-chip">
                            {stamp(nearest?.time ?? time)}
                          </span>
                        </div>
                        <div className="visual-stage">
                          {nearest ? (
                            <img
                              src={nearest.url}
                              alt={t("Retained frame at {stamp}", {stamp: stamp(nearest.time ?? 0)})}
                            />
                          ) : preview ? (
                            <ExampleVisual />
                          ) : (
                            <div className="no-visual">
                              <AudioLines size={34} strokeWidth={1} />
                              <h3>{t("Listen to the details.")}</h3>
                              <p>
                                {t("This recording has no retained visual frames.")}
                              </p>
                            </div>
                          )}
                        </div>
                        <div className="reference-caption">
                          <span>
                            <span className="reference-dot" />
                            {preview
                              ? t("Example visual reference")
                              : nearest
                                ? t("Nearest retained frame")
                                : t("Audio recording")}
                          </span>
                          <span>
                            {nearest
                              ? t("{value}s from playhead", {value: Math.abs((nearest.time ?? 0) - time).toFixed(1)})
                              : t("Source timeline")}
                          </span>
                        </div>
                        <div className="frame-strip">
                          {frames.length ? (
                            frames.slice(0, frameLimit).map((f) => (
                              <button
                                key={f.name}
                                onClick={() => seek(f.time ?? 0)}
                                aria-label={t("Go to frame at {stamp}", {stamp: stamp(f.time ?? 0)})}
                              >
                                <img src={f.url} alt="" loading="lazy" />
                                <span>{stamp(f.time ?? 0)}</span>
                              </button>
                            ))
                          ) : preview ? (
                            <PreviewFrames time={time} onSeek={seek} />
                          ) : (
                            <p>{t("No frames")}</p>
                          )}
                        </div>
                        {frames.length > frameLimit && (
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => setFrameLimit(frameLimit + 20)}
                          >
                            {t("More frames")}
                          </Button>
                        )}
                        {!preview && (
                          <div className="visual-tool-actions">
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() => setVisualTool("evidence")}
                            >
                              {t("Visual tools")}
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => setVisualTool("marks")}
                            >
                              {t("Timeline marks")}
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
                                  ? t("Timeline marks")
                                  : t("Visual tools")}
                              </DialogTitle>
                            </DialogHeader>
                            <div className="tool-playback">
                              <Button
                                size="sm"
                                variant="outline"
                                disabled={!audioAsset}
                                aria-label={
                                  playing ? t("Pause recording") : t("Play recording")
                                }
                                onClick={() => {
                                  if (audio.current) {
                                    if (playing) audio.current.pause()
                                    else
                                      void audio.current
                                        .play()
                                        .catch(() =>
                                          setNotice(
                                            t("Audio playback could not start.")
                                          )
                                        )
                                  }
                                }}
                              >
                                {playing ? t("Pause") : t("Play")}
                              </Button>
                              <input
                                aria-label={t("Recording position")}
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
                                aria-label={t("Change playback speed")}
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
                              ? t("Example timeline · no audio attached")
                              : current.has_audio === false
                                ? t("Video only · no audio track")
                                : audioAsset
                                  ? t("Original recording timeline")
                                  : t("Audio unavailable")}
                          </span>
                        </div>
                      </div>
                      {current.has_audio === false ? (
                        <p className="audio-no-track" role="status">
                          {t("This video was saved without an audio track or transcript.")}
                        </p>
                      ) : (
                        <div className="audio-controls">
                          <button
                            aria-label={t("Back ten seconds")}
                            onClick={() => seek(time - 10)}
                          >
                            <SkipBack size={17} />
                          </button>
                          <Button
                            size="icon-sm"
                            className="play-button"
                            disabled={!audioAsset}
                            aria-label={
                              playing ? t("Pause recording") : t("Play recording")
                            }
                            onClick={() => {
                              if (audio.current) {
                                if (playing) audio.current.pause()
                                else
                                  audio.current
                                    .play()
                                    .catch(() =>
                                      setNotice(
                                        t("Audio playback could not start.")
                                      )
                                    )
                              }
                            }}
                          >
                            {playing ? <Pause size={16} /> : <Play size={16} />}
                          </Button>
                          <button
                            aria-label={t("Forward ten seconds")}
                            onClick={() => seek(time + 10)}
                          >
                            <SkipForward size={17} />
                          </button>
                          <span>{stamp(time)}</span>
                          <input
                            aria-label={t("Recording position")}
                            type="range"
                            min={0}
                            max={duration || 1}
                            step={0.1}
                            value={Math.min(time, duration)}
                            onChange={(e) => seek(Number(e.target.value))}
                          />
                          <span>{stamp(duration)}</span>
                          <button
                            aria-label={t("Change playback speed")}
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
                </>
              ) : null}
            </>
          )}
        </div>
      </main>
      <Dialog open={renameOpen} onOpenChange={setRenameOpen}>
        <DialogContent aria-describedby={undefined}>
          <DialogHeader>
            <DialogTitle>{t("Rename recording")}</DialogTitle>
          </DialogHeader>
          <form
            className="rename-form"
            onSubmit={(event) => {
              event.preventDefault()
              if (title.trim()) renameRecording.mutate()
            }}
          >
            <label>
              {t("Recording name")}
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
              {renameRecording.isPending ? t("Saving…") : t("Save name")}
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
            <DialogTitle>{t("Create project")}</DialogTitle>
          </DialogHeader>
          <form
            className="dialog-form"
            onSubmit={(e) => {
              e.preventDefault()
              createProject.mutate()
            }}
          >
            <label htmlFor="project-name">{t("Project name")}</label>
            <Input
              id="project-name"
              autoFocus
              maxLength={100}
              placeholder={t("e.g. Product walkthroughs")}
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
              {t("Create project")}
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
        <p role="alert">{t("Recording link is unavailable.")}</p>
      )}
      {notice && (
        <div className="notice" role="status">
          {notice}
          <button aria-label={t("Dismiss message")} onClick={() => setNotice("")}>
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
  const t = useTranslation()
  return [0, 30, 60, 90, 120].map((at) => (
    <button
      key={at}
      className={Math.abs(at - time) < 16 ? "selected-frame" : ""}
      onClick={() => onSeek(at)}
      aria-label={t("Go to example frame at {stamp}", { stamp: stamp(at) })}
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
  const t = useTranslation()
  return (
    <div
      className="example-visual"
      aria-label={t("Synthetic example of a workspace invitation screen")}
    >
      <div className="example-browser">
        <span />
        <span />
        <span />
        <small>{t("workspace / invitations")}</small>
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
            {t("A good place")}
            <br />
            {t("to start.")}
          </h3>
          <p>{t("Invite someone into the conversation.")}</p>
          <div className="fake-input">
            {t("colleague@example.com")}{" "}<span>{t("Reviewer⌄")}</span>
          </div>
          <div className="fake-invite">
            {t("Send invitation")}{" "}<ArrowRight size={11} />
          </div>
          <div className="example-person">
            <span>JD</span>
            <div>
              Jordan Davis<small>{t("Can view projects and recordings")}</small>
            </div>
            <Check size={12} />
          </div>
        </div>
      </div>
    </div>
  )
}

export default App
