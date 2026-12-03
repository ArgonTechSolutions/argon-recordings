import { useEffect, useRef, useState, type ReactNode } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  Check,
  FileText,
  LoaderCircle,
  Plus,
  RotateCcw,
  Sparkles,
} from "lucide-react"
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
  const [expanded, setExpanded] = useState(
    () => window.matchMedia("(min-width: 960px)").matches
  )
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
        View source <span>{stamp(time)}</span>
      </summary>
      <div className="report-source-body">
        {frame && (
          <img
            src={frame.url}
            alt={`Recording frame near ${stamp(frame.time ?? 0)}`}
          />
        )}
        <div className="report-source-controls">
          <Button
            size="sm"
            variant="outline"
            disabled={!recording.artifacts?.some((a) => a.kind === "audio")}
            onClick={toggle}
          >
            {playing ? "Pause" : "Play"}
          </Button>
          <input
            aria-label="Source position"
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
          aria-label="Source transcript"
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
  const cache = useQueryClient()
  const base = `/api/recordings/${recording.id}/reports`
  const generationBase = `/api/recordings/${recording.id}/report-generation`
  const hasAudio = recording.has_audio !== false
  const [renameOpen, setRenameOpen] = useState(false)
  const [reportTitle, setReportTitle] = useState("")
  const [renameTarget, setRenameTarget] = useState<{
    id: string
    revision: number
  } | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const [createOpen, setCreateOpen] = useState(false)
  const [importOpen, setImportOpen] = useState(false)
  const [kind, setKind] = useState("summary")
  const [previousReportId, setPreviousReportId] = useState<string | null>(null)
  const [instruction, setInstruction] = useState("")
  const [focus, setFocus] = useState("")
  const taskText = kind === "custom" ? instruction.trim() : ""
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
  const [language, setLanguage] = useState(
    recording.language === "es" ? "es" : "en"
  )
  const [visuals, setVisuals] = useState(false)
  const includeVisuals = recording.has_video !== false && visuals
  const [start, setStart] = useState(0)
  const [end, setEnd] = useState(recording.duration ?? 0)
  const [draft, setDraft] = useState<Record<string, unknown> | null>(null)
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
  const active =
    latest && ["queued", "running"].includes(latest.state)
      ? latest
      : generation.data?.jobs.find((job) =>
          ["queued", "running"].includes(job.state)
        )
  const completedId = latest?.state === "completed" ? latest.report_id : null
  useEffect(() => {
    if (completedId)
      void cache.invalidateQueries({ queryKey: ["reports", recording.id] })
  }, [cache, completedId, recording.id])
  useEffect(() => {
    if (submitted)
      statusPanel.current?.scrollIntoView({
        behavior: "smooth",
        block: "nearest",
      })
  }, [submitted])
  const visibleReports = reports.data?.reports ?? []
  const selectedId = [selected, completedId, visibleReports[0]?.id].find((id) =>
    visibleReports.some((report) => report.id === id)
  )
  const rangeError =
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    start < 0 ||
    end <= start ||
    end > (recording.duration ?? 0)
      ? "Choose a time range inside the recording, with the end after the start."
      : ""
  const estimate = useQuery({
    queryKey: [
      "report-estimate",
      recording.id,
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
        body: JSON.stringify({
          kind,
          language,
          visuals: includeVisuals,
          start,
          end,
          ...estimateGuidance,
        }),
      }),
    enabled: createOpen && !rangeError && !estimatingGuidance,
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
    queryFn: () => request<Detail>(`${base}/${selectedId}`),
    enabled: !!selectedId,
  })
  const refresh = () => {
    for (const key of ["reports", "report", "report-generation"])
      void cache.invalidateQueries({ queryKey: [key, recording.id] })
  }
  const generationQueued = (job: Job) => {
    setSubmitted(job)
    rememberJob(job)
    setCreateOpen(false)
    setSelected(null)
    refresh()
  }
  const generate = useMutation({
    mutationFn: () =>
      request<Job>(generationBase, {
        method: "POST",
        body: JSON.stringify({
          previous_report_id: previousReportId,
          kind,
          instruction: taskText,
          focus: focusText,
          language,
          visuals: includeVisuals,
          start,
          end,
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
      if (!renameTarget) throw new Error("Open the rename dialog again.")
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
            : "Report download failed. Please try again."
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
          ? "Report archived. Use Show archived to restore it."
          : "Report restored."
      )
      await cache.invalidateQueries({ queryKey: ["reports", recording.id] })
      setSelected(variables.archived ? null : variables.id)
      refresh()
    },
  })
  const remove = useMutation({
    mutationFn: async () => {
      if (!deleteTarget) throw new Error("Choose a report to delete.")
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
      setSelected(null)
      setSubmitted(null)
      setLifecycleNotice("Report permanently deleted.")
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
  const saved = detail.data
  const groupedMedia = new Set(
    saved?.report.blocks
      ?.filter((block) =>
        ["actions", "calendar", "key_points"].includes(block.kind)
      )
      .flatMap((block) => block.item_ids) ?? []
  )
  const renderMedia = (item: Detail["report"]["items"][number]) => {
    if (!saved) return null
    return (
      <div key={item.id} className="report-inline-media">
        {item.citation_ids
          ?.map((id) => saved.report.citations.find((c) => c.id === id))
          .filter((c) => c?.kind === "image")
          .map(
            (c) =>
              c && (
                <figure key={c.id}>
                  <img
                    loading="lazy"
                    alt={`Supporting screenshot at ${stamp(c.interval.start)}`}
                    src={
                      c.evidence_id.startsWith("asset:")
                        ? `/api/recordings/${recording.id}/visual-evidence/${c.evidence_id.slice(6)}/media`
                        : `/api/recordings/${recording.id}/media/${c.evidence_id.slice(6)}`
                    }
                  />
                  <figcaption>
                    Source screen · {stamp(c.interval.start)}
                  </figcaption>
                </figure>
              )
          )}
        {saved.report.video_references
          ?.filter((v) => v.item_id === item.id)
          .map((v) => (
            <figure key={v.asset_id}>
              <video
                controls
                preload="none"
                aria-label={v.caption}
                src={`${base}/${saved.id}/clips/${v.asset_id}`}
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
  const load = async (file?: File) => {
    setDraft(null)
    setError("")
    if (!file) return
    try {
      if (file.size > 1024 ** 2)
        throw new Error("Choose a draft smaller than 1 MiB")
      const value: unknown = JSON.parse(await file.text())
      if (
        !value ||
        typeof value !== "object" ||
        Array.isArray(value) ||
        !("report" in value)
      )
        throw new Error("Choose a report draft JSON")
      setDraft(value as Record<string, unknown>)
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not read draft")
    }
  }
  return (
    <div
      className="reports-workspace"
      id="recording-reports-view"
      role="tabpanel"
    >
      <section
        className="report-document recording-reports"
        aria-label="Recording reports"
      >
        <div className="report-toolbar">
          <div className="report-picker">
            <FileText size={17} />
            {reports.data?.reports.length ? (
              <ValueSelect
                label="Select report"
                value={selectedId ?? ""}
                onChange={(id) => setSelected(id)}
                items={reports.data.reports.map((r) => ({
                  value: r.id,
                  label: `${r.title}${r.archived ? " · Archived" : ""} · ${new Date(r.created * 1000).toLocaleString()}${r.stale ? " · Stale" : ""}`,
                }))}
              />
            ) : (
              <strong>Reports</strong>
            )}
          </div>
          {canEdit && (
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
                setCreateOpen(true)
              }}
            >
              <Plus size={15} /> New
            </Button>
          )}
        </div>
        {((reports.data?.archived_count ?? 0) > 0 || showArchived) && (
          <label className="report-check report-archive-filter">
            <input
              type="checkbox"
              checked={showArchived}
              onChange={(event) => {
                setSelected(null)
                setShowArchived(event.target.checked)
              }}
            />{" "}
            Show archived ({reports.data?.archived_count ?? 0})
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
                  ? "Report queued"
                  : "Generating report"}
              </strong>
              <br />
              {active.stage}. Your draft will appear here when it is ready.
            </span>
            {canEdit && (
              <Button
                size="sm"
                variant="ghost"
                disabled={cancel.isPending}
                onClick={() => cancel.mutate()}
              >
                {cancel.isPending ? "Cancelling…" : "Cancel"}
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
              <strong>Your draft is ready.</strong> You can refine it or
              download it.
            </span>
            {latest.report_id &&
              visibleReports.some((report) => report.id === latest.report_id) &&
              selectedId !== latest.report_id && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => setSelected(latest.report_id)}
                >
                  Open draft
                </Button>
              )}
          </div>
        )}
        {!active && latest?.state === "cancelled" && (
          <div className="report-notice" role="status" ref={statusPanel}>
            Generation cancelled. No new draft was saved.
          </div>
        )}
        {latest?.state === "failed" && (
          <div className="report-notice" role="alert" ref={statusPanel}>
            <strong>Report could not be created.</strong>
            <p>
              {latest.error ?? "Generation stopped before a draft was saved."}
            </p>
            {latest.estimated_cost_usd > 0 && (
              <p>
                Estimated API usage: ${latest.estimated_cost_usd.toFixed(4)}. No
                draft was saved.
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
                    {retryGeneration.isPending ? "Retrying…" : "Retry"}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!!active || retryGeneration.isPending}
                    onClick={() => {
                      generate.reset()
                      setFormError("")
                      setCreateOpen(true)
                    }}
                  >
                    Edit request
                  </Button>
                </div>
                <p>
                  Retry uses the same settings. Additional API usage may apply.
                </p>
              </>
            )}
          </div>
        )}
        {[
          reports.error,
          detail.error,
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
          <p className="report-empty">Opening report…</p>
        ) : saved ? (
          <article className="report-body" ref={reportVideos}>
            <header>
              <span className="report-eyebrow">
                {saved.status === "reviewed"
                  ? "Checked by an editor"
                  : "AI draft · Not checked"}
                {saved.archived ? " · Archived" : ""}
                {saved.stale ? " · Source changed" : ""}
              </span>
              <div className="report-title-row">
                <h1>{saved.title}</h1>
                {canEdit && (
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label="Rename report"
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
                    Rename
                  </Button>
                )}
              </div>
              {saved.stale && (
                <p className="report-notice">
                  This report refers to an earlier source revision. Generate a
                  new draft before reviewing it.
                </p>
              )}
            </header>
            {saved.report.limitations?.map((l, i) => (
              <p key={i} className="report-limitation">
                {l}
              </p>
            ))}
            <ReportBlocks
              report={saved.report}
              renderMedia={renderMedia}
              renderItem={(item) => (
                <section className="report-section" key={item.id}>
                  <h2>
                    {item.kind === "action"
                      ? "Action"
                      : item.kind === "decision"
                        ? "Decision"
                        : item.kind === "question"
                          ? "Open question"
                          : item.kind === "chapter"
                            ? "Chapter"
                            : "Key point"}
                    {item.basis !== "explicit" && (
                      <small> · {item.basis}</small>
                    )}
                  </h2>
                  <p>{item.text}</p>
                  {(item.owner || item.due) && (
                    <p className="report-assignment">
                      {item.owner && <>Owner: {item.owner.text}</>}
                      {item.owner && item.due && " · "}
                      {item.due && <>Due: {item.due.text}</>}
                    </p>
                  )}
                  <div className="report-citations">
                    {item.citation_ids?.map((id) => {
                      const c = saved.report.citations.find((c) => c.id === id)!
                      return (
                        <Button
                          key={id}
                          size="sm"
                          variant="ghost"
                          onClick={() => seek(c.interval.start)}
                          aria-label={`View source at ${stamp(c.interval.start)}`}
                        >
                          {stamp(c.interval.start)} ·{" "}
                          {c.kind === "image" ? "Screen" : "Source"}
                        </Button>
                      )
                    })}
                  </div>
                  {!groupedMedia.has(item.id) && renderMedia(item)}
                </section>
              )}
            />
            <footer className="report-footer">
              {canEdit && hasAudio && generation.data?.enabled && (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={!!active || saved.stale}
                  onClick={() => {
                    generate.reset()
                    setFormError("")
                    setKind("custom")
                    setVisuals(true)
                    setInstruction("")
                    setPreviousReportId(saved.id)
                    setStart(saved.report.scope.start)
                    setEnd(saved.report.scope.end)
                    setCreateOpen(true)
                  }}
                >
                  Refine
                </Button>
              )}
              <Button
                size="sm"
                variant="outline"
                disabled={exportReport.isPending}
                onClick={() =>
                  exportReport.mutate({ id: saved.id, format: "html" })
                }
              >
                {exportReport.isPending
                  ? "Preparing download…"
                  : "Download report"}
              </Button>
              {canEdit && saved.status === "draft" && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={saved.stale || review.isPending}
                  onClick={() => review.mutate()}
                >
                  Mark checked by me
                </Button>
              )}
              {canEdit && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    archive.reset()
                    setManageOpen(true)
                  }}
                >
                  Manage report
                </Button>
              )}
            </footer>
            <details className="report-provenance">
              <summary>Report details</summary>
              <p>
                {saved.generator.name} ·{" "}
                {saved.generator.model ?? "Model unspecified"} ·{" "}
                {saved.report.coverage === "complete"
                  ? "Full transcript coverage"
                  : "Partial coverage"}
              </p>
              <p>
                Checking is optional: it records that an editor has read this
                draft. It does not run another AI check or unlock any feature.
                Download a single HTML document with embedded images; open it in
                a browser to print or save as PDF. Video playback stays in the
                app.{" "}
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={exportReport.isPending}
                  onClick={() =>
                    exportReport.mutate({ id: saved.id, format: "zip" })
                  }
                >
                  Download evidence ZIP
                </Button>
              </p>
            </details>
          </article>
        ) : (
          <div className="report-empty">
            <FileText size={32} />
            <h2>
              {active
                ? "Your report is being created."
                : !showArchived && (reports.data?.archived_count ?? 0) > 0
                  ? "All reports are archived."
                  : latest?.state === "failed"
                    ? "No draft was saved."
                    : hasAudio
                      ? "Turn this recording into something useful."
                      : "No transcript available."}
            </h2>
            <p>
              {active
                ? "You can leave this tab and return while generation continues."
                : latest?.state === "failed"
                  ? "You can edit your request above and try again when you are ready."
                  : !hasAudio
                    ? "This video has no audio track to use as report evidence."
                    : "Create a summary, an action list, or a cited report."}
            </p>
            {hasAudio && !generation.data?.enabled && canEdit && (
              <p>Report generation is not configured on this server yet.</p>
            )}
            {!canEdit && <p>Reports created by your team will appear here.</p>}
            {canEdit &&
              hasAudio &&
              generation.data?.enabled &&
              !active &&
              latest?.state !== "failed" && (
                <Button
                  onClick={() => {
                    generate.reset()
                    setFormError("")
                    setPreviousReportId(null)
                    setCreateOpen(true)
                  }}
                >
                  <Sparkles size={15} /> Create a report
                </Button>
              )}
          </div>
        )}
        {canEdit && (
          <details className="report-advanced">
            <summary>More options</summary>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                save.reset()
                setImportOpen(true)
              }}
            >
              Import draft
            </Button>
          </details>
        )}
      </section>
      {source}
      <Dialog open={manageOpen} onOpenChange={setManageOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Manage report</DialogTitle>
          </DialogHeader>
          <p>
            Archive hides this report from the default list. You can restore it
            at any time using Show archived.
          </p>
          <Button
            disabled={archive.isPending || !saved}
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
              ? "Saving…"
              : saved?.archived
                ? "Restore report"
                : "Archive report"}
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
            Delete permanently…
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
            <DialogTitle>Permanently delete report?</DialogTitle>
          </DialogHeader>
          <p>
            <strong>THIS IS IRREVERSIBLE.</strong> This deletes “
            {deleteTarget?.title}” and cannot be undone in the app. Your
            recording, transcript and source media will remain.
          </p>
          {remove.error && <p role="alert">{remove.error.message}</p>}
          <Button
            variant="outline"
            disabled={remove.isPending}
            onClick={() => setDeleteTarget(null)}
          >
            Keep report
          </Button>
          <Button
            variant="destructive"
            disabled={remove.isPending}
            onClick={() => remove.mutate()}
          >
            {remove.isPending ? "Deleting…" : "Delete forever"}
          </Button>
        </DialogContent>
      </Dialog>
      <Dialog open={renameOpen} onOpenChange={setRenameOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Rename report</DialogTitle>
          </DialogHeader>
          <form
            onSubmit={(event) => {
              event.preventDefault()
              if (reportTitle.trim()) rename.mutate()
            }}
          >
            <label>
              Report name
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
              disabled={!reportTitle.trim() || rename.isPending}
            >
              {rename.isPending ? "Saving…" : "Save name"}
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
              {previousReportId ? "Refine report" : "Create a report"}
            </DialogTitle>
          </DialogHeader>
          <form
            noValidate
            aria-busy={generate.isPending}
            onSubmit={(e) => {
              e.preventDefault()
              if (generate.isPending) return
              setFormError("")
              if (kind === "custom" && !instruction.trim()) {
                setFormError("Describe what this report should do.")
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
            <label>
              What would you like?
              <ValueSelect
                label="Report type"
                value={kind}
                disabled={generate.isPending}
                onChange={(value) => {
                  setKind(value)
                  setVisuals(value === "report" || value === "custom")
                }}
                items={[
                  { value: "summary", label: "Summary" },
                  { value: "actions", label: "Action list" },
                  {
                    value: "report",
                    label:
                      recording.has_video === false
                        ? "Report"
                        : "Visual report",
                  },
                  { value: "custom", label: "Custom request" },
                ]}
              />
            </label>
            {kind === "custom" && (
              <label>
                What should this report do?
                <textarea
                  ref={instructionInput}
                  aria-label="What should this report do?"
                  required
                  maxLength={2000}
                  rows={4}
                  value={instruction}
                  disabled={generate.isPending}
                  onChange={(e) => setInstruction(e.target.value)}
                  placeholder="For example: write a step-by-step implementation guide with decisions, trade-offs, and unresolved questions."
                />
              </label>
            )}
            <label>
              Questions, figures or comments{" "}
              <span className="muted">Optional</span>
              <textarea
                aria-label="Questions, figures or comments"
                maxLength={2000}
                rows={3}
                value={focus}
                disabled={generate.isPending}
                onChange={(e) => setFocus(e.target.value)}
                placeholder="What budget was approved? Include the currency and distinguish the final amount from the initial estimate."
              />
            </label>
            <label>
              Language
              <ValueSelect
                label="Report language"
                value={language}
                disabled={generate.isPending}
                onChange={setLanguage}
                items={[
                  { value: "en", label: "English" },
                  { value: "es", label: "Spanish" },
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
                Let the agent inspect and embed relevant screenshots and clips
              </label>
            )}
            <details ref={rangeDetails}>
              <summary>Choose a time range</summary>
              <div className="report-range">
                <label>
                  From (seconds)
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
                  To (seconds)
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
            <p className="muted">
              Selected transcript passages and inspected images are sent to
              OpenAI. The result is saved as a draft.
            </p>
            <div className="report-notice" role="status" aria-live="polite">
              {estimatingGuidance || estimate.isFetching ? (
                "Estimating cost…"
              ) : estimate.data ? (
                <>
                  <strong>
                    Estimated cost: $
                    {estimate.data.estimated_cost_usd.toFixed(3)}
                  </strong>
                  <p className="muted">
                    Typical range ${estimate.data.low_usd.toFixed(3)}–$
                    {estimate.data.high_usd.toFixed(3)}. Actual usage may vary.
                    This estimate is not a spending cap.
                  </p>
                  {estimate.data.cached_batches > 0 && (
                    <p className="muted">
                      Reusing saved transcript readings to reduce cost.
                    </p>
                  )}
                  {estimate.data.allowance_warning && (
                    <p>
                      This may exceed the server’s monthly cost guideline.
                      Generation can still continue.
                    </p>
                  )}
                  {estimate.data.hard_limit_warning && (
                    <p>
                      A configured hard limit may prevent this report from
                      finishing. Ask an administrator to review the limits.
                    </p>
                  )}
                </>
              ) : estimate.error ? (
                "Cost estimate unavailable. You can still generate a draft; actual usage will be shown."
              ) : (
                "Choose a valid time range to estimate cost."
              )}
            </div>
            {formError && <p role="alert">{formError}</p>}
            {generate.error && (
              <p role="alert">
                Could not queue the report: {generate.error.message}. Your
                request has been kept.
              </p>
            )}
            {generate.isPending && (
              <p role="status" aria-live="polite">
                Sending your request…
              </p>
            )}
            <Button type="submit" disabled={generate.isPending || !!active}>
              {generate.isPending && (
                <LoaderCircle className="spin" size={15} aria-hidden="true" />
              )}
              {generate.isPending ? "Sending…" : "Generate draft"}
            </Button>
          </form>
        </DialogContent>
      </Dialog>
      <Dialog open={importOpen} onOpenChange={setImportOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Import report draft</DialogTitle>
          </DialogHeader>
          <Input
            aria-label="Import report draft"
            type="file"
            accept="application/json,.json"
            onChange={(e) => void load(e.target.files?.[0])}
          />
          {(error || save.error) && (
            <p role="alert">{error || save.error?.message}</p>
          )}
          <Button
            disabled={!draft || save.isPending}
            onClick={() => save.mutate()}
          >
            Save draft
          </Button>
        </DialogContent>
      </Dialog>
    </div>
  )
}
