import { useTranslation } from "@/lib/i18n"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import {
  ArrowDownToLine,
  Ellipsis,
  FolderInput,
  Pencil,
  Trash2,
  FileX2,
} from "lucide-react"
import { request, type Recording } from "@/lib/api"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"

export function RecordingActions({
  recording,
  rename,
  move,
  remove,
  removeSource,
  download,
  busy,
}: {
  recording: Recording
  rename?: () => void
  move?: () => void
  remove?: () => void
  removeSource?: () => void
  download?: () => void
  busy: boolean
}) {
  const t = useTranslation()
  if (!rename && !download && !remove && !removeSource) return null
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        className="recording-actions"
        aria-label={t("Recording actions for {title}", { title: recording.title })}
        title={t("Recording actions")}
      >
        <Ellipsis size={20} />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-60">
        {download && (
          <DropdownMenuItem onClick={download}>
            <ArrowDownToLine />
            {t("Download transcript")}
          </DropdownMenuItem>
        )}
        {rename && (
          <DropdownMenuItem onClick={rename}>
            <Pencil />
            {t("Rename")}
          </DropdownMenuItem>
        )}
        {move && (
          <DropdownMenuItem disabled={busy} onClick={move}>
            <FolderInput />
            {t("Move to project")}
          </DropdownMenuItem>
        )}
        {removeSource && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem disabled={busy} onClick={removeSource}>
              <FileX2 />
              {t("Remove original file")}
            </DropdownMenuItem>
          </>
        )}
        {remove && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              variant="destructive"
              disabled={busy}
              onClick={remove}
            >
              <Trash2 />
              {t("Delete recording")}
            </DropdownMenuItem>
            {busy && (
              <p className="px-3 py-2 text-xs text-muted-foreground">
                {t("Available after processing.")}
              </p>
            )}
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export function RemoveRecordingSource({
  recording,
  close,
  onRemoved,
}: {
  recording: Recording
  close: () => void
  onRemoved: (bytesFreed: number) => void
}) {
  const t = useTranslation()
  const cache = useQueryClient()
  const removal = useMutation({
    mutationFn: () =>
      request<{ bytes_freed: number }>(`/api/recordings/${recording.id}/source`, {
        method: "DELETE",
      }),
    onSuccess: (result) => {
      const key = ["recordings", recording.project_id]
      cache.setQueryData<Recording[]>(key, rows => rows?.map(row =>
        row.id === recording.id ? { ...row, source_available: false } : row))
      void cache.invalidateQueries({ queryKey: key })
      void cache.invalidateQueries({ queryKey: ["account-storage"] })
      onRemoved(result.bytes_freed)
    },
  })
  return (
    <Dialog open onOpenChange={(next) => { if (!next && !removal.isPending) close() }}>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>{t("Remove original file?")}</DialogTitle>
          <DialogDescription>
            <strong className="block break-words">{recording.title}</strong>
            {t("This frees storage and keeps the transcript, reports, extracted audio and visual captures. Everyone in the project will lose access to the original and the ability to extract new captures. This cannot be undone.")}
          </DialogDescription>
        </DialogHeader>
        {removal.isError && <p role="alert">{removal.error.message}</p>}
        <DialogFooter>
          <Button variant="outline" disabled={removal.isPending} onClick={close}>{t("Cancel")}</Button>
          <Button variant="destructive" aria-busy={removal.isPending} disabled={removal.isPending} onClick={() => removal.mutate()}>
            {removal.isPending ? t("Removing…") : t("Remove original file")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export function DeleteRecording({
  recording,
  close,
  onDeleted,
}: {
  recording: Recording
  close: () => void
  onDeleted: () => void
}) {
  const t = useTranslation()
  const cache = useQueryClient()
  const deletion = useMutation({
    mutationFn: () =>
      request<void>(`/api/recordings/${recording.id}`, { method: "DELETE" }),
    retry: false,
    onSuccess: () => {
      cache.setQueryData<Recording[]>(
        ["recordings", recording.project_id],
        (rows) => rows?.filter((row) => row.id !== recording.id)
      )
      cache.removeQueries({
        predicate: (query) => query.queryKey[1] === recording.id,
      })
      onDeleted()
      for (const key of ["projects", "recordings", "search"])
        void cache.invalidateQueries({ queryKey: [key] })
    },
  })
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !deletion.isPending) close()
      }}
    >
      <DialogContent
        showCloseButton={false}
        className="max-h-[90dvh] overflow-y-auto"
      >
        <DialogHeader>
          <DialogTitle>{t("Delete recording?")}</DialogTitle>
          <DialogDescription className="wrap-anywhere">
            {t("This permanently deletes")}{" "}<strong>{recording.title}</strong>{t(", its original file, transcript, reports and annotations for everyone in this project. This cannot be undone.")}
          </DialogDescription>
        </DialogHeader>
        {deletion.isError && <p role="alert">{deletion.error.message}</p>}
        <DialogFooter>
          <Button
            variant="outline"
            disabled={deletion.isPending}
            onClick={close}
          >
            {t("Cancel")}
          </Button>
          <Button
            variant="destructive"
            aria-busy={deletion.isPending}
            disabled={deletion.isPending}
            onClick={() => deletion.mutate()}
          >
            {deletion.isPending ? t("Deleting…") : t("Delete recording")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
