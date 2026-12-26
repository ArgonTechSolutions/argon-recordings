import { useState } from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { AudioLines } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { request, type Transcript } from "@/lib/api"
import { useTranslation } from "@/lib/i18n"
import type { components } from "@/lib/schema"

type Proposal = components["schemas"]["CorrectionView"]
const stamp = (seconds: number) =>
  [Math.floor(seconds / 60), Math.floor(seconds % 60)]
    .map((n) => String(n).padStart(2, "0"))
    .join(":")
function seconds(value: string) {
  const match = /^(\d+):([0-5]\d)$/.exec(value.trim())
  return match ? Number(match[1]) * 60 + Number(match[2]) : NaN
}

export function Retranscribe({
  recordingId,
  segments,
  time,
  language,
  batch,
  disabled,
  offline,
}: {
  recordingId: string
  segments: Transcript["segments"]
  time: number
  language: string
  batch: Proposal[]
  disabled: boolean
  offline: boolean
}) {
  const t = useTranslation()
  const cache = useQueryClient()
  const [open, setOpen] = useState(false)
  const [spoken, setSpoken] = useState(
    language === "es" || language === "en" ? language : ""
  )
  const [range, setRange] = useState(false)
  const [from, setFrom] = useState("")
  const [to, setTo] = useState("")
  const [excluded, setExcluded] = useState(new Set<string>())
  const base = `/api/recordings/${recordingId}/retranscriptions`
  const batchId = batch[0]?.batch_id
  const remaining = batch.filter((row) =>
    ["queued", "running"].includes(row.state)
  ).length
  const refresh = () =>
    cache.invalidateQueries({ queryKey: ["corrections", recordingId] })
  const queue = useMutation({
    mutationFn: () =>
      request(base, {
        method: "POST",
        body: JSON.stringify({
          language: spoken,
          ...(range && { start: seconds(from), end: seconds(to) }),
        }),
      }),
    onSuccess: () => {
      setExcluded(new Set())
      return refresh()
    },
    onError: refresh,
  })
  const review = useMutation({
    mutationFn: (accept: string[]) =>
      request(`${base}/${batchId}/review`, {
        method: "POST",
        body: JSON.stringify({ accept }),
      }),
    onSuccess: (_, accept) => {
      setOpen(false)
      if (accept.length) {
        for (const key of [
          "transcript",
          "speakers",
          "evidence",
          "reports",
          "report",
          "report-estimate",
          "report-generation",
          "report-versions",
          "report-proposals",
        ]) {
          void cache.invalidateQueries({ queryKey: [key, recordingId] })
        }
        void cache.invalidateQueries({ queryKey: ["search"] })
        void cache.invalidateQueries({ queryKey: ["library"] })
      }
      return refresh()
    },
    onError: refresh,
  })
  const busy = queue.isPending || review.isPending
  const title = remaining
    ? t("Transcribing")
    : batchId
      ? t("Review transcription")
      : t("Retranscribe")
  const lastSecond = () =>
    Math.ceil(segments.reduce((last, s) => Math.max(last, s.end), 0))
  const trigger = (
    <Button
      className="retranscribe-trigger"
      variant="outline"
      disabled={disabled || busy}
      onClick={() => {
        queue.reset()
        review.reset()
        const end = lastSecond()
        const start = Math.max(0, Math.min(Math.floor(time), end - 1))
        setFrom(stamp(start))
        setTo(stamp(Math.min(start + 30, end)))
        setRange(false)
        setOpen(true)
      }}
    >
      <AudioLines aria-hidden="true" />
      {title}
    </Button>
  )
  if (!open) return trigger

  const start = seconds(from),
    end = seconds(to)
  const valid =
    !range ||
    (end > start &&
      end <= lastSecond() &&
      segments.some((s) => s.start < end && s.end > start && s.end > s.start))
  const failed = batch.filter((row) => row.state === "failed").length
  const changes = remaining
    ? []
    : batch.flatMap((row) => {
        const text = row.proposal?.map((s) => s.text.trim()).join(" ")
        return row.state === "proposed" && text && text !== row.original
          ? [{ ...row, text }]
          : []
      })
  const selected = changes.map((c) => c.id).filter((id) => !excluded.has(id))
  const label = (code: string) =>
    code === "es" ? t("Spanish") : code === "en" ? t("English") : t("Automatic")
  return (
    <>
      {trigger}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent
          className="guided retranscribe-dialog"
          aria-describedby={undefined}
        >
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
          </DialogHeader>
          <div className="guide-body">
            {!batchId ? (
              <>
                <fieldset disabled={busy}>
                  <legend>{t("Spoken language")}</legend>
                  <div className="retry-pair">
                    {["es", "en"].map((code) => (
                      <Button
                        key={code}
                        aria-pressed={spoken === code}
                        onClick={() => setSpoken(code)}
                      >
                        {label(code)}
                      </Button>
                    ))}
                  </div>
                  <small>
                    {t("Original language setting · {language}", {
                      language: label(language),
                    })}
                  </small>
                </fieldset>
                <div className="retry-pair">
                  <Button
                    aria-pressed={!range}
                    disabled={busy}
                    onClick={() => setRange(false)}
                  >
                    {t("Full recording")}
                  </Button>
                  <Button
                    aria-pressed={range}
                    disabled={busy}
                    onClick={() => setRange(true)}
                  >
                    {t("Time range")}
                  </Button>
                </div>
                {range && (
                  <>
                    <div className="retry-pair">
                      <label>
                        {t("From (mm:ss)")}
                        <Input
                          value={from}
                          disabled={busy}
                          onChange={(e) => setFrom(e.target.value)}
                        />
                      </label>
                      <label>
                        {t("To (mm:ss)")}
                        <Input
                          value={to}
                          disabled={busy}
                          onChange={(e) => setTo(e.target.value)}
                        />
                      </label>
                    </div>
                    {valid ? (
                      <small>
                        {t(
                          "Includes complete passages that overlap this range."
                        )}
                      </small>
                    ) : (
                      <p role="alert">{t("Choose a valid time range")}</p>
                    )}
                  </>
                )}
                <p>
                  {t(
                    "Review before applying. Your server keeps speaker assignments and uses no OpenAI credits."
                  )}
                </p>
              </>
            ) : remaining ? (
              <>
                <p role="status">
                  {t("{done} of {total} passages", {
                    done: batch.length - remaining,
                    total: batch.length,
                  })}
                </p>
                <progress value={batch.length - remaining} max={batch.length} />
                <p>
                  {t(
                    "You can close this window and come back to review the changes."
                  )}
                </p>
              </>
            ) : (
              <>
                {!!failed && (
                  <p role="alert">
                    {t(
                      "Passages that could not be transcribed will keep their original text ({count}).",
                      { count: failed }
                    )}
                  </p>
                )}
                {changes.length > 0 ? (
                  <>
                    <div className="retry-selection">
                      <span>
                        {t("{selected} of {total} selected", {
                          selected: selected.length,
                          total: changes.length,
                        })}
                      </span>
                      <Button
                        disabled={busy}
                        onClick={() =>
                          setExcluded(
                            new Set(
                              selected.length === changes.length ? selected : []
                            )
                          )
                        }
                      >
                        {selected.length === changes.length
                          ? t("Clear selection")
                          : t("Select all")}
                      </Button>
                    </div>
                    <small>
                      {t(
                        "Only selected passages will change. Existing reports will keep their text."
                      )}
                    </small>
                    {changes.map((c) => (
                      <label className="retry-change" key={c.id}>
                        <span>
                          <input
                            type="checkbox"
                            checked={!excluded.has(c.id)}
                            disabled={busy}
                            onChange={(e) => {
                              const next = new Set(excluded)
                              if (e.target.checked) next.delete(c.id)
                              else next.add(c.id)
                              setExcluded(next)
                            }}
                          />
                          {stamp(c.start)} – {stamp(c.end)}
                        </span>
                        <small>{t("Before")}</small>
                        <span>{c.original}</span>
                        <small>{t("After")}</small>
                        <strong>{c.text}</strong>
                      </label>
                    ))}
                  </>
                ) : (
                  !failed && <p>{t("No changes to apply.")}</p>
                )}
              </>
            )}
            {offline && (!batchId || !!remaining) && (
              <p role="status">
                {t("Your request will wait until a processor is online.")}
              </p>
            )}
            {(queue.error || review.error) && (
              <p role="alert">{(queue.error ?? review.error)?.message}</p>
            )}
          </div>
          <footer>
            {!batchId ? (
              <Button
                className="guide-primary"
                disabled={busy || disabled || !spoken || !valid}
                onClick={() => queue.mutate()}
              >
                {t("Start transcription")}
              </Button>
            ) : (
              <>
                <Button disabled={busy} onClick={() => review.mutate([])}>
                  {remaining
                    ? t("Cancel transcription")
                    : t("Discard proposal")}
                </Button>
                {!!changes.length && (
                  <Button
                    className="guide-primary"
                    disabled={busy || !selected.length}
                    onClick={() => review.mutate(selected)}
                  >
                    {t("Apply changes")}
                  </Button>
                )}
              </>
            )}
          </footer>
        </DialogContent>
      </Dialog>
    </>
  )
}
