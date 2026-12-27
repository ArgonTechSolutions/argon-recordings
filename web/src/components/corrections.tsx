import {
  ArrowLeft,
  ArrowRight,
  ChevronLeft,
  ChevronRight,
  PencilLine,
  History,
  Check,
} from "lucide-react"
import { useTranslation } from "@/lib/i18n"
import { Retranscribe } from "./retranscribe"
import { useMemo, useState } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { PromiseButton } from "@/components/ui/promise-button"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { preview, request, type Transcript } from "@/lib/api"

type Passage = Transcript["segments"][number]
import type { components } from "@/lib/schema"
type Candidate = components["schemas"]["CorrectionCandidateHit"]
type Correction = components["schemas"]["CorrectionView"]
const timestamp = (value: number) =>
  `${Math.floor(value / 60)}:${String(Math.floor(value % 60)).padStart(2, "0")}`

export function Corrections({
  recordingId,
  language,
  speakerName,
  openaiAvailable,
  offline,
  segments,
  time,
}: {
  recordingId: string
  language: string
  speakerName?: (id: string) => string
  openaiAvailable: boolean
  offline: boolean
  segments: Passage[]
  time: number
}) {
  const t = useTranslation()
  const cache = useQueryClient()
  const [step, setStep] = useState(1)
  const [open, setOpen] = useState(false)
  const [segmentId, setSegmentId] = useState("")
  const [phrase, setPhrase] = useState("")
  const [hint, setHint] = useState("")
  const [working, setWorking] = useState(false)
  const [candidates, setCandidates] = useState<Candidate[] | null>(null)
  const [selected, setSelected] = useState<string[]>([])
  const [showHistory, setShowHistory] = useState(false)
  const base = `/api/recordings/${recordingId}`
  const history = useQuery({
    queryKey: ["corrections", recordingId],
    enabled: !preview,
    queryFn: () => request<Correction[]>(base + "/corrections"),
    refetchInterval: (query) =>
      query.state.data?.some((c) => ["queued", "running"].includes(c.state))
        ? 2000
        : false,
  })
  const find = useMutation({
    mutationFn: () =>
      request<Candidate[]>(base + "/correction-candidates", {
        method: "POST",
        body: JSON.stringify({ segment_id: segmentId, phrase, hint }),
      }),
  })
  const queue = useMutation({
    mutationFn: () =>
      request(base + "/corrections", {
        method: "POST",
        body: JSON.stringify({
          segment_id: segmentId,
          phrase,
          hint,
          segment_ids: selected,
        }),
      }),
    onSuccess: () => {
      void cache.invalidateQueries({ queryKey: ["corrections", recordingId] })
    },
  })
  const review = useMutation({
    mutationFn: ({ id, action }: { id: string; action: string }) =>
      request(`${base}/corrections/${id}/${action}`, { method: "POST" }),
    onSuccess: () => {
      void cache.invalidateQueries({ queryKey: ["corrections", recordingId] })
      void cache.invalidateQueries({ queryKey: ["transcript", recordingId] })
      void cache.invalidateQueries({ queryKey: ["speakers", recordingId] })
      void cache.invalidateQueries({ queryKey: ["evidence", recordingId] })
      void cache.invalidateQueries({ queryKey: ["search"] })
      void cache.invalidateQueries({ queryKey: ["library"] })
    },
  })
  const resetCandidates = () => {
    setCandidates(null)
    setSelected([])
    find.reset()
    queue.reset()
  }
  const { regular, batch } = useMemo(() => {
    const rows = history.data ?? []
    const active = rows.find(
      (c) => c.batch_id && !["accepted", "dismissed"].includes(c.state)
    )
    return {
      regular: rows.filter((c) => !c.batch_id || c.state === "accepted"),
      batch: active
        ? rows
            .filter((c) => c.batch_id === active.batch_id)
            .sort((a, b) => a.start - b.start)
        : [],
    }
  }, [history.data])
  const pending = regular.filter((c) =>
    ["queued", "running", "proposed", "failed"].includes(c.state)
  )
  const index = segments.findIndex((s) => s.id === segmentId)
  const passage = segments[index]
  const fold = (v: string) =>
    v.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase()
  const valid =
    !!phrase.trim() &&
    !!passage &&
    fold(passage.text).includes(fold(phrase.trim()))
  const move = (delta: number) => {
    setSegmentId(segments[index + delta].id)
    setHint("")
    setPhrase("")
    resetCandidates()
  }
  const renderCandidate = (c: Candidate) => (
    <label key={c.id}>
      <input
        type="checkbox"
        checked={selected.includes(c.id)}
        disabled={
          working || (!selected.includes(c.id) && selected.length >= 10)
        }
        onChange={(e) =>
          setSelected(
            e.target.checked
              ? [...selected, c.id]
              : selected.filter((id) => id !== c.id)
          )
        }
      />
      <span>
        <b>{timestamp(c.start)}</b> {c.text}
      </span>
    </label>
  )
  const unresolved = pending.some((c) => c.state !== "failed")
  return (
    <div className="corrections">
      <div className="correction-actions">
        <Button
          size="sm"
          variant="ghost"
          disabled={preview || !segments.length || !!batch.length}
          onClick={() => {
            if (unresolved) {
              setShowHistory(!showHistory)
              return
            }
            setStep(1)
            const selection = window.getSelection()?.toString().trim() ?? ""
            const passage =
              segments.find((s) => selection && s.text.includes(selection)) ??
              segments.find((s) => time >= s.start && time < s.end) ??
              segments.reduce(
                (best, s) =>
                  Math.abs(s.start - time) < Math.abs(best.start - time)
                    ? s
                    : best,
                segments[0]
              )
            setSegmentId(passage.id)
            setPhrase(
              selection && passage.text.includes(selection)
                ? selection.slice(0, 150)
                : ""
            )
            setHint("")
            resetCandidates()
            setOpen(true)
          }}
        >
          <PencilLine size={16} />
          {unresolved ? t("Review correction") : t("Correct text")}
        </Button>
        {!!regular.length && !unresolved && (
          <Button
            size="sm"
            variant="ghost"
            className="history-toggle"
            aria-expanded={showHistory}
            title={t("Correction history")}
            onClick={() => setShowHistory(!showHistory)}
          >
            <History aria-hidden="true" />
            <span className="sr-only">{t("Correction history")}</span>
            {pending.length > 0 && <span>{pending.length}</span>}
          </Button>
        )}
      </div>
      <Retranscribe
        recordingId={recordingId}
        language={language}
        speakerName={speakerName}
        openaiAvailable={openaiAvailable}
        time={time}
        segments={segments}
        batch={batch}
        offline={offline}
        disabled={preview || !history.isSuccess || unresolved}
      />
      {history.isError && (
        <p role="alert">{t("Corrections could not be loaded.")}</p>
      )}
      {showHistory && (
        <div className="correction-history">
          {regular.map((c) => (
            <article key={c.id} className="correction-review">
              <small>
                {timestamp(c.start)} · {t.label(c.state)}
              </small>
              {["queued", "running"].includes(c.state) && (
                <p>
                  {t(
                    "Your original text stays in place until you accept a suggestion."
                  )}
                </p>
              )}
              {c.state === "proposed" && <h4>{t("Original passage")}</h4>}
              <p>{c.original}</p>
              {c.proposal && (
                <>
                  <h4>{t("Suggested text")}</h4>
                  <strong>{c.proposal.map((s) => s.text).join(" ")}</strong>
                </>
              )}
              {c.error && <p role="alert">{t.label(c.error)}</p>}
              <div>
                {c.state === "proposed" && (
                  <Button
                    size="sm"
                    aria-busy={
                      review.isPending &&
                      review.variables?.id === c.id &&
                      review.variables.action === "accept"
                    }
                    disabled={review.isPending}
                    onClick={() =>
                      review.mutate({ id: c.id, action: "accept" })
                    }
                  >
                    {t("Use suggested text")}
                  </Button>
                )}
                {["queued", "running", "proposed", "failed"].includes(
                  c.state
                ) && (
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-busy={
                      review.isPending &&
                      review.variables?.id === c.id &&
                      review.variables.action === "dismiss"
                    }
                    disabled={review.isPending}
                    onClick={() =>
                      review.mutate({ id: c.id, action: "dismiss" })
                    }
                  >
                    {t("Keep original")}
                  </Button>
                )}
              </div>
            </article>
          ))}
        </div>
      )}
      {review.isError && <p role="alert">{review.error.message}</p>}
      <Dialog
        open={open}
        onOpenChange={(v) => {
          if (!working) setOpen(v)
        }}
      >
        <DialogContent
          className="correction-dialog guided"
          showCloseButton={!working}
          aria-describedby={undefined}
        >
          <DialogHeader>
            <DialogTitle>{t("Correct text")}</DialogTitle>
            <div className="guide-progress" aria-live="polite">
              {t("Step {step} of 3", { step })}
              {[1, 2, 3].map((n) => (
                <i key={n} data-done={n <= step} />
              ))}
            </div>
          </DialogHeader>
          <div key={step} className="guide-body">
            {step === 1 && (
              <>
                <h3>{t("Which words are wrong?")}</h3>
                <p>{t("Tap a word below or type the exact phrase you see.")}</p>
                <div className="guide-nav">
                  <button
                    aria-label={t("Previous passage")}
                    disabled={index <= 0}
                    onClick={() => move(-1)}
                  >
                    <ChevronLeft />
                    {t("Previous")}
                  </button>
                  <b>{timestamp(passage?.start ?? 0)}</b>
                  <button
                    aria-label={t("Next passage")}
                    disabled={index < 0 || index >= segments.length - 1}
                    onClick={() => move(1)}
                  >
                    {t("Next")}
                    <ChevronRight />
                  </button>
                </div>
                <div key={segmentId} className="correction-source">
                  {passage?.text.split(/(\s+)/).map((word, i) =>
                    !word.trim() ? (
                      word
                    ) : (
                      <button
                        key={i}
                        disabled={word.length > 150}
                        aria-pressed={phrase === word}
                        onClick={() => setPhrase(word)}
                      >
                        {word}
                      </button>
                    )
                  )}
                </div>
                <label>
                  {t("Misheard text")}
                  <Input
                    maxLength={150}
                    placeholder={t("Copy the words here")}
                    value={phrase}
                    onChange={(e) => setPhrase(e.target.value)}
                  />
                </label>
                {phrase.trim() && !valid && (
                  <p role="alert">
                    {t(
                      "These words aren’t in this passage. Tap a word above to select it."
                    )}
                  </p>
                )}
              </>
            )}
            {step === 2 && (
              <>
                <h3>{t("What should it say?")}</h3>
                <p>
                  {t(
                    "Enter what you heard. Argon will use it as a clue when listening again."
                  )}
                </p>
                <div className="guide-quote">
                  <small>{t("Misheard text")}</small>
                  {phrase}
                </div>
                <label>
                  {t("Correct word or hint")}
                  <Input
                    autoFocus
                    maxLength={300}
                    value={hint}
                    disabled={working}
                    placeholder={t("Type what you heard")}
                    onChange={(e) => setHint(e.target.value)}
                  />
                </label>
              </>
            )}
            {step === 3 && candidates && (
              <>
                <h3>{t("Review your request")}</h3>
                <div className="guide-quote">
                  <small>{t("Misheard text")}</small>
                  {phrase}
                  <small>{t("What you heard")}</small>
                  <b>{hint}</b>
                </div>
                <p>
                  {t(
                    "Argon will listen again. You decide whether to use the suggested text."
                  )}
                </p>
                <div className="correction-candidates">
                  {candidates.slice(0, 1).map(renderCandidate)}
                  {candidates.length > 1 && (
                    <details>
                      <summary>
                        {t("Check other passages ({count})", {
                          count: candidates.length - 1,
                        })}
                      </summary>
                      <p>{t("Choose up to 10 passages.")}</p>
                      {candidates.slice(1).map(renderCandidate)}
                    </details>
                  )}
                </div>
              </>
            )}
            {(find.isError || queue.isError) && (
              <p role="alert">{find.error?.message ?? queue.error?.message}</p>
            )}
          </div>
          <footer>
            {step > 1 && (
              <button
                disabled={working}
                onClick={() => {
                  resetCandidates()
                  setStep(step - 1)
                }}
              >
                <ArrowLeft />
                {t("Back")}
              </button>
            )}
            {step === 1 ? (
              <button
                className="guide-primary"
                disabled={!valid}
                onClick={() => setStep(2)}
              >
                {t("Continue")}
                <ArrowRight />
              </button>
            ) : step === 2 ? (
              <PromiseButton
                key="find"
                className="guide-primary"
                icon={ArrowRight}
                label={t("Review request")}
                pendingLabel={t("Finding…")}
                disabled={!hint.trim() || working}
                action={() => find.mutateAsync()}
                onBusyChange={setWorking}
                onSuccess={(values) => {
                  setStep(3)
                  setCandidates(values)
                  setSelected([segmentId])
                }}
              />
            ) : (
              <PromiseButton
                key="queue"
                className="guide-primary"
                icon={Check}
                label={t("Request suggestion ({count})", {
                  count: selected.length,
                })}
                pendingLabel={t("Queuing…")}
                disabled={!selected.length || working}
                action={() => queue.mutateAsync()}
                onBusyChange={setWorking}
                onSuccess={() => {
                  setOpen(false)
                  setShowHistory(true)
                }}
              />
            )}
          </footer>
        </DialogContent>
      </Dialog>
    </div>
  )
}
