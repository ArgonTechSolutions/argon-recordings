import { useTranslation } from "@/lib/i18n"
import type { ReactNode } from "react"
import type { components } from "@/lib/schema"

type Report = components["schemas"]["ReportDetail"]["report"]
type Item = Report["items"][number]

// Parse only explicit ISO dates. Relative/ambiguous deadlines remain unplaced.
function calendarDate(item: Item) {
  const value = item.due?.text ?? ""
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null
  const date = new Date(`${value}T12:00:00Z`)
  return Number.isFinite(+date) && date.toISOString().slice(0, 10) === value
    ? value
    : null
}

function dateLabel(
  date: Date,
  language: string,
  options: Intl.DateTimeFormatOptions
) {
  try {
    return date.toLocaleDateString(language, options)
  } catch {
    return date.toLocaleDateString("en", options)
  }
}

export function ReportBlocks({
  report,
  renderItem,
  renderMedia,
  renderText = (item) => item.text,
  renderTitle = (block) => block.title,
}: {
  report: Report
  renderItem: (item: Item, sectionId?: string) => ReactNode
  renderTitle?: (block: NonNullable<Report["blocks"]>[number]) => ReactNode
  renderText?: (item: Item, sectionId?: string) => ReactNode
  renderMedia: (item: Item) => ReactNode
}) {
  const t = useTranslation()
  const byId = new Map(report.items.map((item) => [item.id, item]))
  const covered = new Set(
    report.blocks?.flatMap((block) => block.item_ids) ?? []
  )
  return (
    <>
      {report.blocks?.map((block) => {
        const items = block.item_ids.map((id) => byId.get(id)!).filter(Boolean)
        const months = [
          ...new Set(
            items
              .map(calendarDate)
              .filter((date): date is string => !!date)
              .map((date) => date.slice(0, 7))
          ),
        ].sort()
        return (
          <section
            className={`report-widget report-widget-${block.kind}`}
            key={block.id}
          >
            <h2>{renderTitle(block)}</h2>
            {block.kind === "actions" ? (
              <div className="report-table-scroll">
                <table>
                  <thead>
                    <tr>
                      <th>{t("Action")}</th>
                      <th>{t("Responsible person")}</th>
                      <th>{t("Deadline")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {items.map((item) => (
                      <tr key={item.id}>
                        <td>
                          {renderText(item, block.id)}
                          {item.basis !== "explicit" && (
                            <small> · {t.label(item.basis)}</small>
                          )}
                        </td>
                        <td>{item.owner?.text ?? t("Not specified")}</td>
                        <td>{item.due?.text ?? t("Not specified")}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : block.kind === "calendar" ? (
              <>
                {months.map((month) => {
                  const [year, number] = month.split("-").map(Number)
                  const first = new Date(Date.UTC(year, number - 1, 1))
                  const days = new Date(Date.UTC(year, number, 0)).getUTCDate()
                  return (
                    <div className="report-calendar" key={month}>
                      <h3>
                        {dateLabel(first, report.language, {
                          month: "long",
                          year: "numeric",
                          timeZone: "UTC",
                        })}
                      </h3>
                      <div className="report-calendar-grid">
                        {Array.from({ length: 7 }, (_, day) => (
                          <div
                            className="report-weekday"
                            key={`weekday-${day}`}
                          >
                            {dateLabel(
                              new Date(Date.UTC(2024, 0, 1 + day)),
                              report.language,
                              {
                                weekday: "short",
                                timeZone: "UTC",
                              }
                            )}
                          </div>
                        ))}
                        {Array.from(
                          { length: (first.getUTCDay() + 6) % 7 },
                          (_, i) => (
                            <div aria-hidden="true" key={`blank-${i}`} />
                          )
                        )}
                        {Array.from({ length: days }, (_, i) => {
                          const date = `${month}-${String(i + 1).padStart(2, "0")}`
                          return (
                            <div className="report-calendar-day" key={date}>
                              <time dateTime={date}>{i + 1}</time>
                              {items
                                .filter((item) => calendarDate(item) === date)
                                .map((item) => (
                                  <p key={item.id}>
                                    {renderText(item, block.id)}
                                    {item.owner && (
                                      <small>{item.owner.text}</small>
                                    )}
                                  </p>
                                ))}
                            </div>
                          )
                        })}
                      </div>
                    </div>
                  )
                })}
                {items.some((item) => !calendarDate(item)) && (
                  <div className="report-unplaced">
                    <h3>{t("Dates to confirm")}</h3>
                    <p>
                      {t("Relative or unspecified deadlines are shown as stated.")}
                    </p>
                    {items
                      .filter((item) => !calendarDate(item))
                      .map((item) => (
                        <p key={item.id}>
                          <strong>
                            {item.due?.text ?? t("No deadline specified")}
                          </strong>{" "}
                          · {renderText(item, block.id)}
                          {item.owner && <> · {item.owner.text}</>}
                        </p>
                      ))}
                  </div>
                )}
              </>
            ) : block.kind === "key_points" ? (
              <ul className="report-key-points">
                {items.map((item) => (
                  <li key={item.id}>
                    {renderText(item, block.id)}
                    {item.basis !== "explicit" && (
                      <small> · {t.label(item.basis)}</small>
                    )}
                  </li>
                ))}
              </ul>
            ) : null}
            {["actions", "calendar", "key_points"].includes(block.kind) &&
              items.map(renderMedia)}
            {["actions", "calendar", "key_points"].includes(block.kind) ? (
              <details className="report-block-evidence">
                <summary>{t("Supporting evidence")}</summary>
                {items.map(item => renderItem(item, block.id))}
              </details>
            ) : (
              items.map(item => renderItem(item, block.id))
            )}
          </section>
        )
      })}
      {report.items.filter((item) => !covered.has(item.id)).map(item => renderItem(item))}
    </>
  )
}
