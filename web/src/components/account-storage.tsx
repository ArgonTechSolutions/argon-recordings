import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Archive, HardDrive, RotateCcw } from "lucide-react"
import type { components } from "@/lib/schema"
import { request } from "@/lib/api"
import { useTranslation } from "@/lib/i18n"
import { Button } from "@/components/ui/button"
import { DialogDescription, DialogTitle } from "@/components/ui/dialog"

type Storage = components["schemas"]["AccountStorage"]
const size = (bytes: number) => bytes < 1024 ** 2
  ? `${Math.round(bytes / 1024)} KB`
  : bytes < 1024 ** 3
    ? `${(bytes / 1024 ** 2).toFixed(1)} MB`
    : `${(bytes / 1024 ** 3).toFixed(2)} GB`

export function AccountStorage({ onChange }: {
  onChange: (id: string, archived: boolean) => void
}) {
  const t = useTranslation()
  const cache = useQueryClient()
  const query = useQuery({
    queryKey: ["account-storage"],
    queryFn: () => request<Storage>("/api/account/storage"),
    staleTime: 0,
  })
  const change = useMutation({
    mutationFn: ({ id, archived }: { id: string; archived: boolean }) =>
      request(`/api/projects/${id}`, { method: "PATCH", body: JSON.stringify({ archived }) }),
    onSuccess: async (_, { id, archived }) => {
      await Promise.all([
        cache.invalidateQueries({ queryKey: ["account-storage"] }),
        cache.invalidateQueries({ queryKey: ["projects"] }),
      ])
      onChange(id, archived)
    },
  })
  return (
    <section className="account-storage">
      <DialogTitle><HardDrive size={18} /> {t("Storage")}</DialogTitle>
      <DialogDescription>
        {t("Media in your projects, including shared and archived projects. Archiving hides a project without freeing space.")}
      </DialogDescription>
      {query.isPending ? <p>{t("Loading storage…")}</p> : query.isError ?
        <p role="alert">{query.error.message}</p> : <>
          <p className="account-storage-total">{t("{size} used", {size: size(query.data.bytes_used)})}</p>
          <ul>
            {query.data.projects.map((item) => (
              <li key={item.project_id}>
                <div>
                  <span>{item.name}{item.archived ? ` · ${t("Archived")}` : ""}</span>
                  <small>{t("Original {size} · Retained {retained}", {size:size(item.source_bytes),retained:size(item.artifact_bytes)})}</small>
                  {item.role === "owner" && (
                    <Button size="sm" variant="outline" disabled={change.isPending} onClick={() => {
                      if (item.archived || window.confirm(t("Archive project {name}? Recordings remain stored and can be restored.", {name:item.name}))) {
                        change.mutate({id:item.project_id, archived:!item.archived})
                      }
                    }}>
                      {item.archived ? <RotateCcw size={14} /> : <Archive size={14} />}
                      {item.archived ? t("Restore") : t("Archive project")}
                    </Button>
                  )}
                </div>
                <strong>{size(item.bytes_used)}</strong>
              </li>
            ))}
          </ul>
        </>}
      {change.isError && <p role="alert">{change.error.message}</p>}
    </section>
  )
}
