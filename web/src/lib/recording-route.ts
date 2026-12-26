export type RecordingView = "transcript" | "reports" | "questions"

export function readRecordingRoute() {
  const query = new URLSearchParams(location.search)
  const at = Number(query.get("at"))
  return {
    project: query.get("project") || undefined,
    recording: query.get("recording") || undefined,
    at: Number.isFinite(at) && at >= 0 ? at : 0,
    view: (query.get("view") === "questions"
      ? "questions"
      : query.get("view") === "reports"
        ? "reports"
        : "transcript") as RecordingView,
    report: query.get("report") || null,
    archived: query.get("archived") === "1",
  }
}

export function writeRecordingRoute(
  project: string,
  recording: string,
  at: number,
  view: RecordingView,
  report: string | null = null,
  archived = false,
  replace = false
) {
  const query = new URLSearchParams({ project, recording })
  if (at > 0) query.set("at", String(Math.round(at * 1000) / 1000))
  if (view !== "transcript") query.set("view", view)
  if (report) query.set("report", report)
  if (archived) query.set("archived", "1")
  const url = "?" + query
  if (location.search !== url)
    history[replace ? "replaceState" : "pushState"](history.state, "", url)
}
