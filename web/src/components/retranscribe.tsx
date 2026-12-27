import { useMemo, useState } from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { AudioLines, ChevronDown } from "lucide-react"
import { Button } from "@/components/ui/button"
import { passageStops, RetranscribeRange, stamp } from "./retranscribe-range"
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
export function Retranscribe({
  recordingId,
  segments,
  time,
  language,
  openaiAvailable,
  batch,
  disabled,
  offline,
}: {
  recordingId: string
  segments: Transcript["segments"]
  time: number
  language: string
  openaiAvailable: boolean
  batch: Proposal[]
  disabled: boolean
  offline: boolean
}) {
  const t = useTranslation()
  const cache = useQueryClient()
  const [open, setOpen] = useState(false)
  const [spoken, setSpoken] = useState("auto")
  const [advanced, setAdvanced] = useState(false)
  const [cloud, setCloud] = useState(false)
  const [range, setRange] = useState(false)
  const [bounds, setBounds] = useState<[number, number]>([0, 1])
  const stops = useMemo(() => passageStops(segments), [segments])
  const first = stops[bounds[0]],
    last = stops[bounds[1] - 1]
  const valid =
    !!stops.length && (!range || (!!first && !!last && last.end > first.start))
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
          provider: cloud ? "openai" : "local",
          confirm_openai_charges: cloud,
          ...(range && { start: first.start, end: last.end }),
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
  const trigger = (
    <Button
      className="retranscribe-trigger"
      variant="outline"
      disabled={disabled || busy}
      onClick={() => {
        queue.reset()
        review.reset()
        const active = stops.findIndex((stop) => stop.end > time)
        const start = active < 0 ? Math.max(0, stops.length - 1) : active
        setBounds([start, start + 1])
        setAdvanced(false)
        setCloud(false)
        setSpoken("auto")
        setRange(false)
        setOpen(true)
      }}
    >
      <AudioLines aria-hidden="true" />
      {title}
    </Button>
  )
  if (!open) return trigger

  const paid = batchId ? batch[0].provider === "openai" : cloud
  const cloudError = batch.find(
    (row) => row.provider === "openai" && row.state === "failed"
  )?.error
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
                  <div className="retry-pair retry-languages">
                    {["auto", "es", "en"].map((code) => (
                      <Button
                        key={code}
                        aria-pressed={spoken === code}
                        onClick={() => setSpoken(code)}
                      >
                        {label(code)}
                      </Button>
                    ))}
                  </div>
                  {language !== spoken && (
                    <small>
                      {t("Original language setting · {language}", {
                        language: label(language),
                      })}
                    </small>
                  )}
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
                    disabled={busy || stops.length < 2}
                    onClick={() => setRange(true)}
                  >
                    {t("Time range")}
                  </Button>
                </div>
                {range && valid && (
                  <RetranscribeRange
                    stops={stops}
                    bounds={bounds}
                    onChange={setBounds}
                    disabled={busy}
                  />
                )}
                {!valid && (
                  <p role="alert">{t("No passages in this time range")}</p>
                )}
                <Button
                  className="retry-advanced"
                  aria-expanded={advanced}
                  aria-controls="retranscribe-providers"
                  onClick={() => setAdvanced(!advanced)}
                >
                  {t("Advanced options")}
                  {!advanced && (
                    <span aria-hidden="true">
                      {cloud ? "OpenAI" : t("Self-hosted")}
                    </span>
                  )}
                  <ChevronDown aria-hidden="true" />
                </Button>
                <div id="retranscribe-providers" hidden={!advanced}>
                  <div className="retry-pair">
                    <Button
                      aria-pressed={!cloud}
                      disabled={busy}
                      onClick={() => setCloud(false)}
                    >
                      {t("Self-hosted")}
                    </Button>
                    <Button
                      aria-pressed={cloud}
                      disabled={busy || !openaiAvailable}
                      onClick={() => setCloud(true)}
                    >
                      OpenAI
                    </Button>
                  </div>
                  {!openaiAvailable && (
                    <small>
                      {t(
                        "OpenAI is unavailable. Choose another transcription method."
                      )}
                    </small>
                  )}
                </div>
                {!(offline && !paid) && (
                  <small>
                    {t(
                      "Review the proposed text before applying. Speakers stay the same."
                    )}
                  </small>
                )}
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
                {cloudError && <p role="alert">{t.label(cloudError)}</p>}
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
            {!paid && offline && (!batchId || !!remaining) && (
              <p role="status">
                {t("Your request will wait until a processor is online.")}
              </p>
            )}
            {(queue.error || review.error) && (
              <p role="alert">{(queue.error ?? review.error)?.message}</p>
            )}
          </div>
          <footer className={paid && !batchId ? "retry-paid" : undefined}>
            {paid && !batchId && (
              <small>
                {t("OpenAI receives the selected audio. Charges apply.")}
              </small>
            )}
            {!batchId ? (
              <Button
                className="guide-primary"
                disabled={
                  busy || disabled || !valid || (cloud && !openaiAvailable)
                }
                onClick={() => queue.mutate()}
              >
                {cloud ? t("Transcribe with OpenAI") : t("Start transcription")}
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
