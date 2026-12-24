import { LoadingState } from "@/components/loading-state"
import { useEffect, useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { AudioLines, Folder, Search } from "lucide-react"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { useTranslation } from "@/lib/i18n"
import { request, type Project } from "@/lib/api"
import type { components } from "@/lib/schema"

type Hit = components["schemas"]["LibraryHit"]

export function LibrarySearch({
  projects,
  openProject,
  openRecording,
}: {
  projects: Project[]
  openProject: (project: string) => void
  openRecording: (hit: Hit) => void
}) {
  const t = useTranslation()
  const [open, setOpen] = useState(false)
  const [input, setInput] = useState("")
  const [q, setQ] = useState("")
  useEffect(() => {
    const timer = setTimeout(() => setQ(input.trim()), 200)
    return () => clearTimeout(timer)
  }, [input])
  const hits = useQuery({
    queryKey: ["library", q],
    queryFn: ({ signal }) =>
      request<Hit[]>("/api/library?q=" + encodeURIComponent(q), { signal }),
    enabled: open,
    staleTime: 0,
  })
  const matches = q
    ? projects.filter((p) =>
        p.name.toLocaleLowerCase().includes(q.toLocaleLowerCase())
      )
    : []
  const names = new Map(projects.map((p) => [p.id, p.name]))
  const close = () => {
    setOpen(false)
    setInput("")
    setQ("")
  }
  return (
    <>
      <button className="nav-item" onClick={() => setOpen(true)}>
        <Search size={16} />
        {t("Search library")}
      </button>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!next) close()
        }}
      >
        <DialogContent className="library-search" aria-describedby={undefined}>
          <DialogTitle>{t("Search library")}</DialogTitle>
          <Input
            type="search"
            autoFocus
            value={input}
            maxLength={150}
            aria-label={t("Projects, recordings or spoken words")}
            placeholder={t("Projects, recordings or spoken words")}
            onChange={(e) => setInput(e.target.value)}
          />
          <div className="library-hits" key={q}>
            {!!matches.length && <h3>{t("Projects")}</h3>}
            {matches.map((p) => (
              <button
                key={p.id}
                onClick={() => {
                  close()
                  openProject(p.id)
                }}
              >
                <Folder size={16} />
                <span>{p.name}</span>
              </button>
            ))}
            <h3>{q ? t("Recordings") : t("Recent recordings")}</h3>
            {hits.isError ? (
              <p role="alert">{hits.error.message}</p>
            ) : hits.isPending || q !== input.trim() ? (
              <LoadingState label={t("Searching transcripts…")} rows={2} />
            ) : !hits.data.length ? (
              <p>{t("No recordings found")}</p>
            ) : (
              hits.data.map((hit, i) => (
                <button
                  key={i}
                  onClick={() => {
                    close()
                    openRecording(hit)
                  }}
                >
                  <AudioLines size={16} />
                  <span>
                    <strong>{hit.title}</strong>
                    <small>
                      {names.get(hit.project_id)}
                      {hit.start != null &&
                        " · " +
                          Math.floor(hit.start / 60) +
                          ":" +
                          String(Math.floor(hit.start % 60)).padStart(2, "0")}
                    </small>
                    {hit.excerpt && <span>{hit.excerpt}</span>}
                  </span>
                </button>
              ))
            )}
          </div>
        </DialogContent>
      </Dialog>
    </>
  )
}
