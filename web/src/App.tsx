import { OfflineQueue, useOfflineQueue } from "@/components/offline-queue"
import { LoadingState } from "@/components/loading-state"
import { LanguageSelect } from "@/components/language-select"
import { useTranslation } from "@/lib/i18n"
import {
  AccountControls,
  ProjectMembers,
  useAccountSession,
} from "@/components/accounts"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useIsMutating, useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  ArrowLeft,
  ArrowRight,
  AudioLines,
  MessageCircle,
  Check,
  ChevronRight,
  CircleHelp,
  Clock,
  FileText,
  FileVideo,
  TextQuote,
  Folder,
  HardDrive,
  Layers3,
  LoaderCircle,
  Menu,
  Mic,
  Moon,
  Pause,
  Play,
  Plus,
  Search,
  RotateCcw,
  RotateCw,
  SlidersHorizontal,
  Sun,
  Upload,
  X,
} from "lucide-react"
import { useProjectEvents } from "@/lib/use-project-events"
import { navigationPassages } from "@/lib/transcript-navigation"
import { TranscriptionProgress } from "@/components/transcription-progress"
import { VisualMarks } from "@/components/visual-marks"
import { VisualEvidence } from "@/components/visual-evidence"
import { readRecordingRoute, writeRecordingRoute, type RecordingView } from "@/lib/recording-route"
import { RecordingQuestions } from "@/components/recording-questions"
import { RecordingReports, reportListQuery } from "@/components/recording-reports"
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
  RemoveRecordingSource,
  RecordingActions,
} from "@/components/recording-actions"
import { LibrarySearch } from "@/components/library-search"
import { AccountStorage } from "@/components/account-storage"
import { MoveRecording } from "@/components/move-recording"
import { UploadDialog } from "@/components/upload-recording"
import { Corrections } from "@/components/corrections"
import { ValueSelect } from "@/components/value-select"
import "./workspace.css"
import "./guided-editors.css"
import "./dashboard.css"
import "./feedback.css"
import "./reader.css"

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
  const [sourceLink] = useState(readRecordingRoute)
  const [projectId, setProjectId] = useState<string | undefined>(
    sourceLink.project
  )
  const [recordingId, setRecordingId] = useState<string | undefined>(
    sourceLink.recording
  )
  const [page, setPage] = useState<"library" | "workspace">(
    preview || sourceLink.recording ? "workspace" : "library"
  )
  const [requestedView, setWorkspaceView] = useState<RecordingView>(preview ? "transcript" : sourceLink.view)
  const [reportId, setReportId] = useState(sourceLink.report)
  const [showArchived, setShowArchived] = useState(sourceLink.archived)
  const [visitedReports, setVisitedReports] = useState(sourceLink.view === "reports")
  const [reportSession, setReportSession] = useState(0)
  const [toolsOpen, setToolsOpen] = useState(false)
  const [findText, setFindText] = useState("")
  const [citation, setCitation] = useState<number | null>(null)
  const [citationFrom, setCitationFrom] = useState<RecordingView>("reports")
  const returnPoint = useRef<HTMLElement | null>(null)
  const transcriptPanel = useRef<HTMLDivElement>(null)
  const [mobileMenu, setMobileMenu] = useState(false)
  const [uploadOpen, setUploadOpen] = useState(false)
  const [openingRecorder, setOpeningRecorder] = useState(false)
  useEffect(() => {
    const restore = () => setOpeningRecorder(false)
    window.addEventListener("pageshow", restore)
    return () => window.removeEventListener("pageshow", restore)
  }, [])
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
  const [removingSource, setRemovingSource] = useState<Recording>()
  const cleaning = useIsMutating({ mutationKey:["clean-originals"] }) > 0
  const [storageOpen, setStorageOpen] = useState(false)
  const [title, setTitle] = useState("")
  const [visualTool, setVisualTool] = useState<"evidence" | "marks" | null>(
    null
  )
  const [projectIntent, setProjectIntent] = useState<"create" | "live" | "file" | null>(null)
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
    refetchInterval: preview ? false : (query) => {
      const status = query.state.data
      return status?.workers_online === 0 || status?.preparation_online === false ? 5000 : 15000
    },
  })
  const activeProject = projectId
    ? projects.data?.find((p) => p.id === projectId)
    : projects.data?.[0]
  const allProjects = !preview && !projectId && page === "library"
  const scope = allProjects ? projects.data ?? [] : activeProject ? [activeProject] : []
  const destinations = scope.filter((p) => p.role !== "viewer")
  const canEdit = !scope.length || destinations.length > 0
  const [destinationIntent, setDestinationIntent] = useState<"file" | "live" | null>(null)
  const [projectSearch, setProjectSearch] = useState("")
  const normalizeName = (name: string) => name.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase()
  const searchName = normalizeName(projectSearch.trim())
  const matchingProjects = destinationIntent
    ? (projects.data ?? []).filter((p) => p.role !== "viewer" && normalizeName(p.name).includes(searchName)) : []
  const [returnToAll, setReturnToAll] = useState(() => Boolean(history.state?.allProjects))
  const projectById = new Map(projects.data?.map((p) => [p.id, p]))
  const inferenceOffline = health.isSuccess && !preview &&
    (health.data.workers_online === 0 || health.data.worker_configured === false)
  const offline = health.isSuccess && !preview &&
    (health.data.preparation_online === false ||
      (health.data.preparation_online == null && inferenceOffline))
  const engine = (r: Recording) => {
    switch (r.transcription_provider) {
      case "openai": return "OpenAI"
      case "device": return t("Local")
      case "local": return t("Self-hosted")
      default: return t("Unknown")
    }
  }
  const lists = useQueries({
    queries: scope.map(({ id }) => ({
      queryKey: ["recordings", id],
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        request<Recording[]>(`/api/projects/${id}/recordings`, { signal }),
      refetchOnWindowFocus: scope.length > 1,
      refetchInterval: scope.length > 1
        ? (query: { state: { data?: Recording[] } }) => query.state.data?.some(isBusy) ? 15000 : false
        : false,
    })),
  })
  const recordings = {
    data: lists.length === 1
      ? lists[0].data ?? []
      : lists.flatMap((list) => list.data ?? []).sort((a, b) => b.created - a.created),
    isLoading: lists.some((list) => list.isLoading),
    isError: lists.some((list) => list.isError),
    isSuccess: lists.length > 0 && lists.every((list) => list.isSuccess),
    refetch: () => Promise.all(lists.map((list) => list.refetch())),
  }
  const eventsDisconnected = useProjectEvents(scope.length === 1 ? scope[0].id : undefined)
  const current = recordingId
    ? recordings.data?.find((r) => r.id === recordingId)
    : recordings.data?.[0]
  const offlineRetry = inferenceOffline && current?.status === "failed" && current.transcription_provider === "local"
  const retryQueue = useOfflineQueue(offlineRetry ? current.id : null)
  const waitingForInference = inferenceOffline && current?.transcription_provider === "local" &&
    current.job?.state === "prepared"
  const transcript = useQuery({
    queryKey: ["transcript", current?.id],
    enabled: page === "workspace" && current?.status === "ready",
    queryFn: () =>
      request<Transcript>(`/api/recordings/${current!.id}/transcript`),
  })
  const reportList = useQuery({
    ...reportListQuery(current?.id ?? "", false),
    enabled: !preview && page === "workspace" && current?.status === "ready",
  })
  const canAsk = canEdit && current?.has_audio !== false && !preview
  const workspaceView = requestedView === "questions" && !canAsk ? "transcript" : requestedView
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
  const searches = useQueries({
    queries: scope.map(({ id }) => ({
      queryKey: ["search", id, debounced, searchMode],
      enabled: !!debounced.trim(),
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        request<SearchHit[]>(
          `/api/search?project_id=${id}&q=${encodeURIComponent(debounced)}&mode=${searchMode}`,
          { signal }
        ),
    })),
  })
  const hits = {
    isFetching: searches.some((search) => search.isFetching),
    error: searches.find((search) => search.isError)?.error,
    data: searches.flatMap((search, i) =>
      (search.data ?? []).map((hit) => ({ ...hit, project_id: scope[i].id }))
    ),
  }
  const createProject = useMutation({
    mutationFn: () =>
      request<Project>("/api/projects", {
        method: "POST",
        body: JSON.stringify({ name: projectName }),
      }),
    onSuccess: (p) => {
      cache.setQueryData<Project[]>(["projects"], (rows = []) => [
        p, ...rows.filter(row => row.id !== p.id),
      ])
      void cache.invalidateQueries({ queryKey: ["projects"] })
      if (!liveCaptureOpen) goToLibrary(p.id)
      setDestinationIntent(null)
      setProjectIntent(null)
      if (projectIntent === "live") openRecorder(p.id)
      if (projectIntent === "file") setUploadOpen(true)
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
    onSuccess: (saved) => {
      cache.setQueryData<Recording[]>(["recordings", saved.project_id], rows =>
        rows?.map(row => row.id === saved.id ? { ...row, title: saved.title } : row))
      setRenaming(undefined)
      void cache.invalidateQueries({ queryKey: ["recordings", saved.project_id] })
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
  const usesOpenAI = current?.transcription_provider === "openai"
  const passages = useMemo(
    () => navigationPassages(transcript.data?.segments ?? [], usesOpenAI),
    [transcript.data, usesOpenAI]
  )
  const speakerPassages = useMemo(
    () => new Map(speakers.data?.passages.map((p) => [p.segment_id, p])),
    [speakers.data]
  )
  const speakerLabel = useCallback((segmentId: string) => {
    const passage = speakerPassages.get(segmentId)
    if (!passage) return t("Speaker data not loaded")
    const labels = passage.speaker_ids.map(
      (id) => {
        const label = speakers.data?.speakers.find((n) => n.id === id)?.label
        const number = label?.match(/^Speaker (\d+)$/)?.[1]
        return number ? t("Speaker {number}", { number }) : (label ?? t("Unknown"))
      }
    )
    if (passage.has_unknown) labels.push(t("Unknown"))
    return labels.join(" / ") || t("Unknown")
  }, [speakerPassages, speakers.data, t])
  const filteredPassages =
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
  const term = findText.trim().toLocaleLowerCase()
  const visibleSegments = term
    ? filteredPassages.filter(s => s.text.toLocaleLowerCase().includes(term))
    : filteredPassages
  const activeSegment = passages.find((s) => time >= s.start && time < s.end)
  useEffect(() => {
    const panel = transcriptPanel.current
    const active = panel?.querySelector<HTMLElement>(".is-current")
    if (!panel || !active || workspaceView !== "transcript") return
    const bounds = panel.getBoundingClientRect()
    const row = active.getBoundingClientRect()
    if (row.top < bounds.top || row.bottom > bounds.bottom)
      panel.scrollTop += row.top - bounds.top - Math.max(0, (bounds.height - row.height) / 2)
  }, [activeSegment, workspaceView, speakerFilter, term])

  useEffect(() => {
    if (preview) return
    const restore = () => {
      const route = readRecordingRoute()
      const same = recordingId === route.recording
      if (!same || !route.recording) {
        audio.current?.pause()
        setPlaying(false)
        setVisitedReports(route.view === "reports")
        setFrameLimit(20)
        setToolsOpen(false)
      } else if (audio.current) audio.current.currentTime = route.at
      if (route.view !== "transcript") audio.current?.pause()
      if (route.view === "reports") setVisitedReports(true)
      if (route.report !== reportId) setReportSession(n => n + 1)
      setPage(route.recording ? "workspace" : "library")
      setProjectId(route.project)
      setRecordingId(route.recording)
      setReportId(route.report)
      setShowArchived(route.archived)
      setWorkspaceView(route.view)
      setReturnToAll(Boolean(history.state?.allProjects))
      setTime(route.at)
      pendingSeek.current = route.at
      setSpeakerFilter("all")
      setFindText("")
      setCitation(null)
      setMobileMenu(false)
      setVisualTool(null)
      setQuery("")
      setDebounced("")
      document.querySelectorAll<HTMLVideoElement>(".report-section video").forEach(v => v.pause())
    }
    window.addEventListener("popstate", restore)
    return () => window.removeEventListener("popstate", restore)
  }, [recordingId, reportId])

  const chooseRecording = (id: string, at = 0, fromProject?: string, view: RecordingView = "transcript") => {
    const destination = fromProject ?? activeProject?.id
    if (fromProject && !preview) {
      setReturnToAll(allProjects)
      setProjectId(fromProject)
    }
    if (current?.id !== id) {
      audio.current?.pause()
      setPlaying(false)
    }
    setRecordingId(id)
    setToolsOpen(false)
    if (!preview && destination) {
      writeRecordingRoute(destination, id, at, view, null, false, liveCaptureOpen)
      history.replaceState({allProjects: fromProject ? allProjects : returnToAll}, "")
    }
    setPage("workspace")
    setMobileMenu(false)
    setWorkspaceView(view)
    setVisitedReports(view === "reports")
    setReportId(null)
    setShowArchived(false)
    setCitation(null)
    setFindText("")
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
  const navigateView = (view: RecordingView, at?: number) => {
    if (!current || preview || (view === workspaceView && at === undefined)) return
    writeRecordingRoute(current.project_id, current.id, time, workspaceView, reportId, showArchived, true)
    writeRecordingRoute(current.project_id, current.id, at ?? time, view, reportId, showArchived)
    setWorkspaceView(view)
    if (view !== "reports")
      document.querySelectorAll<HTMLVideoElement>(".report-section video").forEach(v => v.pause())
    if (view !== "transcript") {
      audio.current?.pause()
      if (view === "reports") setVisitedReports(true)
      if (citation !== null && view === citationFrom) {
        requestAnimationFrame(() => {
          const target = returnPoint.current
          if (!target?.isConnected) return
          target.scrollIntoView({block:"center"})
          target.focus({preventScroll:true})
        })
      }
    } else {
      if (at !== undefined) {
        setCitationFrom(workspaceView)
        returnPoint.current = document.activeElement as HTMLElement
        audio.current?.pause()
        setFindText("")
        setSpeakerFilter("all")
        seek(at)
        requestAnimationFrame(() => {
          transcriptPanel.current?.querySelector<HTMLElement>(".is-current")?.focus({preventScroll:true})
        })
      }
    }
    setCitation(at ?? null)
    window.scrollTo(0, 0)
  }
  const openReport = (id: string | null, archived = showArchived, replace = false) => {
    if (!current || readRecordingRoute().recording !== current.id) return
    setReportId(id)
    setShowArchived(archived)
    setCitation(null)
    writeRecordingRoute(current.project_id, current.id, time, workspaceView, id, archived, replace)
    if (workspaceView === "reports") window.scrollTo(0, 0)
  }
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
    setReturnToAll(false)
    setProjectId(id || undefined)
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
  const openRecorder = (id: string) => {
    const url = "?" + new URLSearchParams({ project: id, capture: "live" })
    if (liveCaptureOpen) {
      setProjectId(id)
      history.replaceState(null, "", url)
      return
    }
    setOpeningRecorder(true)
    location.assign(url)
  }
  const start = (intent: "live" | "file", destination?: Project) => {
    if (!scope.length) return setProjectIntent(intent)
    if (!destination && destinations.length > 1) {
      setProjectSearch("")
      return setDestinationIntent(intent)
    }
    const project = destination ?? destinations[0]
    if (!project) return
    setDestinationIntent(null)
    if (intent === "live") return openRecorder(project.id)
    if (allProjects && scope.length > 1) goToLibrary(project.id)
    setUploadOpen(true)
  }
  const actions = (row: Recording, detail = false) => {
    if (preview) return null
    const project = projectById.get(row.project_id) ?? (preview ? activeProject : undefined)
    const owner = project?.role === "owner"
    return (
      <RecordingActions
        recording={row}
        busy={isBusy(row)}
        download={detail && segments.length ? download : undefined}
        rename={
          project && project.role !== "viewer"
            ? () => {
                setTitle(row.title)
                renameRecording.reset()
                setRenaming(row)
              }
            : undefined
        }
        move={owner ? () => setMoving(row) : undefined}
        remove={owner ? () => setDeleting(row) : undefined}
        removeSource={owner && row.status === "ready" && row.source_available
          ? () => setRemovingSource(row)
          : undefined}
      />
    )
  }
  const titleMatches = debounced.trim()
    ? (recordings.data?.filter((row) =>
        row.title.toLowerCase().includes(debounced.trim().toLowerCase())
      ) ?? [])
    : []
  const hasFrames = preview || frames.length > 0
  if (openingRecorder || (liveCaptureOpen && (projects.isLoading || health.isLoading)))
    return <main><LoadingState label={t("Opening recorder…")} /></main>
  const projectDialogs = (
    <>
      <Dialog open={!!destinationIntent && !projectIntent} onOpenChange={(open) => {
        if (!open) setDestinationIntent(null)
      }}>
        <DialogContent className="guided project-setup project-picker" aria-describedby={undefined} initialFocus={false}>
          <DialogHeader>
            <DialogTitle>{t("Choose a project")}</DialogTitle>
            <Input type="search" aria-label={t("Search projects")} placeholder={t("Search projects")}
              value={projectSearch} onChange={(e) => setProjectSearch(e.target.value)} />
          </DialogHeader>
          <div className="guide-body" key={searchName}>
            {matchingProjects.map((project) => (
              <button key={project.id} className="guide-choice"
                onClick={() => destinationIntent && start(destinationIntent, project)}>
                <Folder /> <span>{project.name}</span> <ChevronRight />
              </button>
            ))}
            {!matchingProjects.length && <p role="status">{t("No matching projects")}</p>}
          </div>
          <footer>
            <Button className="guide-primary" onClick={() => {
              setProjectName(projectSearch.trim().slice(0, 100))
              setProjectIntent(destinationIntent)
            }}><Plus /> {t("New project")}</Button>
          </footer>
        </DialogContent>
      </Dialog>
      <Dialog open={!!projectIntent} onOpenChange={(open) => {
        if (!open && !createProject.isPending) {
          setProjectIntent(null)
          setProjectName("")
          createProject.reset()
        }
      }}>
        <DialogContent className="guided project-setup" aria-describedby="project-hint">
          <DialogHeader>
            <DialogTitle>{t("Create project")}</DialogTitle>
          </DialogHeader>
          <form
            id="project-setup"
            className="guide-body"
            onSubmit={(e) => {
              e.preventDefault()
              createProject.mutate()
            }}
          >
            <p id="project-hint">
              {projectIntent === "live" ? t("First, name the project. Then choose what to record.")
                : projectIntent === "file" ? t("First, name the project. Then choose your file.")
                : t("A project keeps related recordings and transcripts together.")}
            </p>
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
          </form>
          <footer>
            <Button variant="outline" disabled={createProject.isPending} onClick={() => {
              setProjectIntent(null)
              setProjectName("")
              createProject.reset()
            }}>{t("Cancel")}</Button>
            <Button type="submit" className="guide-primary" form="project-setup"
              disabled={createProject.isPending || !projectName.trim() || preview}>
              {createProject.isPending ? <LoaderCircle className="spin" /> : <Plus />}
              {t("Create project")}
            </Button>
          </footer>
        </DialogContent>
      </Dialog>
    </>
  )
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
      <>
        {projectDialogs}
        <UploadDialog
          open
          source="live"
          onChooseProject={() => {
            setProjectSearch("")
            setDestinationIntent("live")
          }}
          project={activeProject}
          onOpenChange={(value) => {
            if (!value) leave()
          }}
          onComplete={leave}
          maxUploadBytes={health.data?.max_upload_bytes}
          workerOffline={offline} inferenceOffline={inferenceOffline}
          transcriptionApiAvailable={health.data?.transcription_api_available}
          diarizationAvailable={health.data?.diarization_available}
        />
      </>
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
            <img src="/argon-blanco.png" alt="Argon" width="94" height="26" />
            <span className="brand-subtitle">RECORDINGS</span>
          </span>
        </a>
        {!preview && <LibrarySearch projects={projects.data ?? []}
          openProject={goToLibrary}
          openRecording={hit => {
            chooseRecording(hit.recording_id, hit.start ?? 0, hit.project_id)
          }} />}
        {account?.enabled && !preview && (
          <button className="nav-item" onClick={() => { setMobileMenu(false); setStorageOpen(true) }}>
            <HardDrive size={16} />
            <span>{t("Storage")}</span>
          </button>
        )}
        <div className="section-label">
          {t("Projects")}
        </div>
        <button
          className="new-project"
          aria-label={t("New project")}
          onClick={() => setProjectIntent("create")}
          disabled={preview}
        >
          <Plus size={17} /> {t("New project")}
        </button>
        <nav aria-label={t("Projects")} className="project-nav">
          {!preview && !!projects.data?.length && (
            <button
              className={`nav-item ${allProjects ? "selected-project" : ""}`}
              aria-current={allProjects ? "page" : undefined}
              onClick={() => goToLibrary("")}
            >
              <Layers3 size={17} />
              <span>{t("All projects")}</span>
            </button>
          )}
          {projects.data?.map((p) => (
            <button
              key={p.id}
              aria-current={!allProjects && activeProject?.id === p.id ? "page" : undefined}
              className={`nav-item ${!allProjects && activeProject?.id === p.id ? "selected-project" : ""}`}
              onClick={() => goToLibrary(p.id)}
            >
              <Folder size={17} />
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
      <main className={page === "library" ? "main-shell is-library" : "main-shell is-reader"}>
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
            {page === "library" ? (
              <h1>{t("Recording library")}</h1>
            ) : (
              <>
                <button className="library-back" onClick={() => goToLibrary(returnToAll ? "" : activeProject?.id)}>
                  <ArrowLeft size={16} /> {t("Back to library")}
                </button>
                <span className="reader-project">{activeProject?.name}</span>
              </>
            )}
          </div>
          {page === "workspace" && (
            <div className="recording-nav">
                {current && recordings.data && recordings.data.length > 1 && (
                  <ValueSelect
                    label={t("Select recording")}
                    className="switch-recording"
                    value=""
                    onChange={(id) => {
                      if (id) chooseRecording(id)
                    }}
                    items={[
                      { value: "", label: t("Switch recording") },
                      ...recordings.data
                        .filter((row) => row.id !== current.id)
                        .map((row) => ({ value: row.id, label: row.title })),
                    ]}
                  />
                )}
            </div>
          )}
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
          {page === "library" ? (
            <>
              {activeProject && (
                <section className="page-heading">
                  <div className="project-context">
                    <Folder size={18} />
                    {allProjects ? <h2>{t("All projects")}</h2> : (
                      <>
                        <span>{t("Current project")}</span>
                        <h2>{activeProject.name}</h2>
                      </>
                    )}
                  </div>
                  {!allProjects && account?.enabled && activeProject.role === "owner" &&
                    !preview && <ProjectMembers projectId={activeProject.id} />}
                </section>
              )}
              {projects.isSuccess && (activeProject || !projectId) && (
                <div className="library-start">
                  <button disabled={preview || !canEdit} onClick={() => start("live")}
                    aria-label={t("Record live")}>
                    <Mic />
                    <span><strong>{t("Record live")}</strong>
                      <small>{t("Microphone, camera or screen")}</small>
                    </span>
                    <ChevronRight />
                  </button>
                  <button disabled={preview || !canEdit} onClick={() => start("file")}
                    aria-label={t("Upload file")}>
                    <Upload />
                    <span><strong>{t("Upload file")}</strong>
                      <small>{t("Audio or video from your device")}</small>
                    </span>
                    <ChevronRight />
                  </button>
                </div>
              )}
              {!canEdit && <p className="view-note">{t("You have read-only access to this project.")}</p>}
            </>
          ) : (
            <>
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
            <LoadingState label={t("Opening your workspace…")} />
          ) : !activeProject ? (
            <div className="first-project">
              <h2>{projectId ? t("Project unavailable") : t("No projects yet")}</h2>
              <p>{t("A project keeps related recordings and transcripts together.")}</p>
              <Button variant="outline" onClick={() => setProjectIntent("create")}>
                <Plus size={15} /> {t("Create your first project")}
              </Button>
              <a href="?preview=1">
                {t("Take a look around first")}{" "}<ArrowRight size={14} />
              </a>
            </div>
          ) : (
            <>
              {recordings.isError && (
                <div role="alert" className="empty-search">
                  {t("Could not load recordings.")}
                  <Button
                    variant="outline"
                    onClick={() => void recordings.refetch()}
                  >
                    {t("Try again")}
                  </Button>
                </div>
              )}
              {recordings.isLoading && <LoadingState label={t("Loading recordings…")} rows={recordings.data.length ? 0 : 3} />}
              {!!recordings.data?.length && (page === "library" || preview) && (
                <div className="library-toolbar">
                  <span className="project-counter">
                    {recordings.data.length === 1
                      ? t("1 recording")
                      : t("{count} recordings", { count: recordings.data.length })}
                    {totalReady < recordings.data.length &&
                      (totalReady === 1
                        ? t(" · 1 ready")
                        : t(" · {totalReady} ready", { totalReady }))}
                  </span>
                  <div className="search-box">
                    <Search size={16} />
                    <input
                      aria-label={t("Search project transcripts")}
                      placeholder={t("Search here")}
                      title={t("Search titles or speech")}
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
              )}
              {debounced.trim() ? (
                <section className="search-results">
                  <div className="section-label">
                    {titleMatches.length > 0
                      ? t("Recordings")
                      : t("Transcript matches")}
                  </div>
                  {titleMatches.map((row) => (
                    <button
                      className="search-hit"
                      key={row.id}
                      onClick={() => chooseRecording(row.id, 0, row.project_id)}
                    >
                      <AudioLines size={16} />
                      <strong>{row.title}{allProjects && <small> · {projectById.get(row.project_id)?.name}</small>}</strong>
                      <ArrowRight size={18} />
                    </button>
                  ))}
                  {titleMatches.length > 0 && (
                    <div className="section-label">{t("Transcript matches")}</div>
                  )}
                  {hits.isFetching ? (
                    <div className="loading-state">
                      <LoaderCircle className="spin" /> {t("Searching transcripts…")}
                    </div>
                  ) : hits.error ? (
                    <p role="alert">
                      {hits.error?.message ?? t("Search is unavailable.")}
                    </p>
                  ) : hits.data?.length ? (
                    hits.data.map((hit, index) => (
                      <button
                        className="search-hit"
                        key={`${hit.recording_id}-${index}`}
                        onClick={() =>
                          chooseRecording(hit.recording_id, hit.start, hit.project_id)
                        }
                      >
                        <span className="time-chip">{stamp(hit.start)}</span>
                        <div>
                          <strong>{hit.title}{allProjects && <small> · {projectById.get(hit.project_id)?.name}</small>}</strong>
                          <p>{hit.text}</p>
                        </div>
                        <ArrowRight size={18} />
                      </button>
                    ))
                  ) : (
                    <div className="empty-search">
                      <Search size={25} />
                      <h3>{t("No matching passages")}</h3>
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
                            onClick={() => chooseRecording(r.id, 0, r.project_id)}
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
                                {allProjects && <span className="row-project">
                                  <Folder size={14} /> {projectById.get(r.project_id)?.name}
                                </span>}
                                {r.duration != null && (
                                  <span>{stamp(r.duration)}</span>
                                )}
                                <time dateTime={created.toISOString()}>
                                  {created.toLocaleDateString(t.locale, {
                                    month: "short",
                                    day: "numeric",
                                    year: "numeric",
                                  })}
                                </time>
                                {isBusy(r) && <span>{engine(r)}</span>}
                                <span>{r.status === "ready" && r.source_available === false ? t("Original removed") : size(r.bytes)}</span>
                              </span>
                            </span>
                            {r.status !== "ready" && (
                              <Badge variant="outline">
                                {r.status === "queued" ? (
                                  <Clock size={12} />
                                ) : isBusy(r) && (
                                  <LoaderCircle size={12} className="spin" />
                                )}
                                {r.status === "failed"
                                  ? t("Needs attention")
                                  : r.status === "awaiting_upload"
                                    ? t("Awaiting upload")
                                    : r.status === "queued"
                                      ? t("Queued")
                                      : t("Processing")}
                              </Badge>
                            )}
                            <ArrowRight size={16} />
                          </button>
                          {r.status === "ready" && (
                            <button className="library-reports" aria-label={t("Reports for {title}", { title: r.title })}
                              title={t("Reports")} onClick={() => chooseRecording(r.id, 0, r.project_id, "reports")}>
                              <FileText size={17} /><span>{t("Reports")}</span>
                            </button>
                          )}
                          {actions(r)}
                        </div>
                      )
                    })}
                  </div>
                  {recordings.isSuccess && !recordings.data.length && (
                    <div className="first-project">
                      <AudioLines size={32} />
                      <h2>{t("No recordings yet")}</h2>
                      <p>
                        {canEdit
                          ? t("Record live or upload an audio or video file to get started.")
                          : t("Recordings shared with this project will appear here.")}
                      </p>
                    </div>
                  )}
                  {canEdit && offline && (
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
                          const index = tabs.findIndex(tab => tab.getAttribute("aria-selected") === "true")
                          const delta = e.key === "ArrowLeft" ? -1 : 1
                          const next = e.key === "Home" ? tabs[0] : e.key === "End" ? tabs.at(-1)
                            : tabs[(index + delta + tabs.length) % tabs.length]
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
                        id="transcript-tab"
                        onClick={() => navigateView("transcript")}
                      >
                        <TextQuote size={17} />{t("Transcript")}
                      </button>
                      <button
                        role="tab"
                        aria-controls="recording-reports-view"
                        tabIndex={workspaceView === "reports" ? 0 : -1}
                        aria-selected={workspaceView === "reports"}
                        id="reports-tab"
                        aria-label={t("Reports")}
                        onClick={() => navigateView("reports")}
                      >
                        <FileText size={17} />{t("Reports")}
                        {!!reportList.data?.reports.length && <span className="report-count">{reportList.data.reports.length}</span>}
                      </button>
                      {canAsk && (
                        <button
                          role="tab" id="questions-tab" aria-controls="recording-questions-view"
                          tabIndex={workspaceView === "questions" ? 0 : -1}
                          aria-selected={workspaceView === "questions"}
                          onClick={() => navigateView("questions")}
                        >
                          <MessageCircle size={17} />{t("Ask")}
                        </button>
                      )}
                    </div>
                  )}
                  {current.status === "ready" && (
                    <div
                      className={`audio-dock ${workspaceView !== "transcript" && !preview ? "report-audio-dock" : ""}`}
                    >
                      {current.has_audio !== false && !audioAsset && (
                        <span className="reader-unavailable">{preview ? t("Example timeline · no audio attached") : t("Audio unavailable")}</span>
                      )}
                      {current.has_audio === false ? (
                        <p className="audio-no-track" role="status">
                          {t("This video was saved without an audio track or transcript.")}
                        </p>
                      ) : (
                        <div className="audio-controls">
                          <button
                            className="seek-button seek-back"
                            aria-label={t("Back ten seconds")}
                            onClick={() => seek(time - 10)}
                          >
                            <RotateCcw size={36} strokeWidth={1.5} aria-hidden="true" />
                            <span aria-hidden="true">10</span>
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
                            {playing ? <Pause fill="currentColor" /> : <Play fill="currentColor" />}
                          </Button>
                          <button
                            className="seek-button seek-forward"
                            aria-label={t("Forward ten seconds")}
                            onClick={() => seek(time + 10)}
                          >
                            <RotateCw size={36} strokeWidth={1.5} aria-hidden="true" />
                            <span aria-hidden="true">10</span>
                          </button>
                          <div className="audio-timeline">
                            <span>{stamp(time)}</span>
                            <input
                              aria-label={t("Recording position")}
                              aria-valuetext={stamp(time) + " / " + stamp(duration)}
                              type="range"
                              min={0}
                              max={duration || 1}
                              step={0.1}
                              value={Math.min(time, duration)}
                              onChange={(e) => seek(Number(e.target.value))}
                            />
                            <span>{stamp(duration)}</span>
                          </div>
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
                  {current.status === "ready" && canAsk && (
                    <RecordingQuestions
                      key={[current.id, current.evidence_versions?.transcript, current.evidence_versions?.speakers].join(":")}
                      recordingId={current.id}
                      visible={workspaceView === "questions"}
                      seek={(at) => navigateView("transcript", at)}
                      stamp={stamp}
                    />
                  )}
                  {current.status === "ready" && visitedReports && !preview && (
                    <div hidden={workspaceView !== "reports"}>
                      <RecordingReports
                        key={current.id + ":" + reportSession}
                        recording={current}
                        canEdit={canEdit}
                        visible={workspaceView === "reports"}
                        selected={reportId}
                        showArchived={showArchived}
                        onSelect={openReport}
                        audioRef={audio}
                        speakerName={(id) => speakerPassages.get(id)?.speaker_ids.length ? speakerLabel(id) : ""}
                        pauseSource={() => audio.current?.pause()}
                        seek={(at) => navigateView("transcript", at)}
                      />
                    </div>
                  )}
                  {current.status !== "ready" ? (
                    <div className="processing-state">
                      <div className="empty-icon">
                        {current.status === "queued" ? (
                          <Clock size={30} />
                        ) : isBusy(current) ? (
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
                      {current.status === "queued" ? (
                        <div role="status" className="queue-status">
                          <p>
                            {offline
                              ? t("No processor is online. Preparation will start automatically when one reconnects.")
                              : t("Waiting for a processor to prepare the recording.")}
                          </p>
                          {current.transcription_provider === "openai" && (
                            <p>{t("OpenAI has not received the audio yet. The server needs to prepare it first.")}</p>
                          )}
                        </div>
                      ) : waitingForInference ? (
                        <p role="status">{t("Audio prepared. Waiting for the self-hosted transcription server to reconnect.")}</p>
                      ) : (
                        <p>
                          {current.error ? t.label(current.error) : current.job?.stage ? t.stage(current.job.stage) : t("Waiting for upload")}
                        </p>
                      )}
                      {current.status !== "awaiting_upload" && (
                        <dl className="queue-details">
                          <div><dt>{t("Final transcription")}</dt><dd>{engine(current)}</dd></div>
                          <div><dt>{t("Speaker identification")}</dt>
                            <dd>{current.diarize ? t("Requested") : t("Not requested")}</dd>
                          </div>
                          <div><dt>{t("Created")}</dt><dd>
                            {new Date(current.created * 1000).toLocaleString(t.locale, {
                              dateStyle: "medium", timeStyle: "short",
                            })}
                          </dd></div>
                        </dl>
                      )}
                      {isBusy(current) && current.status !== "queued" && (
                        <>
                          <progress
                            aria-label={t("Recording processing progress")}
                            max={1}
                            value={current.job?.progress ?? 0}
                          />
                          {current.transcription_provider !== "openai" && (
                            <TranscriptionProgress job={current.job} offline={waitingForInference} />
                          )}
                        </>
                      )}
                      {current.status === "failed" && (
                        <>
                          {current.transcription_provider === "openai" && (
                            <p>
                              {t("Retrying sends unfinished audio to OpenAI. A previous attempt may already have been billed.")}
                            </p>
                          )}
                          {offlineRetry && canEdit && (
                            <OfflineQueue {...retryQueue} disabled={retryRecording.isPending} />
                          )}
                          <Button
                            className="retry-recording"
                            aria-busy={retryRecording.isPending} disabled={retryRecording.isPending || !canEdit || (offlineRetry && !retryQueue.checked)}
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
                  ) : workspaceView === "transcript" && (
                    <div
                      className={`recording-workspace ${hasFrames ? "" : "audio-only"}`}
                      id="recording-transcript-view"
                      aria-labelledby={preview ? undefined : "transcript-tab"}
                      role="tabpanel"
                    >
                      <section
                        className="transcript-panel"
                        aria-label={t("Transcript")}
                      >
                        {citation !== null && (
                          <button className="citation-return" onClick={() => navigateView(citationFrom)}>
                            <ArrowLeft size={15} /> {citationFrom === "questions" ? t("Back to questions") : t("Back to report")}
                            <span>{stamp(citation)}</span>
                          </button>
                        )}
                        {!!segments.length && !preview && (
                          <div className="passage-search">
                            <Search size={16} />
                            <input type="search" placeholder={t("Find text")} aria-label={t("Find in transcript")}
                              value={findText} onChange={e => setFindText(e.target.value)} />
                            {term && <span role="status">{visibleSegments.length}</span>}
                            <button type="button" aria-expanded={toolsOpen} aria-controls="transcript-tools"
                              aria-label={t("Transcript tools")} title={t("Transcript tools")}
                              onClick={() => {
                                if (toolsOpen) setSpeakerFilter("all")
                                setToolsOpen(!toolsOpen)
                              }}>
                              <SlidersHorizontal size={17} />
                            </button>
                          </div>
                        )}
                        <div className="transcript-tools" id="transcript-tools" hidden={!preview && !toolsOpen && speakerFilter === "all"}>
                          {canEdit && !!segments.length && (
                            <Corrections
                              key={current.id}
                              recordingId={current.id}
                              language={current.language}
                              speakerName={speakers.data?.model || speakers.data?.overrides.length ? speakerLabel : undefined}
                              openaiAvailable={!!health.data?.transcription_api_available}
                              offline={inferenceOffline}
                              segments={segments}
                              time={time}
                            />
                          )}
                          {!preview && !!segments.length && speakers.isError && (
                            <p role="alert">{speakers.error.message} <Button variant="outline" onClick={() => void speakers.refetch()}>{t("Try again")}</Button></p>
                          )}
                          {!preview && !!segments.length && !speakers.isError && (
                            <SpeakerReview
                              key={current.id}
                              recording={current}
                              segments={segments}
                              state={speakers.data}
                              canEdit={canEdit}
                              time={time}
                              seek={seek}
                              filter={speakerFilter}
                              setFilter={setSpeakerFilter}
                              health={health.data}
                              pausePlayback={() => audio.current?.pause()}
                            />
                          )}
                        </div>
                        <div className="transcript-scroll" ref={transcriptPanel}>
                          {transcript.isLoading ? (
                            <LoadingState label={t("Loading transcript…")} rows={4} />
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
                                <span
                                  className="passage-time"
                                  title={
                                    s.estimated
                                      ? t("Estimated time within this passage")
                                      : undefined
                                  }
                                >
                                  {s.estimated && (
                                    <span aria-label={t("Estimated time")}>≈</span>
                                  )}
                                  {stamp(s.start)}
                                </span>
                                <span>
                                  {!preview && (speakers.data?.model || !!speakers.data?.overrides.length) && (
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
                          <p className="empty-search">{term ? t("No matching passages") : t("No passages match this speaker.")}</p>
                        )}
                      </section>
                      <section
                        className="reference-panel"
                        aria-label={t("Visual reference")}
                      >
                        {hasFrames && (
                          <>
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
                                  alt={t("Retained frame at {stamp}", { stamp: stamp(nearest.time ?? 0) })}
                                />
                              ) : (
                                <ExampleVisual />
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
                                  ? t("{value}s from playhead", { value: Math.abs((nearest.time ?? 0) - time).toFixed(1) })
                                  : t("Source timeline")}
                              </span>
                            </div>
                            <div className="frame-strip">
                              {frames.length ? (
                                frames.slice(0, frameLimit).map((f) => (
                                  <button
                                    key={f.name}
                                    onClick={() => seek(f.time ?? 0)}
                                    aria-label={t("Go to frame at {stamp}", { stamp: stamp(f.time ?? 0) })}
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
            goToLibrary(allProjects ? "" : deleting.project_id)
            setNotice(t("Recording deleted."))
          }}
        />
      )}
      {removingSource && (
        <RemoveRecordingSource
          recording={removingSource}
          close={() => setRemovingSource(undefined)}
          onRemoved={(bytes) => {
            setRemovingSource(undefined)
            setNotice(t("Freed {size} of storage.", { size: size(bytes) }))
          }}
        />
      )}
      <Dialog open={storageOpen} onOpenChange={v => { if(!cleaning) setStorageOpen(v) }}>
        <DialogContent className="storage-dialog" showCloseButton={!cleaning}>
          <AccountStorage onChange={(id, archived) => {
            setStorageOpen(false)
            if (!archived) goToLibrary(id)
            else if (projectId === id || current?.project_id === id) goToLibrary("")
          }} />
        </DialogContent>
      </Dialog>
      {moving && (
        <MoveRecording
          recording={moving}
          projects={projects.data ?? []}
          close={() => setMoving(undefined)}
          onMoved={(moved) => {
            chooseRecording(moved.id, 0, moved.project_id)
            setNotice(
              t("Recording moved to ") +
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
              aria-busy={renameRecording.isPending} disabled={!title.trim() || renameRecording.isPending}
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
      {projectDialogs}
      {activeProject && (
        <UploadDialog
          open={uploadOpen}
          onOpenChange={setUploadOpen}
          source="file"
          project={activeProject}
          maxUploadBytes={health.data?.max_upload_bytes}
          workerOffline={offline} inferenceOffline={inferenceOffline}
          transcriptionApiAvailable={health.data?.transcription_api_available}
          diarizationAvailable={health.data?.diarization_available}
          onComplete={(r) => {
            chooseRecording(r.id, 0, r.project_id)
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
