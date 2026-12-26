import { Toast } from "@base-ui/react/toast"
import {
  ArrowLeft,
  Save,
  Merge,
  ChevronRight,
  ChevronLeft,
  UserRoundPen,
  AudioLines,
  Check,
  LoaderCircle,
  ListFilter,
  MessageCircle,
  UserPlus,
  Play,
  Square,
  Undo2,
  Users,
} from "lucide-react"
import { useTranslation } from "@/lib/i18n"
import { useEffect, useRef, useState } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { PromiseButton } from "@/components/ui/promise-button"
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
type NameBatch = components["schemas"]["ReportNameBatch-Output"]
type Evidence = components["schemas"]["EvidenceSnapshot"]
const stamp = (t: number) =>
  `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`

function SavedClipToast({
  onUndo,
  busy,
}: {
  onUndo: () => void
  busy: boolean
}) {
  const t = useTranslation()
  const { add, toasts } = Toast.useToastManager()
  useEffect(() => {
    add({ id: "clip-saved", timeout: 5000 })
  }, [add])
  return (
    <Toast.Viewport
      className="clip-toast-viewport"
      aria-label={t("Notifications")}
    >
      {toasts.map((toast) => (
        <Toast.Root key={toast.id} toast={toast} className="clip-toast">
          <Toast.Title>
            <Check aria-hidden="true" />
            {t("Saved")}
          </Toast.Title>
          <Toast.Action disabled={busy} aria-busy={busy} onClick={onUndo}>
            {t("Undo")}
          </Toast.Action>
        </Toast.Root>
      ))}
    </Toast.Viewport>
  )
}

function SampleButton({
  playing,
  onPlay,
  onStop,
}: {
  playing: boolean
  onPlay: () => void
  onStop: () => void
}) {
  const t = useTranslation()
  return (
    <button
      type="button"
      className="guide-play"
      onClick={playing ? onStop : onPlay}
    >
      {playing ? (
        <>
          <Square />
          {t("Stop sample")}
        </>
      ) : (
        <>
          <Play />
          {t("Listen to sample")}
        </>
      )}
    </button>
  )
}

export function SpeakerReview({
  recording,
  state: incomingState,
  canEdit,
  time,
  seek,
  filter,
  setFilter,
  health,
  pausePlayback,
  segments,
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
  segments: components["schemas"]["Transcript"]["segments"]
}) {
  const t = useTranslation()
  // A refreshed list can remove a reviewed clip before its confirmation is shown.
  const [heldState, setHeldState] = useState<Speakers>()
  const state = heldState ?? incomingState
  const holdEditor = (running: boolean) =>
    setHeldState(running ? state : undefined)
  type Screen =
    "review" | "menu" | "voices" | "name" | "assign" | "new" | "reports"
  const [screen, setScreen] = useState<Screen>("menu")
  const [reviewFrom, setReviewFrom] = useState<"menu" | "voices">("menu")
  const [voice, setVoice] = useState("")
  const [addingFrom, setAddingFrom] = useState<Screen>("menu")
  const [message, setMessage] = useState("")
  const [editorOpen, setEditorOpen] = useState(false)
  const previewAudio = useRef<HTMLAudioElement | null>(null)
  const stopTimer = useRef<number | null>(null)
  const [buffering, setBuffering] = useState(false)
  const [audioFailed, setAudioFailed] = useState(false)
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
    setBuffering(false)
    setAudioFailed(false)
  }
  const playSample = (speakerId: string, start: number, end: number) => {
    stopPreview()
    pausePlayback()
    const audio = new Audio(base + "/media/audio.wav")
    previewAudio.current = audio
    setPreviewing(speakerId)
    setBuffering(true)
    const finish = () => {
      if (previewAudio.current === audio) stopPreview()
    }
    const fail = () => {
      if (previewAudio.current !== audio) return
      stopPreview()
      setAudioFailed(true)
    }
    audio.addEventListener(
      "loadedmetadata",
      () => {
        if (previewAudio.current !== audio) return
        audio.currentTime = start
        void audio
          .play()
          .then(() => {
            if (previewAudio.current !== audio) return
            setBuffering(false)
            stopTimer.current = window.setTimeout(
              finish,
              Math.min(5000, Math.max(1, (end - start) * 1000))
            )
          })
          .catch(fail)
      },
      { once: true }
    )
    audio.addEventListener("ended", finish, { once: true })
    audio.addEventListener("error", fail, { once: true })
  }
  const cache = useQueryClient()
  const base = `/api/recordings/${recording.id}`
  const evidence = useQuery({
    queryKey: ["evidence", recording.id],
    queryFn: () => request<Evidence>(base + "/evidence"),
  })
  const [start, setStart] = useState(0),
    [end, setEnd] = useState(0)
  const [savedClip, setSavedClip] = useState<{
    revision: number
    start: number
    end: number
    speaker: string
  } | null>(null)
  const [target, setTarget] = useState("")
  const [min, setMin] = useState(1),
    [max, setMax] = useState(16)
  const [renames, setRenames] = useState<Record<string, string>>({})
  const [newName, setNewName] = useState("")
  const batchUrl = base + "/reports/name-updates/batch"
  const [batch, setBatch] = useState<NameBatch>()
  function refreshReports() {
    for (const key of [
      "reports",
      "report",
      "report-version",
      "report-versions",
      "report-proposals",
      "report-estimate",
    ])
      void cache.invalidateQueries({ queryKey: [key, recording.id] })
    void cache.invalidateQueries({
      queryKey: ["recordings", recording.project_id],
    })
  }
  const updateReports = useMutation({
    mutationFn: (preview: NameBatch) =>
      request<NameBatch>(batchUrl, {
        method: "POST",
        body: JSON.stringify(preview),
      }),
    retry: false,
    onSettled: refreshReports,
  })
  const change = useMutation({
    mutationFn: async ({
      action,
      id,
      destination,
    }: {
      action:
        | "merge"
        | "create"
        | "rename"
        | "assign"
        | "reset"
        | "undo"
        | "analyze"
        | "cancel"
        | "more"
      id?: string
      destination?: string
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
      if (action === "merge") {
        stopPreview()
        return request(base + "/speakers/merge", {
          method: "POST",
          body: JSON.stringify({ ...expected, source: id, destination }),
        })
      }
      if (action === "assign") {
        const override = {
          interval: { start, end },
          speaker: target === "unknown" ? null : target,
        }
        const saved = await request<{ id: string }>(
          base + "/speaker-overrides",
          {
            method: "POST",
            body: JSON.stringify({ ...expected, override }),
          }
        )
        // The server increments the revision once per accepted assignment.
        // Keep a newer event-stream snapshot if another edit already arrived.
        const queryKey = ["speakers", recording.id]
        await cache.cancelQueries({ queryKey })
        cache.setQueryData<Speakers>(queryKey, (previous) => {
          if (!previous || previous.revision !== expected.expected_revision)
            return previous
          return {
            ...previous,
            revision: previous.revision + 1,
            overrides: [...previous.overrides, { ...override, id: saved.id }],
          }
        })
        return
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
        }),
      })
    },
    onSuccess: async (_, variables) => {
      if (variables.action !== "more") {
        const speakers = cache.invalidateQueries({
          queryKey: ["speakers", recording.id],
        })
        void cache.invalidateQueries({ queryKey: ["evidence", recording.id] })
        refreshReports()
        if (variables.action !== "assign") await speakers
      }
    },
    onError: () => {
      void cache.invalidateQueries({ queryKey: ["speakers", recording.id] })
      void cache.invalidateQueries({ queryKey: ["evidence", recording.id] })
    },
  })
  const saving = !!heldState || change.isPending || updateReports.isPending
  const finishChange = (action: "assign" | "rename" | "create" | "undo") => {
    stopPreview()
    setRenames({})
    setMessage(
      action === "undo"
        ? t("Last change undone")
        : action === "create"
          ? t("Speaker added")
          : t("Changes saved")
    )
    if (screen === "review" || (screen === "voices" && action === "undo")) {
      setTarget("")
      return
    }
    setScreen(
      action === "rename" ? "voices" : action === "create" ? addingFrom : "menu"
    )
  }
  const busy = saving || !state || !evidence.data?.source_sha256
  const undoButton = (compact = false) => (
    <PromiseButton
      icon={Undo2}
      label={compact ? t("Undo") : t("Undo speaker edit")}
      aria-label={t("Undo speaker edit")}
      disabled={busy}
      action={() => change.mutateAsync({ action: "undo" })}
      onBusyChange={holdEditor}
      onSuccess={() => finishChange("undo")}
    />
  )
  const job = recording.speaker_job
  const active = job?.state === "queued" || job?.state === "running"

  const stats = (state?.speakers ?? []).map((s) => {
    const turns = state!.turns.filter((turn) => turn.speaker === s.id)
    const duration = turns.reduce((sum, turn) => sum + turn.end - turn.start, 0)
    const brief =
      !state!.stale &&
      state!.next_turn_offset === null &&
      turns.length > 0 &&
      duration < 2 &&
      turns.every((turn) => turn.end - turn.start < 1)
    const number = /^Speaker (\d+)$/.exec(s.label)?.[1]
    return {
      ...s,
      label: number ? t("Speaker {number}", { number }) : s.label,
      turns,
      duration,
      brief,
      named: !number,
    }
  })
  const groups = new Map<string, typeof stats>()
  for (const person of stats) {
    if (!person.named) continue
    const key = person.label
      .normalize("NFC")
      .trim()
      .replace(/\s+/g, " ")
      .toLowerCase()
    const group = groups.get(key) ?? []
    group.push(person)
    groups.set(key, group)
  }
  const duplicates = [...groups.values()].filter((group) => group.length > 1)
  const displayNames = new Map<string, string>()
  for (const group of duplicates) {
    group.forEach((person, index) =>
      displayNames.set(
        person.id,
        t("{name} · Voice {number}", { name: person.label, number: index + 1 })
      )
    )
  }
  const names = stats
    .map((person) => ({
      ...person,
      display: displayNames.get(person.id) ?? person.label,
    }))
    .sort(
      (a, b) => Number(a.brief) - Number(b.brief) || b.duration - a.duration
    )
  const main = names.filter((s) => !s.brief)
  // Automatic turns are immutable. Never offer a manually reviewed range again.
  const clips = names
    .flatMap((s) =>
      s.brief
        ? s.turns.flatMap((turn) => {
            const covered = state?.overrides.some(
              ({ interval }) =>
                interval.start < turn.end && interval.end > turn.start
            )
            return covered ? [] : [{ ...turn, label: s.display }]
          })
        : []
    )
    .sort((a, b) => a.start - b.start)
  const clipIndex = clips.findIndex(
    (clip) => clip.start === start && clip.end === end && clip.speaker === voice
  )
  const clip = clips[clipIndex]
  const nextClip =
    clip &&
    (clips.find((c) => c.start >= end) ?? clips.find((c) => c.end <= start))
  const finishAssignment = () => {
    if (screen === "review" && nextClip && state) {
      reviewClip(clips.indexOf(nextClip))
      setSavedClip({ revision: state.revision + 1, start, end, speaker: voice })
    } else finishChange("assign")
  }
  const show = (next: Screen) => {
    stopPreview()
    setMessage("")
    setSavedClip(null)
    change.reset()
    setScreen(next)
  }
  const reviewClip = (index: number) => {
    const next = clips[index]
    if (!next) return
    if (screen === "voices" || screen === "menu") setReviewFrom(screen)
    setVoice(next.speaker)
    setStart(next.start)
    setEnd(next.end)
    setTarget("")
    show("review")
  }
  const mergeRow = (person: (typeof stats)[number]) => {
    const sample =
      person.turns[0] ??
      state?.overrides.find((o) => o.speaker === person.id)?.interval
    return (
      <div className="voice-row" key={person.id}>
        <strong>{displayNames.get(person.id)}</strong>
        {sample && (
          <SampleButton
            playing={previewing === person.id}
            onStop={stopPreview}
            onPlay={() =>
              playSample(
                person.id,
                Math.max(0, sample.start - 1),
                sample.end + 1
              )
            }
          />
        )}
      </div>
    )
  }
  const mergeChoices = duplicates.map(([keep, ...others]) => (
    <details key={keep.id} className="speaker-merge">
      <summary>{t("Same person? {name}", { name: keep.label })}</summary>
      <p>
        {t(
          "Listen to both voices. Merging assigns all their passages to one person in this recording. You can undo it."
        )}
      </p>
      {[keep, ...others].map(mergeRow)}
      {others.map((source, index) => (
        <PromiseButton
          key={source.id}
          icon={Merge}
          label={
            others.length === 1
              ? t("Merge both voices")
              : t("Merge voice {number} with voice 1", { number: index + 2 })
          }
          disabled={busy}
          pendingLabel={t("Saving…")}
          action={() =>
            change.mutateAsync({
              action: "merge",
              id: source.id,
              destination: keep.id,
            })
          }
          onBusyChange={holdEditor}
          onSuccess={() => {
            if (filter === source.id) setFilter(keep.id)
            if (target === source.id) setTarget(keep.id)
            if (voice === source.id) setVoice(keep.id)
            setMessage(t("Voices merged"))
          }}
        />
      ))}
    </details>
  ))
  const reviewChoice = clips.length > 0 && (
    <button className="guide-choice" onClick={() => reviewClip(0)}>
      <AudioLines />
      <span>
        <b>{t("Review short clips ({count})", { count: clips.length })}</b>
        <small>{t("Listen and match each clip to a speaker.")}</small>
      </span>
      <ChevronRight />
    </button>
  )
  const add = () => {
    setNewName("")
    setAddingFrom(screen)
    show("new")
  }
  const chooseTurn = (from: number, to: number) => {
    setStart(from)
    setEnd(to)
    setTarget("")
    show("assign")
  }
  const passageIndex = segments.findIndex(
    (s) => s.start <= start && s.end > start
  )
  const passage = segments[passageIndex]
  const openPassage = (i: number) => {
    const item = segments[Math.max(0, Math.min(i, segments.length - 1))]
    if (item) chooseTurn(item.start, item.end)
  }
  const current = names.find((s) => s.id === voice)
  const voiceRow = (s: (typeof names)[number]) => {
    const longest = s.turns.reduce<(typeof s.turns)[number] | undefined>(
      (best, item) =>
        !best || item.end - item.start > best.end - best.start ? item : best,
      undefined
    )
    return (
      <div className="voice-row" key={s.id}>
        <button
          className="guide-choice"
          onClick={() => {
            setVoice(s.id)
            setRenames({})
            show("name")
          }}
        >
          <span>
            <b>{s.display}</b>
            <small>{t("Change name")}</small>
          </span>
          <ChevronRight />
        </button>
        {longest && (
          <SampleButton
            playing={previewing === s.id}
            onStop={stopPreview}
            onPlay={() =>
              playSample(
                s.id,
                Math.max(0, longest.start - (s.brief ? 1 : 0)),
                longest.end + (s.brief ? 1 : 0)
              )
            }
          />
        )}
      </div>
    )
  }
  const back = () =>
    show(
      screen === "review"
        ? reviewFrom
        : screen === "name"
          ? "voices"
          : screen === "new"
            ? addingFrom
            : "menu"
    )
  const proposedName =
    screen === "new" ? newName : (renames[voice] ?? current?.label ?? "")
  const goToPassage = () => {
    const i = segments.findIndex((s) => s.end > time)
    openPassage(i < 0 ? segments.length - 1 : i)
  }
  const rangeValid =
    Number.isFinite(start) &&
    Number.isFinite(end) &&
    start >= 0 &&
    end > start &&
    end <= (recording.duration ?? 0)
  return (
    <section className="speaker-review" aria-label={t("Speakers")}>
      <div className="speaker-filter">
        <ListFilter size={17} aria-hidden="true" />
        <ValueSelect
          label={t("Filter speaker")}
          value={filter}
          items={[
            { value: "all", label: t("All speakers") },
            { value: "unknown", label: t("Unknown") },
            ...names.map((s) => ({ value: s.id, label: s.display })),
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
            if (saving) return
            if (!v) stopPreview()
            setEditorOpen(v)
          }}
        >
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              pausePlayback()
              show("menu")
              setEditorOpen(true)
            }}
          >
            <Users />
            {t("Edit speakers")}
          </Button>
          <DialogContent
            className="speaker-dialog guided"
            showCloseButton={!saving}
            aria-describedby={undefined}
          >
            <DialogHeader>
              <DialogTitle>
                {screen === "review"
                  ? t("Review short clips")
                  : screen === "reports"
                    ? t("Name saved")
                    : t("Edit speakers")}
              </DialogTitle>
              {savedClip && state?.revision === savedClip.revision && (
                <Toast.Provider key={savedClip.revision}>
                  <SavedClipToast
                    busy={saving}
                    onUndo={() => {
                      stopPreview()
                      change.mutate(
                        { action: "undo" },
                        {
                          onSuccess: () => {
                            setVoice(savedClip.speaker)
                            setStart(savedClip.start)
                            setEnd(savedClip.end)
                            setTarget("")
                            setSavedClip(null)
                            setMessage(t("Last change undone"))
                          },
                          onError: () => setSavedClip(null),
                        }
                      )
                    }}
                  />
                </Toast.Provider>
              )}
              {buffering || evidence.isLoading || !state ? (
                <span className="work-status" role="status">
                  <LoaderCircle className="spin" />
                  {t("Loading…")}
                </span>
              ) : null}
              {audioFailed && (
                <p role="alert">
                  {t("Could not play this sample. Try again.")}
                </p>
              )}
              {evidence.isError && <p role="alert">{evidence.error.message}</p>}
            </DialogHeader>
            <div
              className="guide-body"
              key={screen === "review" ? screen + start : screen}
              inert={saving}
            >
              {screen === "reports" && batch && (
                <>
                  <h3 aria-live="polite">
                    {batch.report_ids.length === 1
                      ? t("Update names in this recording’s report?")
                      : t(
                          "Update names in all {count} reports for this recording?",
                          { count: batch.report_ids.length }
                        )}
                  </h3>
                  <p>
                    {t(
                      "All pending name changes will be saved in a new version of each report, without using AI."
                    )}
                  </p>
                  {batch.skipped > 0 && (
                    <p>
                      {t("Other reports need individual review ({count}).", {
                        count: batch.skipped,
                      })}
                    </p>
                  )}
                  {updateReports.isError && (
                    <p role="alert">{updateReports.error.message}</p>
                  )}
                </>
              )}
              {message && (
                <div className="guide-success">
                  <span role="status">{message}</span>
                  {(screen === "voices" || (screen === "review" && clip)) &&
                    undoButton(true)}
                </div>
              )}
              {screen === "menu" && (
                <>
                  <h3>{t("What would you like to do?")}</h3>
                  {mergeChoices}
                  {reviewChoice}
                  {names.length > 0 && (
                    <button
                      className="guide-choice"
                      onClick={() => show("voices")}
                    >
                      <UserRoundPen />
                      <span>
                        <b>{t("Name a voice")}</b>
                        <small>
                          {t(
                            "Listen to a sample and name this person throughout the recording."
                          )}
                        </small>
                      </span>
                      <ChevronRight />
                    </button>
                  )}
                  <button className="guide-choice" onClick={goToPassage}>
                    <MessageCircle />
                    <span>
                      <b>{t("Correct who spoke")}</b>
                      <small>
                        {t("Change just the passage at {time}.", {
                          time: stamp(time),
                        })}
                      </small>
                    </span>
                    <ChevronRight />
                  </button>
                  <button className="guide-choice" onClick={add}>
                    <UserPlus />
                    <span>
                      <b>{t("New speaker")}</b>
                      <small>{t("Add someone missing from the list.")}</small>
                    </span>
                    <ChevronRight />
                  </button>
                  <details className="speaker-editor-advanced">
                    <summary>{t("More tools")}</summary>
                    {!message && undoButton()}
                    <h4>{t("Automatic speaker analysis")}</h4>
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
                        aria-busy={
                          change.isPending &&
                          change.variables.action === "analyze"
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
                          aria-busy={
                            change.isPending &&
                            change.variables.action === "cancel"
                          }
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
                </>
              )}
              {screen === "voices" && (
                <>
                  <h3>{t("Which voice do you recognize?")}</h3>
                  <p>{t("Listen first. Choose a name to edit it.")}</p>
                  {mergeChoices}
                  {reviewChoice}
                  {main.map(voiceRow)}
                  {names.some((s) => s.brief) && (
                    <details>
                      <summary>{t("Rename speakers with short clips")}</summary>
                      {names.filter((s) => s.brief).map(voiceRow)}
                    </details>
                  )}
                </>
              )}
              {screen === "review" && (
                <>
                  {clip ? (
                    <>
                      {clips.length > 1 && (
                        <div className="guide-nav clip-nav">
                          <button
                            aria-label={t("Previous")}
                            disabled={!clipIndex}
                            onClick={() => reviewClip(clipIndex - 1)}
                          >
                            <ChevronLeft />
                          </button>
                          <b>
                            {t("Clip {number} of {total}", {
                              number: clipIndex + 1,
                              total: clips.length,
                            })}
                          </b>
                          <button
                            aria-label={t("Next")}
                            disabled={clipIndex + 1 >= clips.length}
                            onClick={() => reviewClip(clipIndex + 1)}
                          >
                            <ChevronRight />
                          </button>
                        </div>
                      )}
                      <div className="guide-quote clip-audio">
                        <small>
                          {clip.label} · {stamp(start)}.
                          {String(Math.floor(start * 1000) % 1000).padStart(
                            3,
                            "0"
                          )}{" "}
                          ·{" "}
                          {t("{ms} ms", {
                            ms: Math.round((end - start) * 1000),
                          })}
                        </small>
                        {passage && <p>{passage.text}</p>}
                        <SampleButton
                          playing={previewing === "clip"}
                          onStop={stopPreview}
                          onPlay={() =>
                            playSample("clip", Math.max(0, start - 2), end + 2)
                          }
                        />
                      </div>
                      <h3>{t("Who said this?")}</h3>
                      <p>
                        {t(
                          "Only this clip will change. The surrounding audio is for context."
                        )}
                      </p>
                      <div className="clip-choices">
                        {names
                          .filter(
                            (s) => s.id !== voice && (!s.brief || s.named)
                          )
                          .map((s) => (
                            <button
                              key={s.id}
                              aria-pressed={target === s.id}
                              onClick={() => setTarget(s.id)}
                            >
                              {s.display}
                              {target === s.id && <Check />}
                            </button>
                          ))}
                        <button
                          aria-pressed={target === voice}
                          onClick={() => setTarget(voice)}
                        >
                          {t("Keep {label} as a separate speaker", {
                            label: clip.label,
                          })}
                          {target === voice && <Check />}
                        </button>
                      </div>
                      {mergeChoices}
                      <details>
                        <summary>{t("Other speakers")}</summary>
                        <ValueSelect
                          label={t("Assign speaker")}
                          value={target || "pick"}
                          onChange={(id) => setTarget(id === "pick" ? "" : id)}
                          items={[
                            { value: "pick", label: t("Select a person") },
                            ...names.map(({ id, display: label }) => ({
                              value: id,
                              label,
                            })),
                          ]}
                        />
                        <button onClick={add}>
                          <UserPlus />
                          {t("New speaker")}
                        </button>
                      </details>
                    </>
                  ) : (
                    <>
                      <h3>
                        {clips.length
                          ? t("Clip reviewed")
                          : t("All short clips reviewed")}
                      </h3>
                      {!!clips.length && (
                        <button
                          className="guide-choice"
                          onClick={() =>
                            reviewClip(
                              Math.max(
                                0,
                                clips.findIndex((c) => c.start >= start)
                              )
                            )
                          }
                        >
                          {t("Review next clip ({count} left)", {
                            count: clips.length,
                          })}
                          <ChevronRight />
                        </button>
                      )}
                      {message && undoButton()}
                    </>
                  )}
                </>
              )}
              {(screen === "name" || screen === "new") && (
                <>
                  <h3>
                    {screen === "new"
                      ? t("Who is missing?")
                      : t("Who is {label}?", { label: current?.label ?? "" })}
                  </h3>
                  <p>
                    {screen === "new"
                      ? t(
                          "You can assign a passage to this person after adding them."
                        )
                      : t(
                          "All passages with this label will show the new name."
                        )}
                  </p>
                  <label>
                    {t("Person’s name")}
                    <Input
                      autoFocus
                      aria-label={
                        screen === "new"
                          ? t("New speaker name")
                          : t("Name for {label}", {
                              label: current?.label ?? "",
                            })
                      }
                      maxLength={80}
                      placeholder={t("For example, Ana")}
                      value={proposedName}
                      onFocus={(e) => e.target.select()}
                      onChange={(e) =>
                        screen === "new"
                          ? setNewName(e.target.value)
                          : setRenames({ [voice]: e.target.value })
                      }
                    />
                  </label>
                </>
              )}
              {screen === "assign" && (
                <>
                  <h3>{t("Who said this?")}</h3>
                  <div className="guide-nav">
                    <button
                      aria-label={t("Previous passage")}
                      disabled={passageIndex <= 0}
                      onClick={() => openPassage(passageIndex - 1)}
                    >
                      <ChevronLeft />
                      {t("Previous")}
                    </button>
                    <b>{stamp(start)}</b>
                    <button
                      aria-label={t("Next passage")}
                      disabled={
                        passageIndex < 0 || passageIndex >= segments.length - 1
                      }
                      onClick={() => openPassage(passageIndex + 1)}
                    >
                      {t("Next")}
                      <ChevronRight />
                    </button>
                  </div>
                  <div className="guide-quote">
                    {passage?.text}
                    {rangeValid && (
                      <SampleButton
                        playing={previewing === "passage"}
                        onStop={stopPreview}
                        onPlay={() =>
                          playSample(
                            "passage",
                            Math.max(0, start - (end - start < 1 ? 1 : 0)),
                            end + (end - start < 1 ? 1 : 0)
                          )
                        }
                      />
                    )}
                  </div>
                  <p>{t("Choose one person. Only this part will change.")}</p>
                  <div className="guide-people">
                    {main.map((s) => (
                      <button
                        key={s.id}
                        aria-pressed={target === s.id}
                        onClick={() => setTarget(s.id)}
                      >
                        {s.display}
                      </button>
                    ))}
                    <button onClick={add}>
                      <UserPlus />
                      {t("New speaker")}
                    </button>
                  </div>
                  <details>
                    <summary>{t("More choices and exact times")}</summary>
                    <ValueSelect
                      label={t("Assign speaker")}
                      value={target || "pick"}
                      onChange={(v) => setTarget(v === "pick" ? "" : v)}
                      items={[
                        { value: "pick", label: t("Select a person") },
                        { value: "unknown", label: t("Unknown") },
                        ...names.map((s) => ({
                          value: s.id,
                          label: s.display,
                        })),
                      ]}
                    />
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
                            setEnd(
                              Math.min(recording.duration ?? time, time + 1)
                            )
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
                  </details>
                  {!rangeValid && (
                    <p role="alert">
                      {t("Choose an end time after the start of this passage.")}
                    </p>
                  )}
                </>
              )}
              {change.isError && <p role="alert">{change.error.message}</p>}
            </div>
            {(screen !== "menu" || message) && (
              <footer>
                {screen === "reports" && batch ? (
                  <>
                    <button
                      disabled={saving}
                      onClick={() => finishChange("rename")}
                    >
                      {t("Not now")}
                    </button>
                    <PromiseButton
                      className="guide-primary"
                      icon={Check}
                      disabled={busy}
                      onBusyChange={holdEditor}
                      action={() => updateReports.mutateAsync(batch)}
                      onSuccess={() => {
                        finishChange("rename")
                        setMessage(
                          t("Reports updated ({count})", {
                            count: batch.report_ids.length,
                          })
                        )
                      }}
                      pendingLabel={t("Saving…")}
                      label={t("Update")}
                    />
                  </>
                ) : (
                  screen !== "menu" && (
                    <button disabled={saving} onClick={back}>
                      <ArrowLeft />
                      {t("Back")}
                    </button>
                  )
                )}
                {screen === "menu" && undoButton(true)}
                {(screen === "assign" || (screen === "review" && clip)) && (
                  <PromiseButton
                    className="guide-primary"
                    key={screen === "review" ? start : "assign"}
                    icon={Save}
                    disabled={busy || !target || !rangeValid}
                    action={() => {
                      setSavedClip(null)
                      return change.mutateAsync({ action: "assign" })
                    }}
                    onBusyChange={holdEditor}
                    waitForSuccess={screen !== "review" || !nextClip}
                    successDuration={screen === "review" ? 600 : undefined}
                    onSuccess={finishAssignment}
                    pendingLabel={t("Saving…")}
                    label={
                      screen === "review" && target && target !== voice
                        ? t("Assign to {name}", {
                            name:
                              names.find((s) => s.id === target)?.display ?? "",
                          })
                        : t("Save speaker")
                    }
                  />
                )}
                {(screen === "menu" ||
                  screen === "voices" ||
                  (screen === "review" && !clip)) && (
                  <button
                    className="guide-primary"
                    disabled={saving}
                    onClick={() => {
                      stopPreview()
                      setEditorOpen(false)
                    }}
                  >
                    {t("Done")}
                  </button>
                )}
                {(screen === "name" || screen === "new") && (
                  <PromiseButton
                    icon={screen === "name" ? Save : UserPlus}
                    pendingLabel={t("Saving…")}
                    onBusyChange={holdEditor}
                    onSuccess={(preview) => {
                      finishChange(screen === "name" ? "rename" : "create")
                      if (preview?.report_ids.length) {
                        setBatch(preview)
                        updateReports.reset()
                        setScreen("reports")
                        setMessage("")
                      } else if (preview === null || preview?.skipped) {
                        setMessage(
                          t("Name saved. Review reports individually.")
                        )
                      }
                    }}
                    className="guide-primary"
                    disabled={
                      busy ||
                      !proposedName.trim() ||
                      (screen === "name" &&
                        (!current || current.label === proposedName.trim()))
                    }
                    action={async () => {
                      if (screen === "new") {
                        await change.mutateAsync({ action: "create" })
                        return
                      }
                      const revision = state!.revision
                      await change.mutateAsync({ action: "rename", id: voice })
                      // A preview failure must never retry a successful rename.
                      const preview = await request<NameBatch>(batchUrl).catch(
                        () => null
                      )
                      return preview?.reference.versions.speakers ===
                        revision + 1
                        ? preview
                        : null
                    }}
                    label={
                      screen === "name" ? t("Save name") : t("Add speaker")
                    }
                  />
                )}
              </footer>
            )}
          </DialogContent>
        </Dialog>
      )}
      {!!state?.overrides.length && (
        <details className="speaker-history">
          <summary>
            {t("Speaker edits ({count})", { count: state.overrides.length })}
          </summary>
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
                    aria-busy={saving && change.variables?.id === o.id}
                    onClick={() => change.mutate({ action: "reset", id: o.id })}
                  >
                    {t("Reset range")}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        </details>
      )}
      {(state?.next_passage_offset !== null ||
        state?.next_turn_offset !== null) &&
        state && (
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            aria-busy={saving && change.variables?.action === "more"}
            onClick={() => change.mutate({ action: "more" })}
          >
            {t("Load more speaker data")}
          </Button>
        )}
      {change.isError && <p role="alert">{change.error.message}</p>}
    </section>
  )
}
