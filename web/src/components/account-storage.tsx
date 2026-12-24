import { LoadingState } from "@/components/loading-state"
import { useMemo, useState } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Archive, HardDrive, RotateCcw, Trash2 } from "lucide-react"
import type { components } from "@/lib/schema"
import type { Recording } from "@/lib/api"
import { request } from "@/lib/api"
import { useTranslation } from "@/lib/i18n"
import { Button } from "@/components/ui/button"
import { DialogDescription, DialogTitle } from "@/components/ui/dialog"
import "./storage.css"

type Storage = components["schemas"]["AccountStorage"]
type Project = Storage["projects"][number]
const size = (bytes: number) =>
  bytes < 1024 ** 2
    ? `${Math.round(bytes / 1024)} KB`
    : bytes < 1024 ** 3
      ? `${(bytes / 1024 ** 2).toFixed(1)} MB`
      : `${(bytes / 1024 ** 3).toFixed(2)} GB`

export function AccountStorage({
  onChange,
}: {
  onChange: (id: string, archived: boolean) => void
}) {
  const t = useTranslation(),
    cache = useQueryClient()
  const [selected, setSelected] = useState<string[]>([]),
    [confirming, setConfirming] = useState(false),
    [done, setDone] = useState(0),
    [failed, setFailed] = useState(0)
  const query = useQuery({
    queryKey: ["account-storage"],
    staleTime: 0,
    refetchOnWindowFocus: false,
    queryFn: async () => {
      const storage = await request<Storage>("/api/account/storage")
      const candidates = (
        await Promise.all(
          storage.projects.map(async (project) => {
            if (project.role !== "owner" || project.source_bytes <= 0) return []
            const recordings = await request<Recording[]>(
              `/api/projects/${project.project_id}/recordings`
            )
            return recordings
              .filter((r) => r.source_available && r.status === "ready")
              .map((recording) => ({ recording, project }))
          })
        )
      )
        .flat()
        .sort((a, b) => b.recording.bytes - a.recording.bytes)
      return { storage, candidates }
    },
  })
  const archive = useMutation({
    mutationFn: ({ id, archived }: { id: string; archived: boolean }) =>
      request(`/api/projects/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ archived }),
      }),
    onSuccess: async (_, { id, archived }) => {
      await Promise.all([
        cache.invalidateQueries({ queryKey: ["account-storage"] }),
        cache.invalidateQueries({ queryKey: ["projects"] }),
      ])
      onChange(id, archived)
    },
  })
  const chosen = useMemo(
    () =>
      (query.data?.candidates ?? []).filter((c) =>
        selected.includes(c.recording.id)
      ),
    [query.data, selected]
  )
  const release = useMutation({
    mutationKey: ["clean-originals"],
    mutationFn: async () => {
      setDone(0)
      setFailed(0)
      let errors = 0,
        freed = 0
      for (const c of chosen) {
        try {
          const result = await request<{ bytes_freed: number }>(
            `/api/recordings/${c.recording.id}/source`,
            { method: "DELETE" }
          )
          freed += result.bytes_freed
        } catch {
          errors++
        }
        setDone((n) => n + 1)
      }
      setFailed(errors)
      return freed
    },
    onSuccess: async () => {
      setSelected([])
      setConfirming(false)
      await Promise.all([
        cache.invalidateQueries({ queryKey: ["account-storage"] }),
        cache.invalidateQueries({ queryKey: ["recordings"] }),
      ])
    },
  })
  const all =
    !!query.data?.candidates.length &&
    query.data.candidates.every((c) => selected.includes(c.recording.id))
  const bytes = chosen.reduce((n, c) => n + c.recording.bytes, 0)
  return (
    <section className="account-storage">
      <div className="storage-heading">
        <div>
          <DialogTitle>
            <HardDrive size={19} />
            {t("Storage")}
          </DialogTitle>
          <DialogDescription>
            {t(
              "Media in your projects, including shared and archived projects. Archiving hides a project without freeing space."
            )}
          </DialogDescription>
        </div>
      </div>
      {query.isPending ? (
        <LoadingState label={t("Loading storage…")} />
      ) : query.isError ? (
        <p role="alert">{query.error.message}</p>
      ) : (
        <>
          <div className="storage-summary">
            <div>
              <span>{t("Total storage")}</span>
              <strong>{size(query.data.storage.bytes_used)}</strong>
            </div>
            <div>
              <span>{t("Projects")}</span>
              <strong>{query.data.storage.project_count}</strong>
            </div>
            <div>
              <span>{t("Originals you can clean")}</span>
              <strong>{query.data.candidates.length}</strong>
            </div>
          </div>
          <section className="storage-cleanup">
            <div className="storage-section-heading">
              <div>
                <h3>{t("Original files")}</h3>
                <p>
                  {t(
                    "Remove saved originals while keeping transcripts, reports and processed captures."
                  )}
                </p>
              </div>
              {query.data.candidates.length > 0 && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={confirming}
                  onClick={() =>
                    setSelected(
                      all
                        ? []
                        : query.data!.candidates.map((c) => c.recording.id)
                    )
                  }
                >
                  {all ? t("Clear selection") : t("Select all")}
                </Button>
              )}
            </div>
            {query.data.candidates.length ? (
              <ul className="storage-recordings">
                {query.data.candidates.map(({ recording, project }) => (
                  <li key={recording.id}>
                    <label>
                      <input
                        type="checkbox"
                        checked={selected.includes(recording.id)}
                        disabled={confirming}
                        onChange={() =>
                          setSelected((ids) =>
                            ids.includes(recording.id)
                              ? ids.filter((id) => id !== recording.id)
                              : [...ids, recording.id]
                          )
                        }
                      />
                      <span>
                        <strong>{recording.title}</strong>
                        <small>
                          {project.name} · {size(recording.bytes)}
                        </small>
                      </span>
                    </label>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="storage-empty">
                {t("No original files are ready to clean up.")}
              </p>
            )}
            {!!chosen.length && !confirming && (
              <div className="storage-bulk">
                <span>
                  {t("{count} selected · {size} can be freed", {
                    count: chosen.length,
                    size: size(bytes),
                  })}
                </span>
                <Button
                  variant="destructive"
                  disabled={release.isPending}
                  onClick={() => setConfirming(true)}
                >
                  <Trash2 size={15} />
                  {t("Review cleanup")}
                </Button>
              </div>
            )}
            {confirming && (
              <div className="storage-confirm">
                <strong>
                  {chosen.length === 1
                    ? t("Remove 1 original file?")
                    : t("Remove {count} original files?", {
                        count: chosen.length,
                      })}
                </strong>
                <p>
                  {t(
                    "Free up to {size}. Transcripts, reports, processed audio and visual captures stay available. This cannot be undone.",
                    { size: size(bytes) }
                  )}
                </p>
                {release.isPending && (
                  <progress
                    value={done}
                    max={chosen.length}
                    aria-label={t("Cleanup progress")}
                  />
                )}
                <div>
                  <Button
                    variant="outline"
                    disabled={release.isPending}
                    onClick={() => setConfirming(false)}
                  >
                    {t("Cancel")}
                  </Button>
                  <Button
                    variant="destructive"
                    aria-busy={release.isPending}
                    disabled={release.isPending || !chosen.length}
                    onClick={() => release.mutate()}
                  >
                    {release.isPending
                      ? t("Removing {done} of {total}", {
                          done,
                          total: chosen.length,
                        })
                      : t("Remove originals")}
                  </Button>
                </div>
              </div>
            )}
            {release.isSuccess && release.data > 0 && (
              <p role="status">
                {t("Freed {size} of storage.", { size: size(release.data) })}
              </p>
            )}
            {release.isError && (
              <p role="alert">
                {t(
                  "Cleanup could not be completed. Refresh to check which files remain."
                )}
              </p>
            )}
            {failed > 0 && (
              <p role="alert">
                {t(
                  "Could not remove {count} original files. They remain available.",
                  { count: failed }
                )}
              </p>
            )}
          </section>
          <section className="storage-projects">
            <h3>{t("Projects")}</h3>
            <ul>
              {query.data.storage.projects.map((item) => (
                <ProjectRow
                  key={item.project_id}
                  item={item}
                  archive={archive}
                  locked={confirming}
                  t={t}
                />
              ))}
            </ul>
          </section>
        </>
      )}
    </section>
  )
}
function ProjectRow({
  item,
  archive,
  locked,
  t,
}: {
  item: Project
  locked: boolean
  archive: {
    isPending: boolean
    variables?: { id: string }
    mutate: (args: { id: string; archived: boolean }) => void
  }
  t: ReturnType<typeof useTranslation>
}) {
  return (
    <li>
      <div>
        <strong>
          {item.name}
          {item.archived ? ` · ${t("Archived")}` : ""}
        </strong>
        <small>
          {t("Original {size} · Retained {retained}", {
            size: size(item.source_bytes),
            retained: size(item.artifact_bytes),
          })}
        </small>
      </div>
      <b>{size(item.bytes_used)}</b>
      {item.role === "owner" && (
        <Button
          size="sm"
          variant="outline"
          aria-busy={archive.isPending && archive.variables?.id === item.project_id}
          disabled={locked || archive.isPending}
          onClick={() => {
            if (
              item.archived ||
              window.confirm(
                t(
                  "Archive project {name}? Recordings remain stored and can be restored.",
                  { name: item.name }
                )
              )
            )
              archive.mutate({ id: item.project_id, archived: !item.archived })
          }}
        >
          {item.archived ? <RotateCcw size={14} /> : <Archive size={14} />}
          {item.archived ? t("Restore") : t("Archive project")}
        </Button>
      )}
    </li>
  )
}
