import { useEffect, useRef, useState, type ReactNode } from "react"
import { Sparkles } from "lucide-react"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { useTranslation } from "@/lib/i18n"
import { blockLabels, coverageLabels, passageLabels } from "@/lib/report-labels"
import type { components } from "@/lib/schema"

type Proposal = components["schemas"]["ReportProposal"]
type Change = components["schemas"]["ProposalChange"]
type Detail = components["schemas"]["ReportDetail"]
type Report = Detail["report"]
type Item = Report["items"][number]
type Sources = (item: Item, report: Report) => ReactNode

// Align words including punctuation. Bound the LCS matrix for long passages.
function wordDiff(a: string, b: string) {
  const split = (text: string) => text.match(/[\p{L}\p{M}\p{N}]+|[^\s]/gu) ?? []
  const x = split(a),
    y = split(b)
  const same = [new Set<number>(), new Set<number>()]
  if ((x.length + 1) * (y.length + 1) <= 90000) {
    const dp = Array.from(
      { length: x.length + 1 },
      () => new Uint16Array(y.length + 1)
    )
    for (let i = x.length - 1; i >= 0; i--)
      for (let j = y.length - 1; j >= 0; j--)
        dp[i][j] =
          x[i] === y[j]
            ? 1 + dp[i + 1][j + 1]
            : Math.max(dp[i + 1][j], dp[i][j + 1])
    let i = 0,
      j = 0
    while (i < x.length && j < y.length) {
      if (x[i] === y[j]) {
        same[0].add(i++)
        same[1].add(j++)
      } else if (dp[i + 1][j] >= dp[i][j + 1]) i++
      else j++
    }
  } else {
    let i = 0,
      j = 1
    while (i < Math.min(x.length, y.length) && x[i] === y[i]) {
      same[0].add(i)
      same[1].add(i++)
    }
    while (j <= Math.min(x.length, y.length) - i && x.at(-j) === y.at(-j)) {
      same[0].add(x.length - j)
      same[1].add(y.length - j++)
    }
  }
  return [a, b].map((text, side) => {
    const nodes: ReactNode[] = []
    let offset = 0,
      changed = -1,
      end = 0,
      index = 0
    for (const token of text.matchAll(/[\p{L}\p{M}\p{N}]+|[^\s]/gu)) {
      if (!same[side].has(index++)) {
        if (changed === -1) changed = token.index
        end = token.index + token[0].length
      } else if (changed !== -1) {
        nodes.push(
          text.slice(offset, changed),
          <mark key={changed}>{text.slice(changed, end)}</mark>
        )
        offset = end
        changed = -1
      }
    }
    if (changed !== -1) {
      nodes.push(
        text.slice(offset, changed),
        <mark key={changed}>{text.slice(changed, end)}</mark>
      )
      offset = end
    }
    nodes.push(text.slice(offset))
    return nodes
  })
}

function TextDiff({ before, after }: { before: string; after: string }) {
  const t = useTranslation()
  if (before === after) return null
  const [old, next] = wordDiff(before, after)
  return (
    <div className="change-lines">
      {before && (
        <p className="removed">
          <span className="sr-only">{t("Before")}</span>
          {old}
        </p>
      )}
      {after && (
        <p className="added">
          <span className="sr-only">{t("After")}</span>
          {next}
        </p>
      )}
    </div>
  )
}

export function ReportNameReview({
  report,
  update,
  busy,
  error,
  onOpen,
  onSave,
}: {
  report: Report
  update: components["schemas"]["ReportNameUpdate"]
  busy: boolean
  error?: string
  onOpen: () => void
  onSave: (content: Report) => void
}) {
  const t = useTranslation()
  const [open, setOpen] = useState(false)
  const [excluded, setExcluded] = useState<number[]>([])
  const names = update.names.map((n) => n.before + " → " + n.after)
  const labels = {
    passage: t("Passage"),
    heading: t("Section heading"),
    caption: t("Video caption"),
  }
  function apply() {
    const copy = structuredClone(report)
    copy.reference = update.reference
    update.edits.forEach(({ kind, index, text }, i) => {
      if (excluded.includes(i)) return
      if (kind === "passage") copy.items[index].text = text
      if (kind === "heading") copy.blocks![index].title = text
      if (kind === "caption") copy.video_references![index].caption = text
    })
    onSave(copy)
  }
  return (
    <div className="report-name-update">
      <span>{names.length === 1 ? names[0] : t("Speaker names")}</span>
      <Button
        variant="outline"
        disabled={busy}
        onClick={() => {
          onOpen()
          setExcluded([])
          setOpen(true)
        }}
      >
        {t("Update names")}
      </Button>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!busy) setOpen(next)
        }}
      >
        <DialogContent className="report-name-review" showCloseButton={false}>
          <DialogHeader>
            <DialogTitle>{t("Update names")}</DialogTitle>
            <DialogDescription>
              {update.edits.length
                ? t("Update the citations and the checked text. No AI charges.")
                : t(
                    "Only the citation labels will be refreshed. The report text will stay the same."
                  )}
            </DialogDescription>
          </DialogHeader>
          <div className="name-options">
            {names.map((name, i) => (
              <strong key={i}>{name}</strong>
            ))}
            {update.edits.map(({ kind, index, text }, i) => {
              const before =
                kind === "passage"
                  ? report.items[index].text
                  : kind === "heading"
                    ? report.blocks![index].title
                    : report.video_references![index].caption
              return (
                <div className="report-change" key={i}>
                  <label>
                    <input
                      type="checkbox"
                      checked={!excluded.includes(i)}
                      disabled={busy}
                      onChange={(e) =>
                        setExcluded(
                          e.target.checked
                            ? excluded.filter((n) => n !== i)
                            : [...excluded, i]
                        )
                      }
                    />
                    {labels[kind]} {index + 1}
                  </label>
                  <TextDiff before={before} after={text} />
                </div>
              )
            })}
          </div>
          {error && <p role="alert">{error}</p>}
          <div className="flex gap-2">
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => setOpen(false)}
            >
              {t("Cancel")}
            </Button>
            <Button className="flex-1" disabled={busy} onClick={apply}>
              {busy ? t("Saving…") : t("Save changes")}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}

function ChangeDetail({
  change,
  before,
  after,
  renderSources,
  renderMedia,
  splitMedia,
}: {
  change: Change
  before: Report
  after: Report
  renderSources: Sources
  renderMedia: Sources
  splitMedia: Set<string>
}) {
  const t = useTranslation()
  const reports = [before, after]
  const blocks = reports.map((r) => r.blocks ?? [])
  const itemIds = change.item_ids ?? []
  const isMedia = change.kind === "media"

  const sides = [t("Before"), t("After")]
  function compare(left: ReactNode, right: ReactNode) {
    return (
      <div className="change-pair">
        {[left, right].map((node, i) => (
          <div className={i ? "added" : "removed"} key={i}>
            <small>{sides[i]}</small>
            {node ?? "—"}
          </div>
        ))}
      </div>
    )
  }
  if (change.kind === "order") {
    const order = (r: Report) =>
      [
        ...(r.blocks ?? []).map((b) => b.title),
        ...r.items.map((i) => i.text),
      ].join(" → ")
    return <TextDiff before={order(before)} after={order(after)} />
  }
  return (
    <>
      {change.kind === "document" &&
        compare(
          ...(reports.map((r) => (
            <p>
              {r.language} · {r.scope.start}–{r.scope.end} s
            </p>
          )) as [ReactNode, ReactNode])
        )}
      {(change.block_ids ?? []).map((id) => {
        const [a, b] = blocks.map((list) => list.find((row) => row.id === id))
        const moved =
          a &&
          b &&
          a.item_ids.some(
            (i) =>
              b.item_ids.includes(i) &&
              a.item_ids.indexOf(i) !== b.item_ids.indexOf(i)
          ) &&
          a.item_ids.length === b.item_ids.length
        const membership = (r: Report, ids: string[]) =>
          ids.map((i) => r.items.find((v) => v.id === i)?.text).join(" · ")
        return (
          <div key={id}>
            <TextDiff before={a?.title ?? ""} after={b?.title ?? ""} />
            {a?.kind !== b?.kind && (
              <TextDiff
                before={a ? t(blockLabels[a.kind]) : ""}
                after={b ? t(blockLabels[b.kind]) : ""}
              />
            )}
            {a && b && a.item_ids.join() !== b.item_ids.join() && (
              <TextDiff
                before={membership(
                  before,
                  a.item_ids.filter(
                    (i) =>
                      moved ||
                      (after.items.some((v) => v.id === i) &&
                        !b.item_ids.includes(i))
                  )
                )}
                after={membership(
                  after,
                  b.item_ids.filter(
                    (i) =>
                      moved ||
                      (before.items.some((v) => v.id === i) &&
                        !a.item_ids.includes(i))
                  )
                )}
              />
            )}
          </div>
        )
      })}
      {itemIds.map((id) => {
        const [a, b] = reports.map((r) =>
          r.items.find((item) => item.id === id)
        )
        const table = [a, b].some((item) => item?.kind === "action")
        const fields = [
          [t("Action"), a?.text, b?.text],
          [t("Responsible person"), a?.owner?.text, b?.owner?.text],
          [t("Deadline"), a?.due?.text, b?.due?.text],
        ].filter(([, old, next]) => old !== next)
        if (
          a?.owner?.quote !== b?.owner?.quote &&
          a?.owner?.text === b?.owner?.text
        )
          fields.push([t("Owner quote"), a?.owner?.quote, b?.owner?.quote])
        if (a?.due?.quote !== b?.due?.quote && a?.due?.text === b?.due?.text)
          fields.push([t("Deadline quote"), a?.due?.quote, b?.due?.quote])
        const refs = (r: Report, item?: Item) =>
          item?.citation_ids?.map((cid) =>
            r.citations.find((c) => c.id === cid)
          )
        const images = (r: Report, item?: Item) =>
          JSON.stringify([
            refs(r, item)
              ?.filter((c) => c?.kind === "image")
              .map((c) => c?.evidence_id) ?? [],
            r.video_references?.filter((v) => v.item_id === id) ?? [],
          ])
        const audio = (r: Report, item?: Item) =>
          JSON.stringify(
            refs(r, item)
              ?.filter((c) => c?.kind === "transcript")
              .map((c) => [c?.evidence_id, c?.interval]) ?? []
          )
        const mediaChanged =
          (isMedia || !splitMedia.has(id)) &&
          images(before, a) !== images(after, b)
        const audioChanged = audio(before, a) !== audio(after, b)
        const meta = (item?: Item) =>
          item
            ? [
                t(passageLabels[item.kind]),
                t.label(item.basis),
                item.visual_observation ? t("Visual observation") : "",
              ]
                .filter(Boolean)
                .join(" · ")
            : ""
        return (
          <div key={id} className="change-item">
            {!isMedia && (
              <>
                {a && b && <TextDiff before={meta(a)} after={meta(b)} />}
                {table && a && b && a.text === b.text && <p>{a.text}</p>}
                {table ? (
                  fields.length > 0 && (
                    <table className="change-table">
                      <thead>
                        <tr>
                          <th>{t("Field")}</th>
                          <th>{sides[0]}</th>
                          <th>{sides[1]}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {fields.map(([name, old, next]) => (
                          <tr key={name}>
                            <th>{name}</th>
                            <td className="removed">
                              <mark>{old || "—"}</mark>
                            </td>
                            <td className="added">
                              <mark>{next || "—"}</mark>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )
                ) : (
                  <TextDiff before={a?.text ?? ""} after={b?.text ?? ""} />
                )}
                {audioChanged && a && b
                  ? compare(renderSources(a, before), renderSources(b, after))
                  : b
                    ? renderSources(b, after)
                    : a && renderSources(a, before)}
              </>
            )}
            {mediaChanged &&
              compare(a && renderMedia(a, before), b && renderMedia(b, after))}
          </div>
        )
      })}
      {(change.kind === "notes" || change.kind === "document") && (
        <>
          <TextDiff
            before={t(coverageLabels[before.coverage])}
            after={t(coverageLabels[after.coverage])}
          />
          <TextDiff
            before={before.limitations?.join("\n") ?? ""}
            after={after.limitations?.join("\n") ?? ""}
          />
        </>
      )}
    </>
  )
}

export function ReportProposalPanel({
  proposal,
  original,
  canEdit,
  busy,
  error,
  onApply,
  onDiscard,
  onAdjust,
  excluded,
  renderSources,
  renderMedia,
  adjusting,
}: {
  proposal: Proposal
  original: Detail
  canEdit: boolean
  busy: boolean
  error?: string
  onApply: (ids: string[]) => void
  onDiscard: () => void
  onAdjust: (excluded: string[]) => void
  excluded: string[]
  renderSources: Sources
  renderMedia: Sources
  adjusting: boolean
}) {
  const t = useTranslation()
  const changes = proposal.changes ?? []
  const [picked, setPicked] = useState(() =>
    changes.map((c) => c.id).filter((id) => !excluded.includes(id))
  )
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    heading.current?.focus({ preventScroll: true })
    heading.current?.scrollIntoView({ block: "nearest" })
  }, [])
  const stale =
    original.stale ||
    proposal.base_revision !== original.revision ||
    original.archived
  const media = new Set(
    changes.filter((c) => c.kind === "media").flatMap((c) => c.item_ids ?? [])
  )
  function title(c: Change) {
    if (c.kind === "notes") return t("Limitations")
    if (c.kind === "document") return t("Whole report")
    if (c.kind === "order") return t("Section order")
    if (c.kind === "title") return t("Section heading")
    const id = c.item_ids?.[0]
    const section = [original.report, proposal.report]
      .flatMap((r) => r.blocks ?? [])
      .find((b) => (id ? b.item_ids.includes(id) : c.block_ids?.includes(b.id)))
    if (c.kind === "media") {
      const video = [proposal.report, original.report].some((r) =>
        r.video_references?.some((v) => v.item_id === id)
      )
      return [video ? t("Images and video") : t("Image"), section?.title]
        .filter(Boolean)
        .join(" · ")
    }
    return section?.title ?? t("Passage")
  }
  return (
    <section
      className="report-proposal-panel"
      aria-label={t("Proposed report changes")}
    >
      <h2 ref={heading} tabIndex={-1}>
        {t("Review changes")}
      </h2>
      {stale ? (
        <p role="alert">
          {t(
            "This proposal is based on an earlier report version. Refresh and request a new proposal before applying it."
          )}
        </p>
      ) : !changes.length ? (
        <p>{t("No changes to apply.")}</p>
      ) : (
        changes.length > 1 && (
          <p aria-live="polite">
            {t("{selected} of {total} selected", {
              selected: picked.length,
              total: changes.length,
            })}
          </p>
        )
      )}
      {!stale &&
        changes.map((c) => (
          <section className="report-change" key={c.id}>
            <label>
              <input
                type="checkbox"
                checked={picked.includes(c.id)}
                disabled={busy || !canEdit || adjusting}
                onChange={(e) =>
                  setPicked(
                    e.target.checked
                      ? [...picked, c.id]
                      : picked.filter((i) => i !== c.id)
                  )
                }
              />
              {title(c)}
            </label>
            <ChangeDetail
              change={c}
              before={original.report}
              after={proposal.report}
              renderSources={renderSources}
              renderMedia={renderMedia}
              splitMedia={media}
            />
          </section>
        ))}
      {error && <p role="alert">{error}</p>}
      {canEdit && !adjusting && (
        <div className="change-controls">
          {!stale && (
            <Button
              variant="outline"
              disabled={busy}
              onClick={() =>
                onAdjust(
                  changes.map((c) => c.id).filter((id) => !picked.includes(id))
                )
              }
            >
              <Sparkles />
              {t("Request adjustments")}
            </Button>
          )}
          <div>
            <Button variant="outline" disabled={busy} onClick={onDiscard}>
              {t("Discard proposal")}
            </Button>
            {!stale && !!changes.length && (
              <Button
                disabled={busy || !picked.length}
                onClick={() => onApply(picked)}
              >
                {picked.length === 1
                  ? t("Apply 1 change")
                  : t("Apply {count} changes", { count: picked.length })}
              </Button>
            )}
          </div>
        </div>
      )}
    </section>
  )
}
