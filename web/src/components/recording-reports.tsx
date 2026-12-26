import { LoadingState } from "@/components/loading-state"
import { useTranslation, type Message } from "@/lib/i18n"
import { useEffect, useRef, useState, type ReactNode } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  Check,
  FileText,
  LoaderCircle,
  MessageSquare,
  Plus,
  RotateCcw,
  Sparkles,
  X,
} from "lucide-react"
import { CommentMargin, SelectionComment } from "@/components/report-margin"
import { ReportBlocks } from "@/components/report-blocks"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { ValueSelect } from "@/components/value-select"
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { request, type Recording, type Transcript } from "@/lib/api"
import type { components } from "@/lib/schema"

type Reports = components["schemas"]["ReportsList"]
type Detail = components["schemas"]["ReportDetail"]
type Generation = components["schemas"]["GenerationState"]
type Job = components["schemas"]["GenerationJob"]
type Estimate = components["schemas"]["GenerationEstimate"]
type ReportContent = Detail["report"]
type VersionedDetail = Detail
type ReportComment = components["schemas"]["ReportComment"]
type Proposal = components["schemas"]["ReportProposal"]
type Citation = ReportContent["citations"][number]
type EditTarget = { kind: "section"; id: string } | { kind: "passage"; id: string; sectionId?: string }
const reportFormats = [
  { value: "report", label: "Detailed", description: "Topics, decisions and why they matter, key figures, next steps and open questions." },
  { value: "summary", label: "Summary", description: "A short overview of the main outcomes, numbers and risks." },
  { value: "actions", label: "Action list", description: "Commitments, owners, deadlines and dependencies mentioned in the recording." },
  { value: "custom", label: "Custom request", description: "Describe the document you need and who will read it." },
] as const

const passageLabels: Record<string, Message> = {
  summary: "Summary", action: "Action", chapter: "Chapter", question: "Open question", decision: "Decision",
}

function ReportEstimate({ estimate }: { estimate: Estimate }) {
  const t = useTranslation()
  return (
    <>
      <strong>{t("Estimated cost: $")}{estimate.estimated_cost_usd.toFixed(3)}</strong>
      <span className="muted"> {t("· Estimated range $")}{estimate.low_usd.toFixed(3)}–${estimate.high_usd.toFixed(3)}</span>
      <p className="muted">{t("Checking sources and correcting drafts can add cost. This range is not a cap.")}</p>
    </>
  )
}

function ReportEditPanel({
  target,
  dirty,
  mode,
  onModeChange,
  report,
  pending,
  error,
  onChange,
  onSave,
  onCancel,
  comments,
  agentPanel,
}: {
  target: EditTarget | null
  dirty: boolean
  mode: "manual" | "comments" | "agent"
  onModeChange: (mode: "manual" | "comments" | "agent") => void
  report: ReportContent
  pending: boolean
  error?: string
  onChange: (report: ReportContent) => void
  onSave: () => void
  onCancel: () => void
  comments: ReactNode
  agentPanel: ReactNode
}) {
  const t = useTranslation()
  const heading = useRef<HTMLHeadingElement>(null)
  const initialMode = useRef(mode)
  useEffect(() => {
    if (initialMode.current === "comments") return
    const reducedMotion = window.matchMedia(
      "(prefers-reduced-motion: reduce)"
    ).matches
    heading.current?.closest(".report-workspace-layout")?.scrollIntoView({
      block: "start",
      behavior: reducedMotion ? "instant" : "smooth",
    })
    heading.current?.focus({ preventScroll: true })
  }, [])
  const firstPassage = report.blocks?.find(block => block.item_ids.length)?.item_ids[0]
  const passage = report.items.find(item => item.id === (target?.id ?? firstPassage)) ?? report.items[0]
  const editingSection = target?.kind === "section"
  const sectionId = editingSection ? target.id : target?.sectionId
  const section = sectionId
    ? report.blocks?.find(block => block.id === sectionId)
    : report.blocks?.find(block => passage && block.item_ids.includes(passage.id))
  const updateBlock = (id: string, title: string) =>
    onChange({
      ...report,
      blocks: report.blocks?.map((block) =>
        block.id === id ? { ...block, title } : block
      ),
    })
  const updateItem = (id: string, text: string) =>
    onChange({
      ...report,
      items: report.items.map((item) =>
        item.id === id ? { ...item, text } : item
      ),
    })
  return (
    <aside className="report-side-panel" aria-label={t("Comments & corrections")}>
      <header>
        <h2 ref={heading} tabIndex={-1}>
          {mode === "manual" ? t("Edit text") : mode === "agent" ? t("Suggest edits with AI") : t("Comments")}
        </h2>
        {mode === "manual" && <p>{t("Select a heading or passage in the report to edit it.")}</p>}
        <Button type="button" size="icon" variant="ghost" aria-label={t("Close panel")} title={t("Close panel")} onClick={onCancel}>
          <X aria-hidden="true" />
        </Button>
      </header>
      <div className="report-panel-tabs" role="group" aria-label={t("Report editing options")}>
        <Button type="button" size="sm" disabled={pending} aria-pressed={mode === "manual"} variant={mode === "manual" ? "default" : "outline"} onClick={() => onModeChange("manual")}>{t("Edit text")}</Button>
        <Button type="button" size="sm" disabled={pending} aria-pressed={mode === "comments"} variant={mode === "comments" ? "default" : "outline"} onClick={() => onModeChange("comments")}>{t("Comments")}</Button>
        <Button type="button" size="sm" disabled={pending} aria-pressed={mode === "agent"} variant={mode === "agent" ? "default" : "outline"} onClick={() => onModeChange("agent")}>{t("Request changes")}</Button>
      </div>
      {mode === "manual" ? <form className="report-edit-form" onSubmit={(event) => {
        event.preventDefault()
        onSave()
      }}>
        {editingSection && section ? (
          <label>
            {t("Section heading")}
            <Input id={`report-heading-${section.id}`} value={section.title} maxLength={150}
              disabled={pending} onChange={(event) => updateBlock(section.id, event.target.value)} />
          </label>
        ) : passage && (
          <label className="report-selected-passage">
            <strong>{section?.title || t("Report")}</strong>
            <span>{t(passageLabels[passage.kind] ?? "Passage")}</span>
            <textarea id={`report-edit-${passage.id}`} aria-label={t("Selected passage")} rows={4}
              maxLength={4000} value={passage.text} disabled={pending}
              onChange={(event) => updateItem(passage.id, event.target.value)} />
          </label>
        )}
        <details className="report-edit-extra">
          <summary><Plus size={14} aria-hidden="true" /> {t("Report notes")}</summary>
          <label>
            {t("Report limitations")}
            <textarea aria-label={t("Report limitations")} value={report.limitations?.join("\n") ?? ""} rows={2} disabled={pending}
              onChange={(event) => onChange({...report, limitations:event.target.value.split("\n")})} />
          </label>
        </details>
        {error && (
          <p className="report-notice" role="alert">
            {error} {t("Your edits are still here; retry after resolving the conflict.")}
          </p>
        )}
        <div className="report-side-actions">
          <Button type="submit" aria-busy={pending && dirty} disabled={pending || !dirty}>
            {pending ? t("Saving…") : t("Save changes")}
          </Button>
        </div>
      </form> : mode === "comments" ? <div className="report-panel-content">{comments}</div> : <div className="report-panel-content">{agentPanel}</div>}
    </aside>
  )
}

function ReportProposalPanel({
  proposal,
  original,
  originalRevision,
  canEdit,
  busy,
  applying,
  discarding,
  error,
  onApply,
  onDiscard,
  renderMedia,
  renderCitation,
}: {
  proposal: Proposal
  original: VersionedDetail
  originalRevision: number
  canEdit: boolean
  busy: boolean
  applying: boolean
  discarding: boolean
  error?: string
  onApply: () => void
  onDiscard: () => void
  renderCitation: (citation: Citation) => ReactNode
  renderMedia: (item: ReportContent["items"][number], report: ReportContent) => ReactNode
}) {
  const t = useTranslation()
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    const reducedMotion = window.matchMedia(
      "(prefers-reduced-motion: reduce)"
    ).matches
    heading.current?.closest(".report-workspace-layout")?.scrollIntoView({
      block: "start",
      behavior: reducedMotion ? "instant" : "smooth",
    })
    heading.current?.focus({ preventScroll: true })
  }, [])
  const archived = original.archived
  const stale = proposal.base_revision !== originalRevision || archived
  const byItem = new Map(original.report.items.map((item) => [item.id, item]))
  const proposalItems = new Set(proposal.report.items.map((item) => item.id))
  const currentSectionOrder = (original.report.blocks ?? []).map((block) => block.title).join(" / ")
  const proposalSectionOrder = (proposal.report.blocks ?? []).map((block) => block.title).join(" / ")
  return (
    <aside className="report-side-panel report-proposal-panel" aria-label={t("Proposed report changes")}>
      <header>
        <span className="report-eyebrow">{t("Agent proposal · not applied")}</span>
        <h2 ref={heading} tabIndex={-1}>
          {t("Review proposed changes")}
        </h2>
        <p>
          {t("Compare the proposal with the current report. Nothing changes until you choose Apply changes.")}
        </p>
      </header>
      {stale && (
        <p className="report-notice" role="alert">
          {archived
            ? t("Restore this archived report before applying the proposal.")
            : t("This proposal is based on an earlier report version. Refresh and request a new proposal before applying it.")}
        </p>
      )}
      {currentSectionOrder !== proposalSectionOrder && (
        <div className="report-proposal-diff">
          <p><small>{t("Current sections")}</small>{currentSectionOrder || t("No sections")}</p>
          <p><small>{t("Proposed sections")}</small>{proposalSectionOrder || t("No sections")}</p>
        </div>
      )}
      {JSON.stringify(original.report.limitations ?? []) !== JSON.stringify(proposal.report.limitations ?? []) && (
        <div className="report-proposal-diff">
          <h3>{t("Limitations")}</h3>
          <p><small>{t("Current")}</small>{original.report.limitations?.join(" · ") || t("None")}</p>
          <p><small>{t("Proposed")}</small>{proposal.report.limitations?.join(" · ") || t("None")}</p>
        </div>
      )}
      <section className="report-proposal-comparison" aria-label={t("Proposed document compared with current report")}>
        <h3>{t("Proposed report")}</h3>
        <ReportBlocks
          report={proposal.report}
          renderMedia={(item) => renderMedia(item, proposal.report)}
          renderItem={(item) => {
            const current = byItem.get(item.id)
            const metadataChanged = current && (
              current.basis !== item.basis ||
              JSON.stringify(current.citation_ids ?? []) !== JSON.stringify(item.citation_ids ?? []) ||
              JSON.stringify(current.owner ?? null) !== JSON.stringify(item.owner ?? null) ||
              JSON.stringify(current.due ?? null) !== JSON.stringify(item.due ?? null)
            )
            return (
              <section className="report-section" key={item.id}>
                <h4>{t(passageLabels[item.kind] ?? "Passage")}{!current ? t(" · New") : current.text === item.text && !metadataChanged ? t(" · Unchanged") : t(" · Changed")}</h4>
                {current && current.text !== item.text && <p><small>{t("Current")}</small>{current.text}</p>}
                <p><small>{t("Proposed")}</small>{item.text}</p>
                {metadataChanged && <p className="report-edit-metadata">{t("Evidence, labels, owner or due date also changed.")}</p>}
                {!current && <p className="report-edit-metadata">{t("This item is new in the proposal.")}</p>}
                <div className="report-citations">
                  {item.citation_ids?.map((id) => {
                    const citation = proposal.report.citations.find((entry) => entry.id === id)
                    return citation ? renderCitation(citation) : null
                  })}
                </div>
                {renderMedia(item, proposal.report)}
              </section>
            )
          }}
        />
      </section>
      {original.report.items.filter((item) => !proposalItems.has(item.id)).map((item) => (
        <article className="report-proposal-diff" key={item.id}>
          <h4>{t("Removed")}{" "}{t(passageLabels[item.kind] ?? "Passage").toLowerCase()}</h4>
          <p><small>{t("Current")}</small>{item.text}</p>
        </article>
      ))}
      {error && <p className="report-notice" role="alert">{error} {t("The current report was not changed.")}</p>}
      {canEdit && (
        <div className="report-side-actions">
          <Button type="button" variant="outline" disabled={busy || applying || discarding} onClick={onDiscard}>
            {discarding ? t("Discarding…") : t("Discard proposal")}
          </Button>
          <Button type="button" disabled={stale || busy || applying || discarding} onClick={onApply}>
            {applying ? t("Applying…") : t("Apply changes")}
          </Button>
        </div>
      )}
    </aside>
  )
}
const stamp = (t: number) =>
  `${Math.floor(t / 60)}:${Math.floor(t % 60)
    .toString()
    .padStart(2, "0")}`

export function ReportSource({
  recording,
  transcript,
  time,
  seek,
  playing,
  toggle,
}: {
  recording: Recording
  transcript?: Transcript
  time: number
  seek: (time: number) => void
  playing: boolean
  toggle: () => void
}) {
  const t = useTranslation()
  const [expanded, setExpanded] = useState(false)
  const transcriptPanel = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const panel = transcriptPanel.current
    const active = panel?.querySelector<HTMLElement>(".active")
    if (!panel || !active) return
    const p = panel.getBoundingClientRect(),
      a = active.getBoundingClientRect()
    if (a.top < p.top || a.bottom > p.bottom) panel.scrollTop += a.top - p.top
  }, [time, expanded])
  const frames = recording.artifacts?.filter((a) => a.kind === "frame") ?? []
  const frame = frames.filter((f) => (f.time ?? 0) <= time).at(-1) ?? frames[0]
  return (
    <details
      className="report-source"
      open={expanded}
      onToggle={(e) => setExpanded(e.currentTarget.open)}
    >
      <summary>
        {expanded ? t("Hide recording & transcript") : t("Open recording & transcript")}{" "}
        <span>{stamp(time)}</span>
      </summary>
      <div className="report-source-body">
        {frame && (
          <img
            src={frame.url}
            alt={t("Recording frame near {stamp}", { stamp: stamp(frame.time ?? 0) })}
          />
        )}
        <div className="report-source-controls">
          <Button
            size="sm"
            variant="outline"
            disabled={!recording.artifacts?.some((a) => a.kind === "audio")}
            onClick={toggle}
          >
            {playing ? t("Pause") : t("Play")}
          </Button>
          <input
            aria-label={t("Source position")}
            type="range"
            min={0}
            max={recording.duration ?? 1}
            step={0.1}
            value={time}
            onChange={(e) => seek(Number(e.target.value))}
          />
          <span>{stamp(time)}</span>
        </div>
        <div
          className="report-source-transcript"
          ref={transcriptPanel}
          aria-label={t("Source transcript")}
        >
          {transcript?.segments.map((s) => (
            <button
              key={s.id}
              className={time >= s.start && time < s.end ? "active" : ""}
              onClick={() => seek(s.start)}
            >
              <time>{stamp(s.start)}</time>
              <span>{s.text}</span>
            </button>
          ))}
        </div>
      </div>
    </details>
  )
}

export function RecordingReports({
  recording,
  canEdit,
  seek,
  source,
  pauseSource,
}: {
  recording: Recording
  canEdit: boolean
  seek: (time: number) => void
  source: ReactNode
  pauseSource: () => void
}) {
  const t = useTranslation()
  const workspace = useRef<HTMLDivElement>(null)
  const openedRecording = useRef<string | null>(null)
  const cache = useQueryClient()
  const base = `/api/recordings/${recording.id}/reports`
  const generationBase = `/api/recordings/${recording.id}/report-generation`
  const selectedStorageKey = `report-selection:${recording.id}`
  const hasAudio = recording.has_audio !== false
  const [screenshot, setScreenshot] = useState<Citation | null>(null)
  const [renameOpen, setRenameOpen] = useState(false)
  const [reportTitle, setReportTitle] = useState("")
  const [renameTarget, setRenameTarget] = useState<{
    id: string
    revision: number
  } | null>(null)
  const [selected, setSelected] = useState<string | null>(() => {
    try {
      return window.sessionStorage.getItem(selectedStorageKey)
    } catch {
      return null
    }
  })
  const [createOpen, setCreateOpen] = useState(false)
  const [importOpen, setImportOpen] = useState(false)
  const [kind, setKind] = useState("report")
  const [previousReportId, setPreviousReportId] = useState<string | null>(null)
  const [updateExisting, setUpdateExisting] = useState(false)
  const [updateRevision, setUpdateRevision] = useState(0)
  const [proposeChanges, setProposeChanges] = useState(false)
  const [reportPanelMode, setReportPanelMode] = useState<"manual" | "comments" | "agent" | null>(null)
  const [instruction, setInstruction] = useState("")
  const [revisionRequest, setRevisionRequest] = useState("")
  const [focus, setFocus] = useState("")
  const taskText = updateExisting ? revisionRequest.trim() : kind === "custom" ? instruction.trim() : ""
  const focusText = focus.trim()
  const [estimateGuidance, setEstimateGuidance] = useState({
    instruction: "",
    focus: "",
  })
  useEffect(() => {
    const timer = window.setTimeout(
      () => setEstimateGuidance({ instruction: taskText, focus: focusText }),
      350
    )
    return () => window.clearTimeout(timer)
  }, [taskText, focusText])
  const estimatingGuidance =
    estimateGuidance.instruction !== taskText ||
    estimateGuidance.focus !== focusText
  const [formError, setFormError] = useState("")
  const [submitted, setSubmitted] = useState<Job | null>(null)
  const instructionInput = useRef<HTMLTextAreaElement>(null)
  const rangeDetails = useRef<HTMLDetailsElement>(null)
  const statusPanel = useRef<HTMLDivElement>(null)
  const [language, setLanguage] = useState("auto")
  const [visuals, setVisuals] = useState(false)
  const includeVisuals = recording.has_video !== false && visuals
  const [start, setStart] = useState(0)
  const [end, setEnd] = useState(recording.duration ?? 0)
  const [draft, setDraft] = useState<Record<string, unknown> | null>(null)
  const [editReport, setEditReport] = useState<ReportContent | null>(null)
  const [editRevision, setEditRevision] = useState<number | null>(null)
  const [historicalVersion, setHistoricalVersion] = useState<number | null>(null)
  const [editTarget, setEditTarget] = useState<EditTarget | null>(null)
  const [commentAnchor, setCommentAnchor] = useState<string | null>(null)
  const [quotes, setQuotes] = useState<Record<string, string>>({})
  const [commentDrafts, setCommentDrafts] = useState<Record<string, string>>({})
  const [showArchived, setShowArchived] = useState(false)
  const [manageOpen, setManageOpen] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<{
    id: string
    title: string
    revision: number
  } | null>(null)
  const [lifecycleNotice, setLifecycleNotice] = useState("")
  const [error, setError] = useState("")
  const reportVideos = useRef<HTMLDivElement>(null)
  const reports = useQuery({
    queryKey: ["reports", recording.id, showArchived],
    queryFn: () => request<Reports>(`${base}?include_archived=${showArchived}`),
  })
  const generation = useQuery({
    queryKey: ["report-generation", recording.id],
    queryFn: () => request<Generation>(generationBase),
    refetchInterval: (query) =>
      query.state.data?.jobs.some((j) =>
        ["queued", "running"].includes(j.state)
      )
        ? 1500
        : 10000,
  })
  const latest = submitted
    ? (generation.data?.jobs.find((job) => job.id === submitted.id) ??
      submitted)
    : generation.data?.jobs[0]
  const visibleReports = reports.data?.reports ?? []
  const completedId = latest?.state === "completed" ? latest.report_id : null
  const selectedId = [selected, completedId, visibleReports[0]?.id].find((id) =>
    visibleReports.some((report) => report.id === id)
  )
  const active =
    latest && ["queued", "running"].includes(latest.state)
      ? latest
      : generation.data?.jobs.find((job) =>
          ["queued", "running"].includes(job.state)
        )
  useEffect(() => {
    if (completedId)
      void cache.invalidateQueries({ queryKey: ["reports", recording.id] })
  }, [cache, completedId, recording.id])
  useEffect(() => {
    if (latest?.state === "completed" && selectedId)
      void cache.invalidateQueries({
        queryKey: ["report-proposals", recording.id, selectedId],
      })
  }, [cache, latest?.id, latest?.state, recording.id, selectedId])
  useEffect(() => {
    if (submitted)
      statusPanel.current?.scrollIntoView({
        behavior: "smooth",
        block: "nearest",
      })
  }, [submitted])
  useEffect(() => {
    try {
      if (selectedId) window.sessionStorage.setItem(selectedStorageKey, selectedId)
      else window.sessionStorage.removeItem(selectedStorageKey)
    } catch {
      // Keep report selection usable when browser storage is unavailable.
    }
  }, [selectedId, selectedStorageKey])
  const rangeError =
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    start < 0 ||
    end <= start ||
    end > (recording.duration ?? 0)
      ? t("Choose a time range inside the recording, with the end after the start.")
      : ""
  const reportUpdateFields = {
    previous_report_id: previousReportId,
    update_existing: true,
    base_revision: updateRevision,
    ...(proposeChanges ? { propose_changes: true } : {}),
  }
  const firstReport = canEdit && hasAudio && generation.data?.enabled &&
    reports.isSuccess && !visibleReports.length && !reports.data.archived_count &&
    !showArchived && !active && latest?.state !== "failed" && !previousReportId &&
    !createOpen
  const estimate = useQuery({
    queryKey: [
      "report-estimate",
      recording.id,
      previousReportId,
      updateExisting,
      updateRevision,
      proposeChanges,
      kind,
      language,
      includeVisuals,
      estimateGuidance,
      start,
      end,
    ],
    queryFn: () =>
      request<Estimate>(`${generationBase}/estimate`, {
        method: "POST",
        body: JSON.stringify(
          updateExisting
            ? {
                ...reportUpdateFields,
                ...estimateGuidance,
              }
            : {
                kind,
                language,
                visuals: includeVisuals,
                start,
                end,
                ...estimateGuidance,
              }
        ),
      }),
    enabled:
      (firstReport || createOpen || (updateExisting && reportPanelMode === "agent")) &&
      !rangeError &&
      !estimatingGuidance,
    staleTime: 0,
    retry: false,
  })
  const rememberJob = (job: Job) => {
    cache.setQueryData<Generation>(
      ["report-generation", recording.id],
      (previous) =>
        previous
          ? {
              ...previous,
              jobs: [
                job,
                ...previous.jobs.filter((item) => item.id !== job.id),
              ],
            }
          : previous
    )
  }
  const detail = useQuery({
    queryKey: ["report", recording.id, selectedId],
    queryFn: () => request<VersionedDetail>(`${base}/${selectedId}`),
    enabled: !!selectedId,
  })
  const versions = useQuery({
    queryKey: ["report-versions", recording.id, selectedId],
    queryFn: () =>
      request<components["schemas"]["ContentVersions"]>(
        `${base}/${selectedId}/versions`
      ),
    enabled: !!selectedId,
  })
  const historicalDetail = useQuery({
    queryKey: ["report-version", recording.id, selectedId, historicalVersion],
    queryFn: () =>
      request<VersionedDetail>(
        `${base}/${selectedId}/versions/${historicalVersion}`
      ),
    enabled: !!selectedId && historicalVersion !== null,
  })
  const reportComments = useQuery({
    queryKey: ["report-comments", recording.id, selectedId],
    queryFn: () =>
      request<components["schemas"]["ReportComments"]>(
        `${base}/${selectedId}/comments`
      ),
    enabled: !!selectedId,
  })
  const openComments =
    reportComments.data?.comments.filter((comment) => !comment.resolved) ?? []
  const agentCommentContextIsLimited =
    openComments.length > 15 || openComments.some((comment) => comment.text.length > 800)
  const proposals = useQuery({
    queryKey: ["report-proposals", recording.id, selectedId],
    queryFn: () =>
      request<components["schemas"]["ReportProposals"]>(
        `${base}/${selectedId}/proposals`
      ),
    enabled: !!selectedId,
  })
  const currentProposal = proposals.data?.proposals.find(
    (proposal) => proposal.state === "pending"
  )
  const proposalDetail = useQuery({
    queryKey: ["report-proposal", recording.id, selectedId, currentProposal?.job_id],
    queryFn: () =>
      request<Proposal>(
        `${base}/${selectedId}/proposals/${currentProposal!.job_id}`
      ),
    enabled: !!selectedId && !!currentProposal,
  })
  const selectReport = (id: string | null) => {
    setEditReport(null)
    setEditRevision(null)
    setRevisionRequest("")
    setReportPanelMode(null)
    setHistoricalVersion(null)
    setEditTarget(null)
    setCommentAnchor(null)
    setCommentDrafts({})
    setQuotes({})
    setPreviousReportId(null)
    setUpdateExisting(false)
    setProposeChanges(false)
    setSelected(id)
  }
  const refresh = () => {
    for (const key of ["reports", "report", "report-generation", "report-estimate"])
      void cache.invalidateQueries({ queryKey: [key, recording.id] })
    for (const key of ["report-versions", "report-comments", "report-proposals"])
      void cache.invalidateQueries({ queryKey: [key, recording.id] })
  }
  const saveContent = useMutation({
    mutationFn: ({
      id,
      revision,
      report,
    }: {
      id: string
      revision: number
      report: ReportContent
    }) =>
      request<VersionedDetail>(`${base}/${id}/content`, {
        method: "PUT",
        body: JSON.stringify({ expected_revision: revision, report }),
      }),
    retry: false,
    onSuccess: (result) => {
      cache.setQueryData(["report", recording.id, result.id], result)
      setSelected(result.id)
      setEditReport(null)
      setEditRevision(null)
      setReportPanelMode(null)
      setLifecycleNotice(t("Report changes saved. Earlier versions are available below."))
      refresh()
    },
  })
  const addComment = useMutation({
    mutationFn: ({
      anchorId,
      text,
      revision,
    }: {
      anchorId: string | null
      text: string
      revision: number
    }) =>
      request<ReportComment>(`${base}/${selectedId}/comments`, {
        method: "POST",
        body: JSON.stringify({
          anchor_id: anchorId,
          text,
          expected_revision: revision,
        }),
      }),
    retry: false,
    onSuccess: (_, variables) => {
      setQuotes(current => ({...current, [variables.anchorId ?? "document"]: ""}))
      setCommentDrafts((current) => ({
        ...current,
        [variables.anchorId ?? "document"]: "",
      }))
      refresh()
    },
  })
  const resolveComment = useMutation({
    mutationFn: ({ id, resolved }: { id: string; resolved: boolean }) =>
      request<ReportComment>(`${base}/${selectedId}/comments/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ resolved }),
      }),
    retry: false,
    onSuccess: refresh,
  })
  const applyProposal = useMutation({
    mutationFn: () =>
      request<VersionedDetail>(
        `${base}/${selectedId}/proposals/${currentProposal!.job_id}/apply`,
        { method: "POST" }
      ),
    retry: false,
    onSuccess: (result) => {
      cache.setQueryData(["report", recording.id, result.id], result)
      setHistoricalVersion(null)
      setLifecycleNotice(t("Proposed changes applied to this report."))
      refresh()
    },
  })
  const discardProposal = useMutation({
    mutationFn: () =>
      request<Proposal>(
        `${base}/${selectedId}/proposals/${currentProposal!.job_id}/discard`,
        { method: "POST" }
      ),
    retry: false,
    onSuccess: () => {
      setLifecycleNotice(t("Proposal discarded. The report was not changed."))
      refresh()
    },
  })
  const generationQueued = (job: Job) => {
    setSubmitted(job)
    rememberJob(job)
    setCreateOpen(false)
    setSelected(updateExisting ? previousReportId : null)
    if (updateExisting) setRevisionRequest("")
    setUpdateExisting(false)
    setProposeChanges(false)
    setReportPanelMode(null)
    refresh()
  }
  const generate = useMutation({
    retry: false,
    mutationFn: () =>
      request<Job>(generationBase, {
        method: "POST",
        body: JSON.stringify({
          previous_report_id: previousReportId,
          kind,
          instruction: taskText,
          focus: focusText,
          ...(updateExisting
            ? reportUpdateFields
            : {
                language,
                visuals: includeVisuals,
                start,
                end,
              }),
        }),
      }),
    onMutate: async () => {
      await cache.cancelQueries({
        queryKey: ["report-generation", recording.id],
      })
    },
    onSuccess: generationQueued,
  })
  const retryGeneration = useMutation({
    mutationFn: (id: string) =>
      request<Job>(`${generationBase}/${id}/retry`, { method: "POST" }),
    retry: false,
    onMutate: async () => {
      await cache.cancelQueries({
        queryKey: ["report-generation", recording.id],
      })
    },
    onSuccess: generationQueued,
  })
  const cancel = useMutation({
    mutationFn: () =>
      request<Job>(`${generationBase}/${active!.id}/cancel`, {
        method: "POST",
      }),
    onSuccess: (job) => {
      rememberJob(job)
      if (submitted?.id === job.id) setSubmitted(job)
      refresh()
    },
  })
  const rename = useMutation({
    mutationFn: async () => {
      if (!renameTarget) throw new Error(t("Open the rename dialog again."))
      return request(`${base}/${renameTarget.id}`, {
        method: "PATCH",
        body: JSON.stringify({
          title: reportTitle.trim(),
          expected_revision: renameTarget.revision,
        }),
      })
    },
    onSuccess: () => {
      setRenameOpen(false)
      refresh()
    },
  })
  const exportReport = useMutation({
    mutationFn: async ({
      id,
      format,
    }: {
      id: string
      format: "html" | "zip"
    }) => {
      const response = await fetch(`${base}/${id}/export.${format}`)
      if (!response.ok) {
        const body = await response.json().catch(() => null)
        throw new Error(
          typeof body?.detail === "string"
            ? body.detail
            : t("Report download failed. Please try again.")
        )
      }
      return { blob: await response.blob(), id, format }
    },
    onSuccess: ({ blob, id, format }) => {
      const url = URL.createObjectURL(blob)
      const link = document.createElement("a")
      link.href = url
      link.download = `argon-report-${id}.${format}`
      link.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    },
  })
  const archive = useMutation({
    mutationFn: ({
      id,
      archived,
      revision,
    }: {
      id: string
      archived: boolean
      revision: number
    }) =>
      request(`${base}/${id}/archive`, {
        method: "POST",
        body: JSON.stringify({ archived, expected_revision: revision }),
      }),
    onSuccess: async (_, variables) => {
      setManageOpen(false)
      setLifecycleNotice(
        variables.archived
          ? t("Report archived. Use Show archived to restore it.")
          : t("Report restored.")
      )
      await cache.invalidateQueries({ queryKey: ["reports", recording.id] })
      selectReport(variables.archived ? null : variables.id)
      refresh()
    },
  })
  const remove = useMutation({
    mutationFn: async () => {
      if (!deleteTarget) throw new Error(t("Choose a report to delete."))
      return request(`${base}/${deleteTarget.id}`, {
        method: "DELETE",
        body: JSON.stringify({
          confirm: "delete-permanently",
          expected_revision: deleteTarget.revision,
        }),
      })
    },
    onSuccess: async () => {
      if (deleteTarget)
        cache.removeQueries({
          queryKey: ["report", recording.id, deleteTarget.id],
        })
      setDeleteTarget(null)
      selectReport(null)
      setSubmitted(null)
      setLifecycleNotice(t("Report permanently deleted."))
      await cache.invalidateQueries({ queryKey: ["reports", recording.id] })
      refresh()
    },
  })
  const review = useMutation({
    mutationFn: async () => {
      const current = await request<Reports>(base)
      return request(`${base}/${selectedId}/review`, {
        method: "POST",
        body: JSON.stringify({ expected_revision: current.revision }),
      })
    },
    onSuccess: refresh,
  })
  const save = useMutation({
    mutationFn: async () => {
      const current = await request<Reports>(base)
      return request<Detail>(base, {
        method: "POST",
        body: JSON.stringify({ ...draft, expected_revision: current.revision }),
      })
    },
    onSuccess: (result) => {
      setSelected(result.id)
      setImportOpen(false)
      setDraft(null)
      refresh()
    },
  })
  const savedCurrent = detail.data
  const saved = historicalVersion === null ? savedCurrent : historicalDetail.data
  useEffect(() => {
    if (openedRecording.current === recording.id || !reports.isSuccess || (selectedId && !saved)) return
    openedRecording.current = recording.id
    if (window.matchMedia("(max-width: 760px)").matches) {
      const target = workspace.current?.querySelector(".report-body > header") ?? workspace.current
      target?.scrollIntoView({ block: "start", behavior: "instant" })
    }
  }, [recording.id, reports.isSuccess, selectedId, saved])
  const viewingHistory = historicalVersion !== null
  const currentContentVersion = versions.data?.versions.reduce(
    (latestVersion, item) => Math.max(latestVersion, item.version),
    0
  )
  const groupedMedia = new Set(
    saved?.report.blocks
      ?.filter((block) =>
        ["actions", "calendar", "key_points"].includes(block.kind)
      )
      .flatMap((block) => block.item_ids) ?? []
  )
  const screenshotUrl = (citation: Citation) => citation.evidence_id.startsWith("asset:")
    ? `/api/recordings/${recording.id}/visual-evidence/${citation.evidence_id.slice(6)}/media`
    : `/api/recordings/${recording.id}/media/${citation.evidence_id.slice(6)}`
  const renderCitation = (citation: Citation) => {
    const image = citation.kind === "image"
    return (
      <Button key={citation.id} size="sm" variant="ghost" onClick={() =>
        image ? setScreenshot(citation) : seek(citation.interval.start)}>
        {image ? t("View screenshot") : t("Jump to recording")} · {stamp(citation.interval.start)}
      </Button>
    )
  }
  const renderMediaWithReport = (
    item: Detail["report"]["items"][number],
    report = saved?.report
  ) => {
    const reportId = saved?.id ?? selectedId
    if (!report || !reportId) return null
    return (
      <div key={item.id} className="report-inline-media">
        {item.citation_ids
          ?.map((id) => report.citations.find((c) => c.id === id))
          .filter((c) => c?.kind === "image")
          .map(
            (c) =>
              c && (
                <figure key={c.id}>
                  <img
                    loading="lazy"
                    alt={t("Supporting screenshot at {stamp}", { stamp: stamp(c.interval.start) })}
                    src={screenshotUrl(c)}
                  />
                  <figcaption>
                    {t("Screenshot ·")}{" "}{stamp(c.interval.start)}
                  </figcaption>
                </figure>
              )
          )}
        {report.video_references
          ?.filter((v) => v.item_id === item.id)
          .map((v) => (
            <figure key={v.asset_id}>
              <video
                controls
                preload="none"
                aria-label={v.caption}
                src={`${base}/${reportId}/clips/${v.asset_id}`}
                onPlay={(event) => {
                  pauseSource()
                  reportVideos.current
                    ?.querySelectorAll("video")
                    .forEach((video) => {
                      if (video !== event.currentTarget) video.pause()
                    })
                }}
              />
              <figcaption>
                {v.caption} · {stamp(v.interval.start)}–{stamp(v.interval.end)}
              </figcaption>
            </figure>
          ))}
      </div>
    )
  }
  const renderMedia = (item: Detail["report"]["items"][number]) =>
    renderMediaWithReport(item)
  const renderComments = (anchorId: string | null) => {
    const commentKey = anchorId ?? "document"
    const prefix = quotes[commentKey] ? `> ${quotes[commentKey]}\n\n` : ""
    const hasComment = !!commentDrafts[commentKey]?.trim() && prefix.length + commentDrafts[commentKey].length <= 2000
    const thread =
      reportComments.data?.comments.filter(
        (comment) => comment.anchor_id === anchorId
      ) ?? []
    return (
      <div className="report-comments">
        <div className="report-comment-thread">
          {thread.map((comment) => (
            <article className="report-comment" key={comment.id}>
              <div className="report-comment-meta">
                <span>{t("Team member")}</span>
                <time dateTime={new Date(comment.created * 1000).toISOString()}>
                  {new Date(comment.created * 1000).toLocaleString(t.locale)}
                </time>
                <span>{comment.resolved ? t("Resolved") : t("Open")}</span>
              </div>
              {comment.text.startsWith("> ") && comment.text.includes("\n\n") ? (
                <>
                  <q className="report-quote">{comment.text.slice(2, comment.text.indexOf("\n\n"))}</q>
                  <p>{comment.text.slice(comment.text.indexOf("\n\n") + 2)}</p>
                </>
              ) : <p>{comment.text}</p>}
              {canEdit && !savedCurrent?.archived && !viewingHistory && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  aria-busy={resolveComment.isPending && resolveComment.variables?.id === comment.id}
                  disabled={resolveComment.isPending}
                  onClick={() =>
                    resolveComment.mutate({
                      id: comment.id,
                      resolved: !comment.resolved,
                    })
                  }
                >
                  {comment.resolved ? t("Reopen comment") : t("Resolve comment")}
                </Button>
              )}
            </article>
          ))}
          {reportComments.isLoading && <LoadingState label={t("Loading comments…")} rows={1} />}
          {canEdit && savedCurrent && !savedCurrent.archived && !viewingHistory && (
            (anchorId === null || savedCurrent.report.items.some((item) => item.id === anchorId)) && (
            <form
              className="report-comment-form"
              onSubmit={(event) => {
                event.preventDefault()
                const text = commentDrafts[commentKey]?.trim()
                if (text && hasComment)
                  addComment.mutate({
                    anchorId,
                    text: prefix + text,
                    revision: savedCurrent.revision,
                  })
              }}
            >
              <label>
                {t("Add a comment")}
                {prefix && <q className="report-quote">{quotes[commentKey]}</q>}
                <textarea
                  aria-label={anchorId ? t("Comment on report item {id}", { id: anchorId }) : t("Comment on report")}
                  maxLength={2000 - prefix.length}
                  rows={2}
                  value={commentDrafts[commentKey] ?? ""}
                  onChange={(event) =>
                    setCommentDrafts((current) => ({
                      ...current,
                      [commentKey]: event.target.value,
                    }))
                  }
                  disabled={addComment.isPending}
                />
              </label>
              <Button
                type="submit"
                size="sm"
                aria-busy={addComment.isPending} disabled={!hasComment || addComment.isPending}
              >
                {addComment.isPending ? t("Saving comment…") : t("Comment")}
              </Button>
            </form>
            )
          )}
        </div>
      </div>
    )
  }
  const openThread = (id: string | null, quote?: string) => {
    if (quote && id && !commentDrafts[id]?.trim()) {
      setQuotes(current => ({
        ...current, [id]: quote.length > 500 ? quote.slice(0, 499) + "…" : quote,
      }))
    }
    setCommentAnchor(id)
    setReportPanelMode("comments")
    requestAnimationFrame(() => {
      const thread = document.getElementById(`report-thread-${id ?? "document"}`)
      const field = thread?.querySelector("textarea") ?? thread?.querySelector("h3")
      const compact = window.matchMedia("(max-width: 760px)").matches
      if (compact) {
        const preview = thread?.closest(".report-workspace-layout")?.querySelector(".report-original")
        const passage = Array.from(preview?.querySelectorAll<HTMLElement>("[data-item-id]") ?? []).find(el => el.dataset.itemId === id)
        if (preview && passage) preview.scrollTop += passage.getBoundingClientRect().top - preview.getBoundingClientRect().top - 16
        preview?.scrollIntoView({block:"start"})
        thread?.closest(".report-side-panel")?.scrollTo(0, 0)
      } else {
        thread?.scrollIntoView({block:"nearest"})
      }
      field?.focus({preventScroll:true})
    })
  }
  const renderDocumentText = (item: ReportContent["items"][number], sectionId?: string) => {
    if (viewingHistory) return item.text
    const editing = reportPanelMode === "manual"
    const commenting = reportPanelMode === "comments"
    const note = openComments.find(c => c.anchor_id === item.id)
    const quote = quotes[item.id] || note?.text.match(/^> (.+?)\n\n/s)?.[1]
    const start = quote ? item.text.indexOf(quote) : -1
    const content = commenting && (note || commentAnchor === item.id)
      ? quote && start >= 0
        ? <>{item.text.slice(0,start)}<mark>{quote}</mark>{item.text.slice(start+quote.length)}</>
        : <mark>{item.text}</mark>
      : item.text
    if (!editing && !commenting) return <span data-item-id={item.id}>{content}</span>
    return (
      <button type="button" className="report-annotation" data-item-id={item.id}
        aria-label={editing ? t("Edit passage: {text}", { text: item.text }) : t("Comment on passage: {text}", { text: item.text })} aria-pressed={editing ? editTarget?.kind === "passage" && editTarget.id === item.id : commentAnchor === item.id}
        onClick={() => {
          if (!window.getSelection()?.isCollapsed) return
          if (editing) {
            setEditTarget({kind:"passage", id:item.id, sectionId})
            requestAnimationFrame(() => document.getElementById(`report-edit-${item.id}`)?.focus())
            return
          }
          openThread(item.id)
        }}>{content}</button>
    )
  }
  const renderCommentThreads = () => {
    const comments = reportComments.data?.comments ?? []
    const anchors = [...new Set([commentAnchor, null, ...comments.map(comment => comment.anchor_id)])]
    return (
      <CommentMargin>
        {anchors.map((anchorId) => {
          const item = savedCurrent?.report.items.find(candidate => candidate.id === anchorId)
          const section = savedCurrent?.report.blocks?.find(block => item && block.item_ids.includes(item.id))
          const label = anchorId === null ? t("Whole report") : item
            ? [section?.title, t(passageLabels[item.kind] ?? "Passage")].filter(Boolean).join(" · ")
            : t("Earlier report item")
          const activeThread = anchorId === commentAnchor
          const first = comments.find(comment => comment.anchor_id === anchorId && !comment.resolved) ?? comments.find(comment => comment.anchor_id === anchorId)
          return activeThread ? (
            <section data-thread={anchorId ?? ""} key={anchorId ?? "document"} id={`report-thread-${anchorId ?? "document"}`}>
              <h3 tabIndex={-1}>{label}</h3>
              {renderComments(anchorId)}
            </section>
          ) : (
            <button data-thread={anchorId ?? ""} key={anchorId ?? "document"} type="button" className="report-thread-link"
              onClick={() => openThread(anchorId)}>
              <MessageSquare size={14} aria-hidden="true"/>
              <span>{label}{first && <small>{first.text.replace(/^> .+?\n\n/, "")}</small>}</span>
            </button>
          )
        })}
        {reportComments.isLoading && <LoadingState label={t("Loading comments…")} rows={1} />}
      </CommentMargin>
    )
  }
  const beginEdit = (current: VersionedDetail) => {
    const section = current.report.blocks?.find(block => block.item_ids.length)
    const passageId = section?.item_ids[0] ?? current.report.items[0]?.id
    setEditTarget(passageId ? {kind:"passage", id:passageId, sectionId:section?.id} : null)
    setEditReport(structuredClone(current.report))
    setEditRevision(current.revision)
    saveContent.reset()
  }
  const load = async (file?: File) => {
    setDraft(null)
    setError("")
    if (!file) return
    try {
      if (file.size > 1024 ** 2)
        throw new Error(t("Choose a draft smaller than 1 MiB"))
      const value: unknown = JSON.parse(await file.text())
      if (
        !value ||
        typeof value !== "object" ||
        Array.isArray(value) ||
        !("report" in value)
      )
        throw new Error(t("Choose a report draft JSON"))
      setDraft(value as Record<string, unknown>)
    } catch (e) {
      setError(e instanceof Error ? e.message : t("Could not read draft"))
    }
  }
  const creationForm = (
    <form
      noValidate
      aria-busy={generate.isPending}
      onSubmit={(e) => {
        e.preventDefault()
        if (generate.isPending || active || retryGeneration.isPending) return
        setFormError("")
        if (kind === "custom" && !instruction.trim()) {
          setFormError(t("Describe what this report should do."))
          instructionInput.current?.focus()
          return
        }
        if (rangeError) {
          setFormError(rangeError)
          if (rangeDetails.current) rangeDetails.current.open = true
          return
        }
        generate.mutate()
      }}
    >
      <fieldset disabled={generate.isPending} className="report-format">
        <legend className="sr-only">{t("Report type")}</legend>
        <div>
          {reportFormats.map((format) => (
            <label key={format.value}>
              <input type="radio" name="report-format" value={format.value}
                checked={kind === format.value}
                onChange={() => { setKind(format.value); setFormError("") }}
              />
              {t(format.label)}
            </label>
          ))}
        </div>
        <p className="muted" aria-live="polite">
          {t((reportFormats.find((format) => format.value === kind) ?? reportFormats[0]).description)}
        </p>
      </fieldset>
      {kind === "custom" && (
        <label>
          {t("What should this report do?")}
          <textarea
            ref={instructionInput}
            aria-label={t("What should this report do?")}
            required
            maxLength={2000}
            rows={4}
            value={instruction}
            disabled={generate.isPending}
            onChange={(e) => setInstruction(e.target.value)}
            placeholder={t("For example: write a step-by-step implementation guide with decisions, trade-offs, and unresolved questions.")}
          />
        </label>
      )}
      <label>
        <span>{t("Questions, figures or comments")}{" "}<span className="muted">{t("(optional)")}</span></span>
        <textarea
          aria-label={t("Questions, figures or comments")}
          maxLength={2000}
          rows={2}
          value={focus}
          disabled={generate.isPending}
          onChange={(e) => setFocus(e.target.value)}
          placeholder={t("Which budget was approved? What changed?")}
        />
      </label>
      <details ref={rangeDetails} className="report-create-settings">
        <summary>
          <span>{t("Report settings")}</span>
          <span className="muted">
            {language === "auto" ? t("Transcript language") : language === "es" ? t("Spanish") : t("English")} · {start === 0 && end === recording.duration
              ? t("Full recording")
              : `${stamp(start)}–${stamp(end)}`}{includeVisuals ? t(" · Visuals") : ""}
          </span>
        </summary>
        <label>
          {t("Language")}
          <ValueSelect
            label={t("Report language")}
            value={language}
            disabled={generate.isPending}
            onChange={setLanguage}
            items={[
              { value: "auto", label: t("Transcript language") },
              { value: "en", label: t("English") },
              { value: "es", label: t("Spanish") },
            ]}
          />
        </label>
        {recording.has_video !== false && (
          <label className="report-check">
            <input
              type="checkbox"
              checked={visuals}
              disabled={generate.isPending}
              onChange={(e) => setVisuals(e.target.checked)}
            />{" "}
            {t("Let the agent inspect and embed relevant screenshots and clips")}
          </label>
        )}

        <div className="report-range">
          <label>
            {t("From (seconds)")}
            <Input
              type="number"
              min={0}
              max={recording.duration ?? 0}
              step="any"
              disabled={generate.isPending}
              value={start}
              onChange={(e) => setStart(Number(e.target.value))}
            />
          </label>
          <label>
            {t("To (seconds)")}
            <Input
              type="number"
              min={start}
              max={recording.duration ?? 0}
              step="any"
              disabled={generate.isPending}
              value={end}
              onChange={(e) => setEnd(Number(e.target.value))}
            />
          </label>
        </div>
      </details>
      <div className="report-price" role="status" aria-live="polite">
        {estimatingGuidance || estimate.isFetching ? (
          t("Estimating cost…")
        ) : estimate.data ? (
          <>
            <ReportEstimate estimate={estimate.data} />
            {estimate.data.cached_batches > 0 && (
              <p className="muted">
                {t("Reusing saved transcript readings to reduce cost.")}
              </p>
            )}
            {estimate.data.allowance_warning && (
              <p>
                {t("This may exceed the server’s monthly cost guideline. Generation can still continue.")}
              </p>
            )}
            {estimate.data.hard_limit_warning && (
              <p>
                {t("A configured hard limit may prevent this report from finishing. Ask an administrator to review the limits.")}
              </p>
            )}
          </>
        ) : estimate.error ? (
          t("Cost estimate unavailable. Actual usage will be shown.")
        ) : (
          t("Choose a valid time range to estimate cost.")
        )}
        <p className="muted">
          {t("OpenAI receives the selected transcript")}{includeVisuals ? t(" and inspected images") : ""}{t(". Actual cost may vary.")}
        </p>
      </div>
      {formError && <p role="alert">{formError}</p>}
      {generate.error && (
        <p role="alert">
          {t("Could not queue the report:")}{" "}{generate.error.message}{t(". Your request has been kept.")}
        </p>
      )}
      {generate.isPending && (
        <p role="status" aria-live="polite">
          {t("Sending your request…")}
        </p>
      )}
      <Button type="submit" disabled={generate.isPending || !!active || retryGeneration.isPending}>
        {generate.isPending
          ? <LoaderCircle className="spin" size={15} aria-hidden="true" />
          : <Sparkles size={15} aria-hidden="true" />}
        {generate.isPending ? t("Sending…") : t("Generate draft")}
      </Button>
    </form>
  )
  return (
    <div
      ref={workspace}
      className="reports-workspace"
      id="recording-reports-view"
      role="tabpanel"
    >
      <section
        className="report-document recording-reports"
        aria-label={t("Recording reports")}
      >
        {!firstReport && <div className="report-toolbar">
          <div className="report-picker">
            <FileText size={17} />
            {reports.data?.reports.length ? (
              <ValueSelect
                label={t("Select report")}
                value={selectedId ?? ""}
                onChange={(id) => selectReport(id)}
                items={reports.data.reports.map((r) => ({
                  value: r.id,
                  label: `${r.title}${r.archived ? t(" · Archived") : ""} · ${new Date(r.created * 1000).toLocaleString(t.locale)}${r.stale ? t(" · Stale") : ""}`,
                }))}
              />
            ) : (
              <strong>{t("Reports")}</strong>
            )}
          </div>
          {canEdit && hasAudio && generation.data?.enabled && (
            <Button
              size="sm"
              disabled={
                !hasAudio ||
                !generation.data?.enabled ||
                !!active ||
                retryGeneration.isPending
              }
              onClick={() => {
                generate.reset()
                setFormError("")
                setPreviousReportId(null)
                setUpdateExisting(false)
                setProposeChanges(false)
                setKind("report")
                setLanguage("auto")
                setVisuals(false)
                setStart(0)
                setEnd(recording.duration ?? 0)
                setInstruction("")
                setFocus("")
                setReportPanelMode(null)
                setCreateOpen(true)
              }}
            >
              <Plus size={15} /> {t("New")}
            </Button>
          )}
        </div>}
        {((reports.data?.archived_count ?? 0) > 0 || showArchived) && (
          <label className="report-check report-archive-filter">
            <input
              type="checkbox"
              checked={showArchived}
              onChange={(event) => {
                selectReport(null)
                setShowArchived(event.target.checked)
              }}
            />{" "}
            {t("Show archived (")}{reports.data?.archived_count ?? 0})
          </label>
        )}
        {lifecycleNotice && (
          <p role="status" className="report-notice">
            {lifecycleNotice}
          </p>
        )}
        {active && (
          <div
            className="report-progress"
            role="status"
            aria-live="polite"
            ref={statusPanel}
          >
            <LoaderCircle className="spin" size={16} aria-hidden="true" />
            <span>
              <strong>
                {active.state === "queued"
                  ? t("Report queued")
                  : t("Generating report")}
              </strong>
              <br />
              {t.stage(active.stage)}{t(". Your draft will appear here when it is ready.")}
            </span>
            {canEdit && (
              <Button
                size="sm"
                variant="ghost"
                disabled={cancel.isPending}
                onClick={() => cancel.mutate()}
              >
                {cancel.isPending ? t("Cancelling…") : t("Cancel")}
              </Button>
            )}
          </div>
        )}
        {latest?.warning && (
          <p className="report-notice" role="status">
            {latest.warning}
          </p>
        )}
        {!active && latest?.state === "completed" && (
          <div
            className="report-progress"
            role="status"
            aria-live="polite"
            ref={statusPanel}
          >
            <Check size={16} aria-hidden="true" />
            <span>
              {currentProposal ? (
                <>
                  <strong>{t("Your proposed changes are ready.")}</strong> {t("Review them alongside the original; they have not been applied.")}
                </>
              ) : (
                <>
                  <strong>{t("Your draft is ready.")}</strong> {t("Edit it or download it.")}
                </>
              )}
            </span>
            {latest.report_id &&
              visibleReports.some((report) => report.id === latest.report_id) &&
              selectedId !== latest.report_id && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => selectReport(latest.report_id!)}
                >
                  {t("Open draft")}
                </Button>
              )}
          </div>
        )}
        {!active && latest?.state === "cancelled" && (
          <div className="report-notice" role="status" ref={statusPanel}>
            {t("Generation cancelled. No new draft was saved.")}
          </div>
        )}
        {latest?.state === "failed" && (
          <div className="report-notice" role="alert" ref={statusPanel}>
            <strong>{t("Report could not be created.")}</strong>
            <p>
              {latest.error ? t.label(latest.error) : t("Generation stopped before a draft was saved.")}
            </p>
            {latest.estimated_cost_usd > 0 && (
              <p>
                {t("Estimated API usage: $")}{latest.estimated_cost_usd.toFixed(4)}{t(". No draft was saved.")}
              </p>
            )}
            {canEdit && (
              <>
                <div className="report-retry-actions">
                  <Button
                    size="sm"
                    disabled={
                      !!active ||
                      retryGeneration.isPending ||
                      !hasAudio ||
                      !generation.data?.enabled
                    }
                    onClick={() => retryGeneration.mutate(latest.id)}
                  >
                    {retryGeneration.isPending ? (
                      <LoaderCircle
                        className="spin"
                        size={15}
                        aria-hidden="true"
                      />
                    ) : (
                      <RotateCcw size={15} aria-hidden="true" />
                    )}
                    {retryGeneration.isPending ? t("Retrying…") : t("Retry")}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!!active || retryGeneration.isPending}
                    onClick={() => {
                      generate.reset()
                      setFormError("")
                      setPreviousReportId(null)
                      setUpdateExisting(false)
                      setProposeChanges(false)
                      setCreateOpen(true)
                    }}
                  >
                    {t("Edit request")}
                  </Button>
                </div>
                <p>
                  {t("Retry uses the same settings. Additional API usage may apply.")}
                </p>
              </>
            )}
          </div>
        )}
        {[
          reports.error,
          detail.error,
          reportComments.error,
          proposals.error,
          addComment.error,
          resolveComment.error,
          generation.error,
          review.error,
          archive.error,
          exportReport.error,
          cancel.error,
          retryGeneration.error,
        ]
          .filter(Boolean)
          .map((e, i) => (
            <p className="report-notice" role="alert" key={i}>
              {e?.message}
            </p>
          ))}
        {reports.isLoading || (selectedId && detail.isLoading) ? (
          <LoadingState label={t("Opening report…")} />
        ) : firstReport ? (
          <div className="report-create report-first">
            <h2>{t("Create a report")}</h2>
            {creationForm}
          </div>
        ) : saved ? (
          <article className="report-body" ref={reportVideos}>
            <header>
              <span className="report-eyebrow">
                {saved.status === "reviewed"
                  ? t("Checked by an editor")
                  : t("AI draft · Not checked")}
                {saved.archived ? t(" · Archived") : ""}
                {saved.stale ? t(" · Source changed") : ""}
                {currentContentVersion ? t(" · Version {value}", { value: viewingHistory ? historicalVersion : currentContentVersion }) : ""}
              </span>
              <div className="report-title-row">
                {!viewingHistory && <Button className="report-review-trigger" type="button" size="sm" variant="outline"
                  aria-expanded={!!reportPanelMode}
                  onClick={() => openThread(null)}>
                  <MessageSquare aria-hidden="true" /> {canEdit && !saved.archived ? t("Comments & corrections") : t("Comments")}{openComments.length ? ` (${openComments.length})` : ""}
                </Button>}
              </div>
              {saved.stale && (
                <p className="report-notice">
                  {t("This report refers to an earlier source revision. Generate a new draft before reviewing it.")}
                </p>
              )}
            </header>
            {viewingHistory && (
              <div className="report-notice report-history-banner" role="status">
                {t("Viewing version")}{" "}{historicalVersion}{t(". The current report remains unchanged.")}{" "}
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setHistoricalVersion(null)}
                >
                  {t("Return to current version")}
                </Button>
              </div>
            )}
            <div
              className={`report-workspace-layout ${reportPanelMode === "comments" ? "with-comments" : ""} ${reportPanelMode || proposalDetail.data?.state === "pending" ? "with-side-panel" : ""}`}
            >
              <div
                className="report-original"
                role="region"
                tabIndex={0}
                aria-label={t("Current report preview, scrollable while editing")}
              >
                {(reportPanelMode || proposalDetail.data?.state === "pending") && (
                  <p className="report-current-label">{t("Current report")}</p>
                )}
                {canEdit && !saved.archived && !viewingHistory && (!reportPanelMode || reportPanelMode === "comments") && proposalDetail.data?.state !== "pending" && (
                  <SelectionComment onComment={openThread} />
                )}
                <h1>{saved.title}</h1>
                <ReportBlocks
                  report={saved.report}
                  renderText={renderDocumentText}
                  renderTitle={block => reportPanelMode === "manual" && !viewingHistory ? (
                    <button type="button" className="report-annotation" aria-label={t("Edit heading: {title}", { title: block.title })}
                      aria-pressed={editTarget?.kind === "section" && editTarget.id === block.id}
                      onClick={() => {
                        setEditTarget({kind:"section", id:block.id})
                        requestAnimationFrame(() => document.getElementById(`report-heading-${block.id}`)?.focus())
                      }}>{block.title}</button>
                  ) : block.title}
                  renderMedia={renderMedia}
                  renderItem={(item, sectionId) => (
                    <section className="report-section" key={item.id}>
                      {(item.kind !== "summary" || item.basis !== "explicit") && <h2>
                        {item.kind === "action"
                          ? t("Action")
                          : item.kind === "decision"
                            ? t("Decision")
                            : item.kind === "question"
                              ? t("Open question")
                              : item.kind === "chapter"
                                ? t("Chapter")
                                : t("Key point")}
                        {item.basis !== "explicit" && (
                          <small> · {t.label(item.basis)}</small>
                        )}
                      </h2>}
                      <p>{renderDocumentText(item, sectionId)}</p>
                      {(item.owner || item.due) && (
                        <p className="report-assignment">
                          {item.owner && <>{t("Owner:")}{" "}{item.owner.text}</>}
                          {item.owner && item.due && " · "}
                          {item.due && <>{t("Due:")}{" "}{item.due.text}</>}
                        </p>
                      )}
                      <div className="report-citations">
                        {item.citation_ids?.map((id) => {
                          const c = saved.report.citations.find((c) => c.id === id)
                          return c ? renderCitation(c) : null
                        })}
                      </div>
                      {!groupedMedia.has(item.id) && renderMedia(item)}

                    </section>
                  )}
                />
                {!!saved.report.limitations?.length && (
                  <section className="report-endnotes">
                    <h2>{t("Report notes")}</h2>
                    {saved.report.limitations.map((note, index) => <p key={index}>{note}</p>)}
                  </section>
                )}
              </div>
              {reportPanelMode === "comments" && !viewingHistory && (!canEdit || saved.archived) && (
                <aside className="report-side-panel" aria-label={t("Comments")}>
                  <header><h2>{t("Comments")}</h2><Button size="sm" variant="outline" onClick={() => setReportPanelMode(null)}>{t("Close panel")}</Button></header>
                  {renderCommentThreads()}
                </aside>
              )}
              {reportPanelMode && !viewingHistory && canEdit && !saved.archived && (
                <ReportEditPanel
                  target={editTarget}
                  dirty={!!editReport && JSON.stringify(editReport) !== JSON.stringify(saved.report)}
                  mode={reportPanelMode}
                  report={editReport ?? saved.report}
                  pending={saveContent.isPending || generate.isPending || !!active}
                  error={saveContent.error?.message}
                  onChange={setEditReport}
                  onModeChange={(mode) => {
                    if (mode === reportPanelMode) return
                    setReportPanelMode(mode)
                    if (mode === "manual" && !editReport && savedCurrent)
                      beginEdit(savedCurrent)
                    if (mode === "agent" && savedCurrent) {
                      generate.reset()
                      setFormError("")
                      setFocus("")
                      setKind("custom")
                      setPreviousReportId(savedCurrent.id)
                      setUpdateRevision(savedCurrent.revision)
                      setUpdateExisting(true)
                      setProposeChanges(true)
                      setLanguage(savedCurrent.report.language)
                      setStart(savedCurrent.report.scope.start)
                      setEnd(savedCurrent.report.scope.end)
                      setVisuals(
                        savedCurrent.report.citations.some((citation) => citation.kind === "image") ||
                          (savedCurrent.report.video_references?.length ?? 0) > 0
                      )
                    }
                  }}
                  onCancel={() => {
                    setReportPanelMode(null)
                    setEditReport(null)
                    setEditRevision(null)
                    setUpdateExisting(false)
                    setProposeChanges(false)
                    saveContent.reset()
                  }}
                  onSave={() => {
                    if (savedCurrent && editReport && editRevision !== null)
                      saveContent.mutate({
                        id: savedCurrent.id,
                        revision: editRevision,
                        report: {
                          ...editReport,
                          limitations: editReport.limitations
                            ?.map((line) => line.trim())
                            .filter(Boolean),
                        },
                      })
                  }}
                  comments={renderCommentThreads()}
                  agentPanel={
                    <form
                      className="report-edit-form"
                      onSubmit={(event) => {
                        event.preventDefault()
                        if (generate.isPending || active || retryGeneration.isPending) return
                        setFormError("")
                        if (!revisionRequest.trim()) {
                          setFormError(t("Describe the changes you want the agent to propose."))
                          instructionInput.current?.focus()
                          return
                        }
                        generate.mutate()
                      }}
                    >

                      <label>
                        {t("What should change?")}
                        <textarea
                          ref={instructionInput}
                          aria-label={t("Changes to request")}
                          maxLength={2000}
                          rows={4}
                          value={revisionRequest}
                          disabled={generate.isPending}
                          onChange={(event) => setRevisionRequest(event.target.value)}
                          placeholder={t("For example: add the approved budget and clarify which dates are confirmed.")}
                        />
                      </label>
                      {!revisionRequest.trim() && (
                        <Button type="button" size="sm" variant="outline" disabled={generate.isPending}
                          onClick={() => {
                            setRevisionRequest(t("Compare this report with the full selected transcript. Add missing topics, decisions and their reasons, corrected figures with units, commitments, deadlines and open questions. Distinguish proposals from agreements and cite the supporting passages. Keep the existing material that is accurate."))
                            setFormError("")
                            instructionInput.current?.focus()
                          }}>
                          <Sparkles size={14} aria-hidden="true" /> {t("Find missing details")}
                        </Button>
                      )}
                      {agentCommentContextIsLimited && (
                        <p className="muted" role="status">
                          {t("The agent uses the 15 most recent open comments and up to 800 characters of each. The full comments stay in the report.")}
                        </p>
                      )}
                      <p className="muted">
                        {t("OpenAI will use this report’s sources")}{openComments.length > 0 ? t(" and open comments") : ""}{t(". You can review the changes before applying them.")}
                      </p>
                      <div className="report-price" role="status" aria-live="polite">
                        {estimatingGuidance || estimate.isFetching
                          ? t("Estimating cost…")
                          : estimate.data
                            ? <ReportEstimate estimate={estimate.data} />
                            : estimate.error
                              ? t("Cost estimate unavailable. Actual usage will be shown.")
                              : t("Enter the requested changes to estimate cost.")}
                      </div>
                      {formError && <p role="alert">{formError}</p>}
                      {generate.error && (
                        <p role="alert">{t("Could not queue changes:")}{" "}{generate.error.message}{t(". Your request has been kept.")}</p>
                      )}
                      <div className="report-side-actions">
                        <Button type="submit" disabled={generate.isPending || !!active || retryGeneration.isPending}>
                          {generate.isPending ? t("Requesting…") : t("Generate proposal")}
                        </Button>
                      </div>
                    </form>
                  }
                />
              )}
              {!viewingHistory &&
                proposalDetail.data?.state === "pending" &&
                savedCurrent && (
                  <ReportProposalPanel
                    proposal={proposalDetail.data}
                    original={savedCurrent}
                    originalRevision={savedCurrent.revision}
                    canEdit={canEdit}
                    busy={!!active}
                    applying={applyProposal.isPending}
                    discarding={discardProposal.isPending}
                    error={applyProposal.error?.message ?? discardProposal.error?.message}
                    onApply={() => applyProposal.mutate()}
                    onDiscard={() => discardProposal.mutate()}
                    renderCitation={renderCitation}
                    renderMedia={renderMediaWithReport}
                  />
                )}
            </div>
            <footer className="report-footer">
              <Button
                size="sm"
                variant="outline"
                aria-busy={exportReport.isPending && exportReport.variables?.format === "html"} disabled={exportReport.isPending || viewingHistory}
                onClick={() =>
                  exportReport.mutate({ id: saved.id, format: "html" })
                }
              >
                {exportReport.isPending
                  ? t("Preparing download…")
                  : t("Download report")}
              </Button>
              {canEdit && !saved.archived && !viewingHistory && saved.status === "draft" && (
                <Button
                  size="sm"
                  variant="outline"
                  aria-busy={review.isPending} disabled={saved.stale || review.isPending}
                  onClick={() => review.mutate()}
                >
                  {t("Mark checked by me")}
                </Button>
              )}
            </footer>
            <details className="report-advanced report-more-tools">
              <summary>{t("More tools")}</summary>
              {canEdit && !saved.archived && !viewingHistory && (
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={t("Rename report")}
                  onClick={() => {
                    setReportTitle(saved.title)
                    setRenameTarget({
                      id: saved.id,
                      revision: reports.data!.revision,
                    })
                    rename.reset()
                    setRenameOpen(true)
                  }}
                >
                  {t("Rename report")}
                </Button>
              )}
              {canEdit && !viewingHistory && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    archive.reset()
                    setManageOpen(true)
                  }}
                >
                  {t("Manage report")}
                </Button>
              )}
              <section className="report-provenance">
                <h3>{t("Generation details")}</h3>
              <p>
                {saved.generator.name} ·{" "}
                {saved.generator.model ?? t("Model unspecified")} ·{" "}
                {saved.report.coverage === "complete"
                  ? t("Read all passages in the selected range")
                  : t("Read part of the selected range")}
              </p>
              <p>

                <Button
                  size="sm"
                  variant="ghost"
                  aria-busy={exportReport.isPending && exportReport.variables?.format === "zip"} disabled={exportReport.isPending}
                  onClick={() =>
                    exportReport.mutate({ id: saved.id, format: "zip" })
                  }
                >
                  {t("Download evidence ZIP")}
                </Button>
              </p>
              </section>
              <details className="report-version-history">
              <summary>
                {t("Version history (")}{versions.data?.versions.length ?? 0})
              </summary>
              {versions.error && <p role="alert">{versions.error.message}</p>}
              {versions.data?.versions
                .slice()
                .sort((left, right) => right.version - left.version)
                .map((version) => (
                  <div className="report-version-row" key={version.version}>
                    <div>
                      <strong>{t("Version")}{" "}{version.version}</strong>
                      <span>
                        {version.origin === "initial"
                          ? t("Original")
                          : version.origin === "manual"
                            ? t("Manual edit")
                            : t("Agent update")}
                        {" · "}
                        {new Date(version.created * 1000).toLocaleString(t.locale)}
                      </span>
                      {version.instruction && <p>{version.instruction}</p>}
                    </div>
                    {historicalVersion === version.version ? (
                      <span aria-current="page">{t("Viewing")}</span>
                    ) : (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          setReportPanelMode(null)
                          setEditReport(null)
                          setHistoricalVersion(version.version)
                        }}
                      >
                        {t("View version")}
                      </Button>
                    )}
                  </div>
                ))}
              {versions.isLoading && <LoadingState label={t("Loading versions…")} rows={1} />}
              </details>
              {canEdit && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    save.reset()
                    setImportOpen(true)
                  }}
                >
                  {t("Import draft")}
                </Button>
              )}
            </details>
          </article>
        ) : (
          <div className="report-empty">
            <FileText size={32} />
            <h2>
              {active
                ? t("Your report is being created.")
                : !showArchived && (reports.data?.archived_count ?? 0) > 0
                  ? t("All reports are archived.")
                  : latest?.state === "failed"
                    ? t("No draft was saved.")
                    : hasAudio
                      ? t("No reports yet")
                      : t("No transcript available.")}
            </h2>
            <p>
              {active
                ? t("You can leave this tab and return while generation continues.")
                : latest?.state === "failed"
                  ? t("You can edit your request above and try again when you are ready.")
                  : !hasAudio
                    ? t("This video has no audio track to use as report evidence.")
                    : canEdit && generation.data?.enabled ? t("Create a summary, an action list, or a cited report.") : null}
            </p>
            {hasAudio && !generation.data?.enabled && canEdit && (
              <p>{t("Report generation is not configured on this server yet.")}</p>
            )}
            {!canEdit && <p>{t("Reports created by your team will appear here.")}</p>}
          </div>
        )}
        {!saved && canEdit && (
          <details className="report-advanced">
            <summary>{t("More tools")}</summary>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                save.reset()
                setImportOpen(true)
              }}
            >
              {t("Import draft")}
            </Button>
          </details>
        )}
      </section>
      {source}
      <Dialog open={screenshot !== null} onOpenChange={(open) => { if (!open) setScreenshot(null) }}>
        <DialogContent className="report-screenshot-dialog">
          <DialogHeader><DialogTitle>{t("Screenshot at")}{" "}{stamp(screenshot?.interval.start ?? 0)}</DialogTitle></DialogHeader>
          {screenshot && <img src={screenshotUrl(screenshot)} alt={t("Recording screenshot at {stamp}", { stamp: stamp(screenshot.interval.start) })} />}
        </DialogContent>
      </Dialog>
      <Dialog open={manageOpen} onOpenChange={setManageOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("Manage report")}</DialogTitle>
          </DialogHeader>
          <p>
            {t("Archive hides this report from the default list. You can restore it at any time using Show archived.")}
          </p>
          <Button
            aria-busy={archive.isPending} disabled={archive.isPending || !saved}
            onClick={() => {
              if (saved)
                archive.mutate({
                  id: saved.id,
                  archived: !saved.archived,
                  revision: reports.data!.revision,
                })
            }}
          >
            {archive.isPending
              ? t("Saving…")
              : saved?.archived
                ? t("Restore report")
                : t("Archive report")}
          </Button>
          {archive.error && <p role="alert">{archive.error.message}</p>}
          <Button
            variant="destructive"
            disabled={archive.isPending || !saved}
            onClick={() => {
              if (saved) {
                setManageOpen(false)
                remove.reset()
                setDeleteTarget({
                  id: saved.id,
                  title: saved.title,
                  revision: reports.data!.revision,
                })
              }
            }}
          >
            {t("Delete permanently…")}
          </Button>
        </DialogContent>
      </Dialog>
      <Dialog
        open={!!deleteTarget}
        onOpenChange={(open) => {
          if (!open && !remove.isPending) setDeleteTarget(null)
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("Permanently delete report?")}</DialogTitle>
          </DialogHeader>
          <p>
            <strong>{t("THIS IS IRREVERSIBLE.")}</strong> {t("This deletes “")}
            {deleteTarget?.title}{t("” and cannot be undone in the app. Your recording, transcript and source media will remain.")}
          </p>
          {remove.error && <p role="alert">{remove.error.message}</p>}
          <Button
            variant="outline"
            disabled={remove.isPending}
            onClick={() => setDeleteTarget(null)}
          >
            {t("Keep report")}
          </Button>
          <Button
            variant="destructive"
            disabled={remove.isPending}
            onClick={() => remove.mutate()}
          >
            {remove.isPending ? t("Deleting…") : t("Delete forever")}
          </Button>
        </DialogContent>
      </Dialog>
      <Dialog open={renameOpen} onOpenChange={setRenameOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("Rename report")}</DialogTitle>
          </DialogHeader>
          <form
            onSubmit={(event) => {
              event.preventDefault()
              if (reportTitle.trim()) rename.mutate()
            }}
          >
            <label>
              {t("Report name")}
              <Input
                autoFocus
                value={reportTitle}
                maxLength={150}
                onChange={(event) => setReportTitle(event.target.value)}
                disabled={rename.isPending}
              />
            </label>
            {rename.error && (
              <p className="report-notice" role="alert">
                {rename.error.message}
              </p>
            )}
            <Button
              type="submit"
              aria-busy={rename.isPending} disabled={!reportTitle.trim() || rename.isPending}
            >
              {rename.isPending ? t("Saving…") : t("Save name")}
            </Button>
          </form>
        </DialogContent>
      </Dialog>
      <Dialog
        open={createOpen}
        onOpenChange={(open) => {
          if (!generate.isPending) setCreateOpen(open)
        }}
      >
        <DialogContent className="report-create">
          <DialogHeader>
            <DialogTitle>
              {t("Create a report")}
            </DialogTitle>
          </DialogHeader>
          {creationForm}
        </DialogContent>
      </Dialog>
      <Dialog open={importOpen} onOpenChange={setImportOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("Import report draft")}</DialogTitle>
          </DialogHeader>
          <Input
            aria-label={t("Import report draft")}
            type="file"
            accept="application/json,.json"
            onChange={(e) => void load(e.target.files?.[0])}
          />
          {(error || save.error) && (
            <p role="alert">{error || save.error?.message}</p>
          )}
          <Button
            aria-busy={save.isPending} disabled={!draft || save.isPending}
            onClick={() => save.mutate()}
          >
            {t("Save draft")}
          </Button>
        </DialogContent>
      </Dialog>
    </div>
  )
}
