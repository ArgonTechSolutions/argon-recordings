import { useTranslation } from "@/lib/i18n"
import { useEffect, useRef, useState } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { ValueSelect } from "@/components/value-select"
import { request, type Recording, type Health } from "@/lib/api"
import type { components } from "@/lib/schema"

export type Speakers = components["schemas"]["SpeakersSnapshot"]
type Evidence = components["schemas"]["EvidenceSnapshot"]
const stamp = (t: number) =>
  `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`

export function SpeakerReview({
  recording,
  state,
  canEdit,
  time,
  seek,
  filter,
  setFilter,
  health,
  pausePlayback,
}: {
  recording: Recording
  state?: Speakers
  canEdit: boolean
  time: number
  seek: (t: number) => void
  filter: string
  setFilter: (v: string) => void
  health?: Health
  pausePlayback: () => void
}) {
  const t = useTranslation()
  const [editorOpen, setEditorOpen] = useState(false)
  const previewAudio = useRef<HTMLAudioElement | null>(null)
  const stopTimer = useRef<number | null>(null)
  const [previewing, setPreviewing] = useState<string | null>(null)
  useEffect(
    () => () => {
      if (stopTimer.current !== null) window.clearTimeout(stopTimer.current)
      previewAudio.current?.pause()
      previewAudio.current = null
    },
    []
  )
  const stopPreview = () => {
    if (stopTimer.current !== null) window.clearTimeout(stopTimer.current)
    stopTimer.current = null
    previewAudio.current?.pause()
    previewAudio.current = null
    setPreviewing(null)
  }
  const playSample = (speakerId: string, start: number, end: number) => {
    stopPreview()
    pausePlayback()
    const audio = new Audio(base + "/media/audio.wav")
    previewAudio.current = audio
    setPreviewing(speakerId)
    const finish = () => {
      if (previewAudio.current === audio) stopPreview()
    }
    audio.addEventListener(
      "loadedmetadata",
      () => {
        if (previewAudio.current !== audio) return
        audio.currentTime = start
        void audio.play().catch(finish)
        stopTimer.current = window.setTimeout(
          finish,
          Math.min(5000, Math.max(1, (end - start) * 1000))
        )
      },
      { once: true }
    )
    audio.addEventListener("ended", finish, { once: true })
    audio.addEventListener("error", finish, { once: true })
  }
  const cache = useQueryClient()
  const base = `/api/recordings/${recording.id}`
  const evidence = useQuery({
    queryKey: ["evidence", recording.id],
    queryFn: () => request<Evidence>(base + "/evidence"),
  })
  const [start, setStart] = useState(0),
    [end, setEnd] = useState(0)
  const [target, setTarget] = useState("unknown")
  const [min, setMin] = useState(1),
    [max, setMax] = useState(16)
  const [renames, setRenames] = useState<Record<string, string>>({})
  const [newName, setNewName] = useState("")
  const change = useMutation({
    mutationFn: async ({
      action,
      id,
    }: {
      action:
        | "create"
        | "rename"
        | "assign"
        | "reset"
        | "undo"
        | "analyze"
        | "cancel"
        | "more"
      id?: string
    }) => {
      if (action === "more") {
        const query = new URLSearchParams({
          passage_offset: String(
            state!.next_passage_offset ?? state!.passages.length
          ),
          turn_offset: String(state!.next_turn_offset ?? state!.turns.length),
          expected_revision: String(state!.revision),
          expected_transcript_revision: String(state!.transcript_revision),
        })
        const next = await request<Speakers>(base + "/speakers?" + query)
        cache.setQueryData(["speakers", recording.id], {
          ...next,
          passages: [...state!.passages, ...next.passages],
          turns: [...state!.turns, ...next.turns],
        })
        return
      }
      const expected = {
        expected_revision: state?.revision ?? 0,
        expected_source_sha256: evidence.data?.source_sha256,
      }
      if (action === "create") {
        const speaker = await request<{ id: string }>(base + "/speakers", {
          method: "POST",
          body: JSON.stringify({ ...expected, label: newName.trim() }),
        })
        setNewName("")
        setTarget(speaker.id)
        return
      }
      if (action === "analyze")
        return request(base + "/diarization", {
          method: "POST",
          body: JSON.stringify({
            reference: {
              recording_id: recording.id,
              source_sha256: evidence.data!.source_sha256,
              interval: { start: 0, end: recording.duration },
              versions: evidence.data!.versions,
            },
            options: { min_speakers: min, max_speakers: max },
          }),
        })
      if (action === "cancel")
        return request(
          base + `/diarization/${recording.speaker_job!.id}/cancel`,
          { method: "POST" }
        )
      const path =
        action === "rename"
          ? `/speakers/${id}`
          : action === "assign"
            ? "/speaker-overrides"
            : action === "reset"
              ? `/speaker-overrides/${id}/reset`
              : "/speakers/undo"
      return request(base + path, {
        method: action === "rename" ? "PUT" : "POST",
        body: JSON.stringify({
          ...expected,
          ...(action === "rename"
            ? {
                label:
                  renames[id!] ??
                  state!.speakers.find((s) => s.id === id)!.label,
              }
            : {}),
          ...(action === "assign"
            ? {
                override: {
                  interval: { start, end },
                  speaker: target === "unknown" ? null : target,
                },
              }
            : {}),
        }),
      })
    },
    onSuccess: (_, variables) => {
      if (variables.action !== "more") {
        void cache.invalidateQueries({ queryKey: ["speakers", recording.id] })
        void cache.invalidateQueries({ queryKey: ["evidence", recording.id] })
        void cache.invalidateQueries({
          queryKey: ["recordings", recording.project_id],
        })
      }
    },
    onError: () => {
      void cache.invalidateQueries({ queryKey: ["speakers", recording.id] })
      void cache.invalidateQueries({ queryKey: ["evidence", recording.id] })
    },
  })
  const busy = change.isPending || !state || !evidence.data?.source_sha256
  const job = recording.speaker_job
  const active = job?.state === "queued" || job?.state === "running"
  const rangeForm = useRef<HTMLFormElement>(null)
  const stats = (state?.speakers ?? []).map((s) => {
    const turns = state!.turns.filter((turn) => turn.speaker === s.id)
    const duration = turns.reduce((sum, turn) => sum + turn.end - turn.start, 0)
    const brief =
      !state!.stale &&
      state!.next_turn_offset === null &&
      turns.length > 0 &&
      duration < 2 &&
      turns.every((turn) => turn.end - turn.start < 1)
    return { ...s, turns, duration, brief }
  })
  const names = stats.sort(
    (a, b) => Number(a.brief) - Number(b.brief) || b.duration - a.duration
  )
  const main = names.filter((s) => !s.brief)
  const brief = names.filter((s) => s.brief)
  const chooseTurn = (from: number, to: number) => {
    setStart(Number(from.toFixed(3)))
    setEnd(Number(to.toFixed(3)))
    setTarget("unknown")
    rangeForm.current?.scrollIntoView({ block: "center" })
    rangeForm.current
      ?.querySelector<HTMLInputElement>("input")
      ?.focus({ preventScroll: true })
  }
  const nameForm = (s: (typeof names)[number]) => (
    <form
      className="speaker-actions"
      key={s.id}
      onSubmit={(e) => {
        e.preventDefault()
        change.mutate({ action: "rename", id: s.id })
      }}
    >
      <label>
        <Input
          aria-label={t("Name for {label}", { label: s.label })}
          value={renames[s.id] ?? s.label}
          maxLength={80}
          onChange={(e) => setRenames({ ...renames, [s.id]: e.target.value })}
        />
      </label>
      <Button
        size="sm"
        variant="outline"
        disabled={
          busy || !renames[s.id]?.trim() || renames[s.id]?.trim() === s.label
        }
        type="submit"
      >
        {t("Save name")}
      </Button>
      {(() => {
        const turns = s.turns
        const longest = turns.reduce<(typeof turns)[number] | undefined>(
          (best, turn) =>
            !best || turn.end - turn.start > best.end - best.start
              ? turn
              : best,
          undefined
        )
        return (
          <div className="speaker-sample">
            <span>
              {turns.length === 1
                ? t("1 turn")
                : t("{count} turns", { count: turns.length })}
              {longest
                ? ` · ${t("Longest {duration}s", { duration: Number((longest.end - longest.start).toFixed(2)) })}`
                : ""}
            </span>
            {longest && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() =>
                  previewing === s.id
                    ? stopPreview()
                    : playSample(
                        s.id,
                        Math.max(0, longest.start - (s.brief ? 1 : 0)),
                        longest.end + (s.brief ? 1 : 0)
                      )
                }
              >
                {previewing === s.id ? t("Stop sample") : t("Listen to sample")}
              </Button>
            )}
            {longest && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => {
                  stopPreview()
                  setEditorOpen(false)
                  seek(longest.start)
                }}
              >
                {t("Go to longest turn")}
              </Button>
            )}
            {s.brief &&
              turns.map((turn) => (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  key={turn.start}
                  onClick={() => chooseTurn(turn.start, turn.end)}
                >
                  {t("Correct at {time}", { time: stamp(turn.start) })}
                </Button>
              ))}
          </div>
        )
      })()}
    </form>
  )
  const rangeValid =
    Number.isFinite(start) &&
    Number.isFinite(end) &&
    start >= 0 &&
    end > start &&
    end <= (recording.duration ?? 0)
  return (
    <section className="speaker-review" aria-label={t("Speakers")}>
      <div className="speaker-actions">
        <ValueSelect
          label={t("Filter speaker")}
          value={filter}
          items={[
            { value: "all", label: t("All speakers") },
            { value: "unknown", label: t("Unknown") },
            ...names.map((s) => ({ value: s.id, label: s.label })),
          ]}
          onChange={setFilter}
        />
      </div>
      {!state?.stale && state?.model?.endsWith(":per-clip-identities") && (
        <p>
          {t(
            "Speaker labels restart in each audio clip. The same person can appear under several labels."
          )}
        </p>
      )}
      {job && job.state !== "completed" && (
        <p role="status">
          {job.state === "running"
            ? t("Analyzing speakers…")
            : job.state === "queued"
              ? t("Speaker analysis queued")
              : job.state === "failed"
                ? job.error && t.label(job.error)
                : job.state === "cancelled"
                  ? t("Speaker analysis cancelled")
                  : t("Speaker analysis complete")}
        </p>
      )}
      {state?.stale && (
        <p role="status">
          {t("Speaker analysis needs refreshing after transcript changes.")}
        </p>
      )}
      {canEdit && (
        <Dialog
          open={editorOpen}
          onOpenChange={(v) => {
            if (!v) stopPreview()
            setEditorOpen(v)
          }}
        >
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              setStart(time)
              setEnd(Math.min(time + 10, recording.duration ?? 0))
              setEditorOpen(true)
            }}
          >
            {t("Edit speakers")}
          </Button>
          <DialogContent
            className="speaker-dialog"
            aria-describedby={undefined}
          >
            <DialogHeader>
              <DialogTitle>{t("Edit speakers")}</DialogTitle>
            </DialogHeader>
            <section className="speaker-editor-section">
              <p>
                {t(
                  "Listen to a sample before naming a speaker. Several labels can belong to one person."
                )}
              </p>
              {main.map(nameForm)}
              {!!brief.length && (
                <details className="speaker-editor-advanced">
                  <summary>
                    {t("Brief labels to review ({count})", {
                      count: brief.length,
                    })}
                  </summary>
                  <p>
                    {t(
                      "Each label has under two seconds of speech in sub-second turns. Listen in context before assigning a turn."
                    )}
                  </p>
                  {brief.map(nameForm)}
                </details>
              )}
              <details className="speaker-editor-advanced" open={!names.length}>
                <summary>{t("New speaker")}</summary>
                <form
                  className="speaker-actions"
                  onSubmit={(e) => {
                    e.preventDefault()
                    if (newName.trim()) change.mutate({ action: "create" })
                  }}
                >
                  <label>
                    {t("New speaker")}
                    <Input
                      aria-label={t("New speaker name")}
                      value={newName}
                      maxLength={80}
                      onChange={(e) => setNewName(e.target.value)}
                    />
                  </label>
                  <Button
                    type="submit"
                    size="sm"
                    disabled={busy || !newName.trim()}
                  >
                    {t("Add speaker")}
                  </Button>
                </form>
              </details>
              <h3>{t("Correct speaker ranges")}</h3>
              {
                <form
                  ref={rangeForm}
                  onSubmit={(e) => {
                    e.preventDefault()
                    if (rangeValid) change.mutate({ action: "assign" })
                  }}
                >
                  <div className="speaker-actions">
                    <label>
                      {t("From (s)")}
                      <Input
                        aria-label={t("Speaker range start")}
                        type="number"
                        min={0}
                        step="any"
                        value={start}
                        onChange={(e) => setStart(Number(e.target.value))}
                      />
                    </label>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        setStart(time)
                        if (end <= time)
                          setEnd(Math.min(recording.duration ?? time, time + 1))
                      }}
                    >
                      {t("From here")}
                    </Button>
                    <label>
                      {t("To (s)")}
                      <Input
                        aria-label={t("Speaker range end")}
                        type="number"
                        min={start}
                        max={recording.duration ?? 0}
                        step="any"
                        value={end}
                        onChange={(e) => setEnd(Number(e.target.value))}
                      />
                    </label>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => setEnd(time)}
                    >
                      {t("To here")}
                    </Button>
                  </div>
                  <div className="speaker-actions">
                    <ValueSelect
                      label={t("Assign speaker")}
                      value={target}
                      onChange={setTarget}
                      items={[
                        { value: "unknown", label: t("Unknown") },
                        ...names.map((s) => ({ value: s.id, label: s.label })),
                      ]}
                    />
                    <Button
                      type="submit"
                      size="sm"
                      disabled={busy || !rangeValid}
                    >
                      {t("Assign range")}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => change.mutate({ action: "undo" })}
                    >
                      {t("Undo speaker edit")}
                    </Button>
                  </div>
                </form>
              }
            </section>
            <details className="speaker-editor-advanced">
              <summary>{t("Automatic speaker analysis")}</summary>
              <div className="speaker-actions">
                <label>
                  {t("Min speakers")}
                  <Input
                    aria-label={t("Minimum speakers")}
                    type="number"
                    min={1}
                    max={32}
                    value={min}
                    onChange={(e) => setMin(Number(e.target.value))}
                  />
                </label>
                <label>
                  {t("Max speakers")}
                  <Input
                    aria-label={t("Maximum speakers")}
                    type="number"
                    min={min}
                    max={32}
                    value={max}
                    onChange={(e) => setMax(Number(e.target.value))}
                  />
                </label>
                <Button
                  size="sm"
                  disabled={
                    busy ||
                    active ||
                    !health?.diarization_available ||
                    !Number.isInteger(min) ||
                    !Number.isInteger(max) ||
                    min < 1 ||
                    max < min ||
                    max > 32
                  }
                  onClick={() => change.mutate({ action: "analyze" })}
                >
                  {t("Analyze speakers")}
                </Button>
                {active && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => change.mutate({ action: "cancel" })}
                  >
                    {t("Cancel analysis")}
                  </Button>
                )}
              </div>
              {!health?.diarization_available && (
                <p>{t("No speaker-analysis worker is available.")}</p>
              )}
            </details>
          </DialogContent>
        </Dialog>
      )}
      {!!state?.overrides.length && (
        <ul>
          {state.overrides.slice(-100).map((o) => (
            <li key={o.id}>
              <button onClick={() => seek(o.interval.start)}>
                {stamp(o.interval.start)}–{stamp(o.interval.end)} ·{" "}
                {names.find((s) => s.id === o.speaker)?.label ?? t("Unknown")}
              </button>
              {canEdit && (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => change.mutate({ action: "reset", id: o.id })}
                >
                  {t("Reset range")}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {(state?.next_passage_offset !== null ||
        state?.next_turn_offset !== null) &&
        state && (
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => change.mutate({ action: "more" })}
          >
            {t("Load more speaker data")}
          </Button>
        )}
      {change.isError && <p role="alert">{change.error.message}</p>}
    </section>
  )
}
