import { useTranslation } from "@/lib/i18n"
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { MessageSquarePlus } from "lucide-react"
import { Button } from "@/components/ui/button"

// Read the selection before moving focus to the composer. Only a single
// passage can be a durable anchor in the report API.
export function SelectionComment({ onComment }: {
  onComment: (id: string, quote: string) => void
}) {
  const t = useTranslation()
  const edge = useRef<HTMLDivElement>(null)
  const [selection, setSelection] = useState<{id: string; quote: string; top: number} | null>(null)
  useEffect(() => {
    const root = edge.current!.parentElement!
    const update = () => {
      const selected = window.getSelection()
      const range = selected?.rangeCount && !selected.isCollapsed ? selected.getRangeAt(0) : null
      const node = range?.commonAncestorContainer
      const passage = (node instanceof Element ? node : node?.parentElement)?.closest<HTMLElement>("[data-item-id]")
      const quote = range?.toString().trim()
      if (!range || !quote || !passage?.dataset.itemId || !root.contains(passage)) {
        setSelection(null)
        return
      }
      const line = range.getClientRects()[0]
      if (line) setSelection({id: passage.dataset.itemId, quote,
        top: line.top - root.getBoundingClientRect().top + root.scrollTop + line.height / 2})
    }
    document.addEventListener("selectionchange", update)
    window.addEventListener("resize", update)
    return () => {
      document.removeEventListener("selectionchange", update)
      window.removeEventListener("resize", update)
    }
  }, [])
  return <div ref={edge} className="report-selection-edge" style={{top: selection?.top}}>
    {selection && <Button type="button" size="icon" aria-label={t("Comment on selection")} title={t("Comment on selection")}
      onMouseDown={event => event.preventDefault()}
      onClick={() => {
        onComment(selection.id, selection.quote)
        window.getSelection()?.removeAllRanges()
        setSelection(null)
      }}>
      <MessageSquarePlus aria-hidden="true" />
    </Button>}
  </div>
}

// Keep compact threads in document order. A tall thread pushes the next
// card down only as far as needed. On phones the active thread comes first.
export function CommentMargin({ children }: { children: ReactNode }) {
  const margin = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const list = margin.current!
    const original = list.closest(".report-workspace-layout")!.querySelector<HTMLElement>(".report-original")!
    const cards = Array.from(list.querySelectorAll<HTMLElement>("[data-thread]"))
    const passages = Array.from(original.querySelectorAll<HTMLElement>("[data-item-id]"))
    const position = () => {
      const wide = window.matchMedia("(min-width: 761px)").matches
      let bottom = list.getBoundingClientRect().top
      const offsets = cards.map(card => {
        const anchor = passages.find(el => el.dataset.itemId === card.dataset.thread)
        const target = anchor?.querySelector("mark") ?? anchor
        // The document thread belongs at the top of the margin, independent of page scroll.
        return {card, top: target?.getBoundingClientRect().top ?? (card.dataset.thread ? Infinity : -Infinity)}
      })
      offsets.sort((a, b) => a.top - b.top)
      offsets.forEach(({card, top}, order) => {
        const offset = wide && Number.isFinite(top) ? Math.max(0, top - bottom) : 0
        card.style.order = wide ? String(order) : ""
        card.style.marginTop = offset + "px"
        bottom += offset + card.getBoundingClientRect().height + 10
      })
    }
    position()
    const observer = new ResizeObserver(position)
    for (const el of [original, ...cards, ...original.children]) observer.observe(el)
    window.addEventListener("resize", position)
    return () => {
      observer.disconnect()
      window.removeEventListener("resize", position)
    }
  })
  return <div ref={margin} className="report-comment-overview">{children}</div>
}
