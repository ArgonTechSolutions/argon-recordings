import { useTranslation } from "@/lib/i18n"
import { useState } from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { FolderInput } from "lucide-react"
import { PromiseButton } from "@/components/ui/promise-button"
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { ValueSelect } from "@/components/value-select"
import { request, type Project, type Recording } from "@/lib/api"

export function MoveRecording({
  recording,
  projects,
  onMoved,
  close,
}: {
  recording: Recording
  projects: Project[]
  close: () => void
  onMoved: (recording: Recording) => void
}) {
  const t = useTranslation()
  const cache = useQueryClient()
  const [destination, setDestination] = useState("")
  const [moving, setMoving] = useState(false)
  const choices = projects.filter(
    (p) => p.id !== recording.project_id && p.role !== "viewer"
  )
  const target = choices.find((p) => p.id === destination)
  const move = useMutation({
    mutationFn: () =>
      request<Recording>(`/api/recordings/${recording.id}/move`, {
        method: "POST",
        body: JSON.stringify({ project_id: destination }),
      }),
    retry: false,
  })
  const finishMove = (moved: Recording) => {
    cache.setQueryData<Recording[]>(
      ["recordings", moved.project_id],
      (rows) => [moved, ...(rows ?? []).filter((row) => row.id !== moved.id)]
    )
    onMoved(moved)
    close()
    for (const key of ["projects", "recordings", "search"])
      void cache.invalidateQueries({ queryKey: [key] })
  }
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !moving) close()
      }}
    >
      <DialogContent showCloseButton={!moving} aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>{t("Move recording")}</DialogTitle>
        </DialogHeader>
        <div className="rename-form">
          <strong className="wrap-anywhere">{recording.title}</strong>
          {choices.length ? (
            <>
              <label>
                {t("Destination project")}
                <ValueSelect
                  label={t("Destination project")}
                  className="w-full"
                  value={destination}
                  items={[
                    { value: "", label: t("Choose a project") },
                    ...choices.map((p) => ({ value: p.id, label: p.name })),
                  ]}
                  disabled={moving}
                  onChange={(id) => {
                    move.reset()
                    setDestination(id)
                  }}
                />
              </label>
              <p>
                {t(
                  "The recording, transcript and reports will use the destination project's access permissions. Members of the original project may lose access."
                )}
              </p>
              <PromiseButton
                icon={FolderInput}
                label={t("Move recording")}
                pendingLabel={t("Moving…")}
                disabled={!target || moving}
                action={() => move.mutateAsync()}
                onBusyChange={setMoving}
                onSuccess={finishMove}
              />
              {move.isError && <p role="alert">{move.error.message}</p>}
            </>
          ) : (
            <p>
              {t(
                "Create another project or ask for editing access to the destination project."
              )}
            </p>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
