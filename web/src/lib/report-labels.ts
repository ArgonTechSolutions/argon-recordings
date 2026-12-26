import type { Message } from "@/lib/i18n"
import type { components } from "@/lib/schema"

type Report = components["schemas"]["ReportDetail"]["report"]

export const passageLabels = {
  summary: "Summary",
  action: "Action",
  chapter: "Chapter",
  question: "Open question",
  decision: "Decision",
} satisfies Record<Report["items"][number]["kind"], Message>

export const blockLabels = {
  narrative: "Narrative",
  key_points: "Key points",
  actions: "Action list",
  calendar: "Calendar",
  figure: "Figure",
} satisfies Record<NonNullable<Report["blocks"]>[number]["kind"], Message>

export const coverageLabels = {
  complete: "Full coverage",
  partial: "Partial coverage",
} satisfies Record<Report["coverage"], Message>
