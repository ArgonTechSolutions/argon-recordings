import { useState } from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { Button } from "@/components/ui/button"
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
  const cache = useQueryClient()
  const [destination, setDestination] = useState("")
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
    onSuccess: (moved) => {
      cache.setQueryData<Recording[]>(
        ["recordings", moved.project_id],
        (rows) => [moved, ...(rows ?? []).filter((row) => row.id !== moved.id)]
      )
      onMoved(moved)
      close()
      for (const key of ["projects", "recordings", "search"])
        void cache.invalidateQueries({ queryKey: [key] })
    },
  })
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !move.isPending) close()
      }}
    >
      <DialogContent aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>Move recording</DialogTitle>
        </DialogHeader>
        <div className="rename-form">
          <strong className="wrap-anywhere">{recording.title}</strong>
          {choices.length ? (
            <>
              <label>
                Destination project
                <ValueSelect
                  label="Destination project"
                  className="w-full"
                  value={destination}
                  items={[
                    { value: "", label: "Choose a project" },
                    ...choices.map((p) => ({ value: p.id, label: p.name })),
                  ]}
                  disabled={move.isPending}
                  onChange={(id) => {
                    move.reset()
                    setDestination(id)
                  }}
                />
              </label>
              <p>
                The recording, transcript and reports will use the destination
                project's access permissions. Members of the original project
                may lose access.
              </p>
              <Button
                disabled={!target || move.isPending}
                onClick={() => move.mutate()}
              >
                {move.isPending ? "Moving…" : "Move recording"}
              </Button>
              {move.isError && <p role="alert">{move.error.message}</p>}
            </>
          ) : (
            <p>
              Create another project or ask for editing access to the
              destination project.
            </p>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
