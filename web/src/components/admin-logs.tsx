import { useTranslation } from "@/lib/i18n"
import { useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { request } from "@/lib/api"
import { Button } from "@/components/ui/button"
import { ValueSelect } from "@/components/value-select"
import type { components } from "@/lib/schema"

type LogPage = components["schemas"]["LogPage"]

// Logs are stored in English. Localize known application events at display
// time, retaining the original codes, amounts and any unrecognized entries.
function logSummary(
  t: ReturnType<typeof useTranslation>,
  entry: LogPage["entries"][number]
) {
  const { summary, event } = entry
  if (t.locale === "en") return summary
  if (event === "report-generation-summary") {
    const match =
      /^Report generation (\w+); estimated cost \$([\d.]+); input tokens (\d+); output tokens (\d+)\.$/.exec(
        summary
      )
    if (match)
      return t(
        "Report generation {state}; estimated cost ${cost}; input tokens {input}; output tokens {output}.",
        {
          state: t.label(match[1]),
          cost: match[2],
          input: match[3],
          output: match[4],
        }
      )
  }
  const code = summary.match(/\(([\w ]+)\)/)?.[1]
  if (code) {
    if (event === "request-failed")
      return t("API request failed ({code}).", { code })
    if (event === "unhandled-error")
      return t(
        "API request failed ({code}). Inspect the app host log for details.",
        { code }
      )
    if (event === "worker-error")
      return t(
        "Processing cycle failed ({code}). Inspect the worker host log for details.",
        { code }
      )
  }
  return t.label(summary)
}

export function AdminLogs() {
  const t = useTranslation()
  const [category, setCategory] = useState("all")
  const [source, setSource] = useState("all")
  const [before, setBefore] = useState<number | null>(null)
  const logs = useQuery({
    queryKey: ["admin-logs", category, source, before],
    queryFn: () => {
      const params = new URLSearchParams()
      if (category !== "all") params.set("category", category)
      if (source !== "all") params.set("source", source)
      if (before != null) params.set("before", String(before))
      return request<LogPage>(`/api/admin/logs?${params}`)
    },
    refetchInterval: before == null ? 10000 : false,
  })
  return (
    <section className="admin-card">
      <h2>{t("Operational logs")}</h2>
      <p>
        {t(
          "Errors and summaries from the app and workers. Repeated identical events within a minute are grouped. The latest 10,000 entries are retained; credentials and recording content are excluded."
        )}
      </p>
      <div className="admin-inline">
        <ValueSelect
          label={t("Log category")}
          value={category}
          onChange={(value) => {
            setCategory(value)
            setBefore(null)
          }}
          items={[
            { value: "all", label: t("All categories") },
            { value: "errors", label: t("Errors") },
            { value: "usage", label: t("Usage summaries") },
            { value: "updates", label: t("Updates") },
            { value: "system", label: t("System") },
          ]}
        />
        <ValueSelect
          label={t("Log source")}
          value={source}
          onChange={(value) => {
            setSource(value)
            setBefore(null)
          }}
          items={[
            { value: "all", label: t("App & all workers") },
            { value: "app", label: t("Main app") },
            { value: "legacy", label: t("Legacy worker") },
            ...Array.from({ length: 8 }, (_, i) => ({
              value: `worker-${i + 1}`,
              label: t("Worker {value}", { value: i + 1 }),
            })),
          ]}
        />
        <Button
          variant="outline"
          onClick={() => {
            setBefore(null)
            void logs.refetch()
          }}
        >
          {t("Latest logs")}
        </Button>
      </div>
      {logs.isPending && <p>{t("Loading logs…")}</p>}
      {logs.error && (
        <p role="alert">
          {t("Could not load logs:")} {logs.error.message}
        </p>
      )}
      {logs.data?.entries.length === 0 && (
        <p>{t("No events in this category yet.")}</p>
      )}
      <ol className="operational-logs">
        {logs.data?.entries.map((entry) => (
          <li key={entry.id} className={`log-entry log-${entry.level}`}>
            <div>
              <strong>
                {t.label(entry.source)} · {t.label(entry.category)}
              </strong>
              <span>
                {t.label(entry.level)}
                {entry.occurrences > 1
                  ? t(" · {occurrences} occurrences", {
                      occurrences: entry.occurrences,
                    })
                  : ""}
              </span>
            </div>
            <time dateTime={new Date(entry.created * 1000).toISOString()}>
              {new Date(entry.created * 1000).toLocaleString(t.locale)}
            </time>
            <p>{logSummary(t, entry)}</p>
          </li>
        ))}
      </ol>
      {logs.data?.next_before != null && (
        <Button
          variant="outline"
          onClick={() => setBefore(logs.data!.next_before!)}
        >
          {t("Older logs")}
        </Button>
      )}
    </section>
  )
}
