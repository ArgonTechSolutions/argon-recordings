import { useMemo, useState } from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import {
  AudioLines,
  ChevronDown,
  Languages,
  SlidersHorizontal,
  RotateCcw,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { ValueSelect } from "@/components/value-select"
import {
  passageStops,
  RetranscribeRange,
  stamp,
  type PassageSelection,
} from "./retranscribe-range"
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
  speakerName,
  openaiAvailable,
  batch,
  disabled,
  offline,
}: {
  recordingId: string
  segments: Transcript["segments"]
  time: number
  language: string
  speakerName?: (id: string) => string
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
  const [selection, setSelection] = useState<PassageSelection>(null)
  const [initialIndex, setInitialIndex] = useState(0)
  const stops = useMemo(() => passageStops(segments), [segments])
  const first = selection && stops[selection[0]]
  const last = selection && stops[selection[1] ?? selection[0]]
  const valid = !!stops.length && (!selection || (!!first && !!last))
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
          ...(first && last && { start: first.start, end: last.end }),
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
        setInitialIndex(start)
        setAdvanced(false)
        setCloud(false)
        setSpoken("auto")
        setSelection(null)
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
          className={
            batchId
              ? "guided retranscribe-dialog"
              : "guided retranscribe-dialog retry-setup"
          }
          aria-describedby={undefined}
        >
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            {!batchId && (
              <>
                <div className="retry-options">
                  <div className="retry-language">
                    <Languages aria-hidden="true" />
                    <ValueSelect
                      label={t("Spoken language")}
                      value={spoken}
                      items={["auto", "es", "en"].map((value) => ({
                        value,
                        label: label(value),
                      }))}
                      onChange={setSpoken}
                      disabled={busy}
                    />
                  </div>
                  <Button
                    className="retry-advanced"
                    aria-label={t("Advanced options")}
                    aria-expanded={advanced}
                    aria-controls="retranscribe-providers"
                    onClick={() => setAdvanced(!advanced)}
                  >
                    <SlidersHorizontal aria-hidden="true" />
                    {cloud ? "OpenAI" : t("Self-hosted")}
                    <ChevronDown aria-hidden="true" />
                  </Button>
                </div>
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
                  {language !== spoken && (
                    <small>
                      {t("Original language setting · {language}", {
                        language: label(language),
                      })}
                    </small>
                  )}
                  {!openaiAvailable && (
                    <small>
                      {t(
                        "OpenAI is unavailable. Choose another transcription method."
                      )}
                    </small>
                  )}
                </div>
                <p id="retry-instruction" aria-live="polite">
                  {selection?.length === 1
                    ? t("Tap another passage to extend the selection.")
                    : t("Tap the first and last passages to select a range.")}
                </p>
              </>
            )}
          </DialogHeader>
          {!batchId ? (
            <RetranscribeRange
              stops={stops}
              initialIndex={initialIndex}
              selection={selection}
              onChange={setSelection}
              speakerName={speakerName}
              disabled={busy}
            />
          ) : (
            <div className="guide-body">
              {remaining ? (
                <>
                  <p role="status">
                    {t("{done} of {total} passages", {
                      done: batch.length - remaining,
                      total: batch.length,
                    })}
                  </p>
                  <progress
                    value={batch.length - remaining}
                    max={batch.length}
                  />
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
                                selected.length === changes.length
                                  ? selected
                                  : []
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
              {!paid && offline && !!remaining && (
                <p role="status">
                  {t("Your request will wait until a processor is online.")}
                </p>
              )}
              {review.error && <p role="alert">{review.error.message}</p>}
            </div>
          )}
          <footer>
            {!batchId && (
              <>
                <div className="retry-summary">
                  <span role="status">
                    {first && last
                      ? stamp(first.start) + " – " + stamp(Math.ceil(last.end))
                      : t("Full recording")}
                  </span>
                  {selection && (
                    <Button
                      disabled={busy}
                      variant="ghost"
                      onClick={() => setSelection(null)}
                    >
                      <RotateCcw aria-hidden="true" />
                      {t("Select all")}
                    </Button>
                  )}
                </div>
                {!valid && (
                  <p role="alert">{t("No passages in this time range")}</p>
                )}
                {queue.error && <p role="alert">{queue.error.message}</p>}
                {!paid && offline && (
                  <small role="status">
                    {t("Your request will wait until a processor is online.")}
                  </small>
                )}
              </>
            )}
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
