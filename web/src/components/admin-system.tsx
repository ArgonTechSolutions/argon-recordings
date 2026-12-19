import { useTranslation } from "@/lib/i18n"
import { useState } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { request } from "@/lib/api"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import type { components } from "@/lib/schema"

type SystemState = components["schemas"]["SystemState"]
export function AdminSystem() {
  const t = useTranslation()
  const cache = useQueryClient()
  const [target, setTarget] = useState<string | null>(null)
  const state = useQuery({
    queryKey: ["admin-system"],
    queryFn: () => request<SystemState>("/api/admin/system"),
    refetchInterval: 5000,
  })
  const update = useMutation({
    mutationFn: (target: string) =>
      request("/api/admin/system/updates", {
        method: "POST",
        body: JSON.stringify({ target, confirm: "update-latest-main" }),
      }),
    onSuccess: () => {
      setTarget(null)
      void cache.invalidateQueries({ queryKey: ["admin-system"] })
      void cache.invalidateQueries({ queryKey: ["admin-audit"] })
    },
  })
  const check = useMutation({
    mutationFn: () =>
      request("/api/admin/system/check-updates", { method: "POST" }),
    onSuccess: () => {
      void cache.invalidateQueries({ queryKey: ["admin-system"] })
    },
  })
  const cancel = useMutation({
    mutationFn: (id: string) =>
      request(`/api/admin/system/updates/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      void cache.invalidateQueries({ queryKey: ["admin-system"] })
      void cache.invalidateQueries({ queryKey: ["admin-audit"] })
    },
  })
  const active = state.data?.updates.some(
    (update) => update.state === "queued" || update.state === "running"
  )
  return (
    <>
      <section className="admin-card">
        <h2>{t("Worker status")}</h2>
        <p>
          {t("Refreshes every five seconds. Workers are offline after 130 seconds without authenticated contact.")}
        </p>
        {state.isPending && <p>{t("Loading system status…")}</p>}
        {state.error && (
          <p role="alert">
            {t("System status unavailable. The app may be restarting; this page will retry:")}{" "}{state.error.message}
          </p>
        )}
        {state.data?.workers.length === 0 && <p>{t("No workers configured.")}</p>}
        {state.data?.workers.map((worker) => (
          <article className="admin-row" key={worker.id}>
            <div>
              <h3>{worker.id}</h3>
              <p>
                {worker.online ? t("Online") : t("Offline")} ·{" "}
                {worker.last_contact_seconds == null
                  ? t("No contact since app startup")
                  : t("Last contact {value}s ago", { value: Math.floor(worker.last_contact_seconds) })}
              </p>
              <p>
                {worker.active_tasks} {t("active task leases · Speaker identification")}{" "}
                {worker.diarization_available && worker.online
                  ? t("available")
                  : t("unavailable")}
              </p>
            </div>
          </article>
        ))}
      </section>
      <section className="admin-card">
        <h2>{t("Application & worker updates")}</h2>
        <Button
          variant="outline"
          disabled={check.isPending || !state.data?.hosts.some((h) => h.online)}
          onClick={() => check.mutate()}
        >
          {check.isPending ? t("Requesting check…") : t("Check for updates")}
        </Button>
        {check.error && <p role="alert">{check.error.message}</p>}
        {check.isSuccess && (
          <p role="status">
            {t("Check requested. Connected hosts will report shortly.")}
          </p>
        )}
        <p>
          {t("Update a host to the latest version on the main release branch. The main app and any workers on the same host update together. Remote worker hosts update separately.")}
        </p>
        <p>
          {t("Updates require the host update runner to be enabled by the installation owner. Updates create verified backups and retain them on failure; restoring a backup requires host recovery. Services on the selected host stop during the update; wait for active work to finish first.")}
        </p>
        {!state.data?.hosts.length && (
          <p>
            {t("No host runners connected. Enable the admin-runner command on each installation host to use these controls.")}
          </p>
        )}
        {state.data?.hosts.map((host) => (
          <article className="admin-row" key={host.target}>
            <div>
              <h3>
                {host.target === "app"
                  ? t("Main app & local workers")
                  : t("Remote {target}", { target: host.target })}
              </h3>
              <p>{t("Update runner:")}{" "}{host.online ? t("Connected") : t("Offline")}</p>
              <p role="status">
                {host.checking
                  ? t("Checking…")
                  : !host.check
                    ? t("Update status unknown — check for updates")
                    : !host.check_fresh
                      ? t("Update check expired — check again")
                      : host.check.state === "up_to_date"
                        ? t("Up to date")
                        : host.check.state === "available"
                          ? t("Update available")
                          : t("Check failed — verify host Git access and installed runtime")}
              </p>
              {host.check && (
                <small className="block">
                  {t("Last checked:")}{" "}
                  {new Date(host.check.checked_at * 1000).toLocaleString(t.locale)}
                </small>
              )}
              <small className="block">{t("Host source revision:")}{" "}{host.source_revision}</small>
            </div>
            <Button
              disabled={
                !host.online ||
                active ||
                update.isPending ||
                host.checking ||
                host.check?.state !== "available" ||
                !host.check_fresh
              }
              onClick={() => {
                update.reset()
                setTarget(host.target)
              }}
            >
              {t("Update host")}
            </Button>
          </article>
        ))}
        <h3>{t("Recent updates")}</h3>
        {state.data?.updates.length === 0 && <p>{t("No updates requested.")}</p>}
        {state.data?.updates.map((item) => (
          <article className="admin-row" key={item.id}>
            <div>
              <strong>
                {item.target} · {t.label(item.state)}
              </strong>
              <p>{new Date(item.updated * 1000).toLocaleString(t.locale)}</p>
              {item.error && <p role="alert">{t.label(item.error)}</p>}
              {item.state === "running" && (
                <p>
                  {t("If the host runner is offline, inspect the host before retrying. Interrupted updates are never replayed automatically.")}
                </p>
              )}
            </div>
            {item.state === "queued" && (
              <Button
                variant="outline"
                disabled={cancel.isPending}
                onClick={() => cancel.mutate(item.id)}
              >
                {t("Cancel update")}
              </Button>
            )}
          </article>
        ))}
        {cancel.error && <p role="alert">{cancel.error.message}</p>}
      </section>
      <Dialog
        open={target !== null}
        onOpenChange={(open) => {
          if (!open && !update.isPending) setTarget(null)
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {t("Update")}{" "}{target === "app" ? t("main app & local workers") : target}?
            </DialogTitle>
          </DialogHeader>
          <p>
            {t("This stops services on this host and updates to the latest main branch using the existing backup and rollback procedure. Finish active work before continuing. The main app may be unavailable briefly.")}
          </p>
          <Button
            disabled={update.isPending}
            onClick={() => target && update.mutate(target)}
          >
            {update.isPending ? t("Requesting…") : t("Confirm update")}
          </Button>
          <Button
            variant="outline"
            disabled={update.isPending}
            onClick={() => setTarget(null)}
          >
            {t("Cancel")}
          </Button>
          {update.error && <p role="alert">{update.error.message}</p>}
        </DialogContent>
      </Dialog>
    </>
  )
}
