import { LanguageSelect } from "@/components/language-select"
import { translate, useTranslation } from "@/lib/i18n"
import { useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { Check, Copy, RefreshCw, ShieldCheck } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { ValueSelect } from "@/components/value-select"
import { request, type Project } from "@/lib/api"
import type { Account } from "@/lib/account-session"
import type { components } from "@/lib/schema"

type Grant = components["schemas"]["GrantView"]
type Page = "Setup" | "Connections"
type Consent = { client_name: string; redirect_uri: string; expires: number }
const grantsPath = "/api/auth/agent-grants"
const failure = (error: unknown) =>
  error instanceof Error ? error.message : translate("Could not update your connections.")

function CopyPrompt({ text, label }: { text: string; label: string }) {
  const t = useTranslation()
  const [state, setState] = useState<"ready" | "copied" | "manual">("ready")
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text)
      setState("copied")
    } catch {
      setState("manual")
    }
  }
  return (
    <div className="agent-copy">
      <textarea
        readOnly
        aria-label={label}
        value={text}
        rows={4}
        onFocus={(e) => e.currentTarget.select()}
      />
      <Button type="button" onClick={copy}>
        {state === "copied" ? <Check /> : <Copy />}
        <span aria-live="polite">
          {state === "copied" ? t("Copied") : t("Copy {value}", { value: label.toLowerCase() })}
        </span>
      </Button>
      {state === "manual" && (
        <p role="status">
          {t("Clipboard unavailable. Select the text above and copy it manually.")}
        </p>
      )}
    </div>
  )
}

function Setup() {
  const t = useTranslation()
  const [client, setClient] = useState("codex")
  const metadata = useQuery({
    queryKey: ["mcp-resource"],
    queryFn: () =>
      request<{ resource: string }>(
        "/.well-known/oauth-protected-resource/mcp"
      ),
    retry: false,
  })
  if (metadata.isPending) return <p>{t("Finding the remote server…")}</p>
  if (metadata.isError)
    return (
      <p role="alert">
        {metadata.error.message}{" "}
        <Button onClick={() => void metadata.refetch()}>{t("Retry")}</Button>
      </p>
    )
  const url = metadata.data.resource
  const setup =
    client === "codex"
      ? t("Use Codex’s built-in MCP support. If missing, run \"codex mcp add argon-recordings --url {url}\". If already configured at this URL but signed out, run \"codex mcp login argon-recordings\". Keep other servers intact.", { url })
      : t("Register {url} as a remote Streamable HTTP MCP server named argon-recordings with OAuth. Use the client’s built-in connection flow.", { url })
  const prompt = t("Connect me to Argon Recordings. {setup}\nOpen the sign-in page and let me authorize access in my browser. Never ask for my password or tokens.\nOnce connected, call get_connection and confirm which projects are accessible. Use get_summary_guide for cited summaries. Do not read recordings during setup.", { setup })
  return (
    <section className="agent-stack">
      <div className="agent-row">
        <h3>{t("Connect your agent")}</h3>
        <ValueSelect
          label={t("MCP client")}
          value={client}
          onChange={setClient}
          items={[
            { value: "codex", label: "Codex" },
            { value: "other", label: t("Other MCP client") },
          ]}
        />
      </div>
      <p>
        {t("Paste the prompt into your agent. Sign in to Argon Recordings in the browser and approve the projects you want to share.")}
      </p>
      <CopyPrompt key={client + t.locale} text={prompt} label={t("Setup prompt")} />
      <div className="agent-hosted">
        <ShieldCheck size={19} />
        <div>
          <strong>{t("Recording summary skill included")}</strong>
          <p>
            {t("Your agent can load the current guide directly from this server for summaries with timestamps, decisions and action items.")}
          </p>
        </div>
      </div>
      <details>
        <summary>{t("Server URL for manual setup")}</summary>
        <Input
          aria-label={t("MCP server URL")}
          readOnly
          value={url}
          onFocus={(event) => event.target.select()}
        />
        <p>
          {t("Use Streamable HTTP and OAuth in a client that can reach this address.")}
        </p>
      </details>
    </section>
  )
}

function Approval({
  path,
  client,
  projects,
}: {
  path: string
  client: Consent
  projects: Project[]
}) {
  const t = useTranslation()
  const [ids, setIds] = useState<string[]>(() =>
    projects.length === 1 ? [projects[0].id] : []
  )
  const [derive, setDerive] = useState(false)
  const [days, setDays] = useState("30")
  const [pending, setPending] = useState(false)
  const [error, setError] = useState("")
  const selected = projects.filter((p) => ids.includes(p.id))
  const canDerive =
    selected.length > 0 && selected.every((p) => p.role !== "viewer")
  const valid = selected.length > 0 && selected.length === ids.length
  const decide = async (approve: boolean) => {
    if (pending || (approve && !valid)) return
    setPending(true)
    setError("")
    try {
      const result = await request<{ redirect_uri: string }>(path, {
        method: "POST",
        body: JSON.stringify({
          approve,
          project_ids: ids,
          derive_media: canDerive && derive,
          expires_in_days: Number(days),
        }),
      })
      window.location.replace(result.redirect_uri)
    } catch (error) {
      setError(failure(error))
      setPending(false)
    }
  }
  return (
    <form
      className="agent-stack"
      onSubmit={(event) => {
        event.preventDefault()
        void decide(true)
      }}
    >
      <section className="agent-client">
        <strong>{client.client_name}</strong>
        <p>
          {t("Unverified client name. Continue only if you started this connection. Your browser will return to")}
        </p>
        <code>{client.redirect_uri}</code>
      </section>
      {projects.length === 0 ? (
        <p>{t("Create or join a project before connecting.")}</p>
      ) : (
        <>
          <fieldset>
            <legend>{t("Projects ·")}{" "}{ids.length} {t("of 20 selected")}</legend>
            <div className="agent-projects">
              {projects.map((p) => (
                <label key={p.id}>
                  <input
                    type="checkbox"
                    checked={ids.includes(p.id)}
                    disabled={!ids.includes(p.id) && ids.length >= 20}
                    onChange={(e) => {
                      setIds(
                        e.target.checked
                          ? [...ids, p.id]
                          : ids.filter((id) => id !== p.id)
                      )
                      setDerive(false)
                    }}
                  />
                  <span>{p.name}</span>
                  <small>{t.label(p.role)}</small>
                </label>
              ))}
            </div>
          </fieldset>
          <p>
            {t("Read recordings, transcripts, speaker labels, marks and existing images in these projects. No report edits or account changes.")}
          </p>
          <label className="agent-check">
            <input
              type="checkbox"
              checked={canDerive && derive}
              disabled={!canDerive}
              onChange={(e) => setDerive(e.target.checked)}
            />
            {t("Allow screenshot and clip requests and cancellations")}
          </label>
          {selected.length > 0 && !canDerive && (
            <p>
              {t("Read only because at least one selected project has viewer access.")}
            </p>
          )}
        </>
      )}
      {error && <p role="alert">{error}</p>}
      <div className="agent-next">
        <label>
          {t("Expires in")}
          <ValueSelect
            label={t("Agent access expiry")}
            value={days}
            onChange={setDays}
            items={["1", "7", "30"].map((value) => ({
              value,
              label: value === "1" ? t("1 day") : value + t(" days"),
            }))}
          />
        </label>
        <div className="agent-row">
          <Button
            type="button"
            variant="outline"
            disabled={pending}
            onClick={() => void decide(false)}
          >
            {t("Deny")}
          </Button>
          <Button type="submit" disabled={!valid || pending}>
            {pending ? t("Saving…") : t("Allow access")}
          </Button>
        </div>
      </div>
    </form>
  )
}

export function AgentConsent({
  flow,
  account,
}: {
  flow: string
  account: Account
}) {
  const t = useTranslation()
  const path = "/api/auth/mcp-consent/" + flow
  const client = useQuery({
    queryKey: ["mcp-consent", account.id, flow],
    queryFn: () => request<Consent>(path),
    retry: false,
  })
  const projects = useQuery({
    queryKey: ["projects"],
    queryFn: () => request<Project[]>("/api/projects"),
  })
  return (
    <main className="agent-consent">
      <section className="agent-access account-dialog">
        <header>
          <LanguageSelect />
          <h1>{t("Connect to Argon Recordings")}</h1>
          <p>
            <ShieldCheck size={15} />
            {account.email}
          </p>
        </header>
        <div className="agent-body">
          {client.error || projects.error ? (
            <div className="agent-stack">
              <p role="alert">{failure(client.error ?? projects.error)}</p>
              <a href="/" className="agent-link">
                {t("Back to Recordings")}
              </a>
            </div>
          ) : client.data && projects.data ? (
            <Approval
              client={client.data}
              projects={projects.data}
              path={path}
            />
          ) : (
            <p>{t("Checking access…")}</p>
          )}
        </div>
      </section>
    </main>
  )
}

function Connections({
  grants,
  projects,
  refresh,
  refreshing,
}: {
  grants: Grant[]
  projects: Project[]
  refresh: () => Promise<unknown>
  refreshing: boolean
}) {
  const t = useTranslation()
  const date = (seconds: number) => new Date(seconds * 1000).toLocaleString(t.locale)
  const [confirm, setConfirm] = useState("")
  const [pending, setPending] = useState(false)
  const [error, setError] = useState("")
  const active = grants.filter((g) => !g.revoked && !g.expired)
  const history = grants.filter((g) => g.revoked || g.expired)
  const revoke = async (id: string) => {
    setPending(true)
    setError("")
    try {
      await request(`${grantsPath}/${id}`, { method: "DELETE" })
      await refresh()
      setConfirm("")
    } catch (error) {
      setError(failure(error))
    } finally {
      setPending(false)
    }
  }
  return (
    <div className="agent-stack">
      <div className="agent-row">
        <h3>{t("Active connections (")}{active.length})</h3>
        <Button
          size="sm"
          variant="ghost"
          disabled={refreshing || pending}
          onClick={() => void refresh()}
        >
          <RefreshCw />
          {refreshing ? t("Checking…") : t("Refresh")}
        </Button>
      </div>
      {active.length === 0 && (
        <p>
          {t("No active connections. Copy the prompt in Setup to connect your agent.")}
        </p>
      )}
      {active.map((g) => {
        const scope = g.project_ids.map((id) =>
          projects.find((p) => p.id === id)
        )
        return (
          <section className="agent-grant" key={g.id}>
            <strong>{g.label}</strong>
            <p>
              {scope
                .map((p) =>
                  p
                    ? p.name +
                      " · " +
                      (g.derive_media && p.role !== "viewer"
                        ? t("Read + media requests")
                        : t("Read only"))
                    : t("Project unavailable")
                )
                .join(", ")}
            </p>
            <p>{t("Expires")}{" "}{date(g.expires)}</p>
            <div className="agent-row">
              <span>
                {g.last_checked
                  ? t("Last check ") + date(g.last_checked)
                  : t("No connection check yet")}
              </span>
              {confirm !== g.id && (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={pending}
                  onClick={() => {
                    setConfirm(g.id)
                    setError("")
                  }}
                >
                  {t("Revoke")}
                </Button>
              )}
            </div>
            {confirm === g.id && (
              <>
                <p>
                  {t("This device will lose access immediately. Reconnecting requires new approval.")}
                </p>
                <div className="agent-row">
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={pending}
                    onClick={() => {
                      setConfirm("")
                      setError("")
                    }}
                  >
                    {t("Cancel")}
                  </Button>
                  <Button
                    size="sm"
                    variant="destructive"
                    disabled={pending}
                    onClick={() => void revoke(g.id)}
                  >
                    {pending ? t("Revoking…") : t("Confirm revoke")}
                  </Button>
                </div>
                {error && <p role="alert">{error}</p>}
              </>
            )}
          </section>
        )
      })}
      {active.length > 0 && (
        <details>
          <summary>{t("Try a cited summary")}</summary>
          <CopyPrompt
            key={t.locale}
            label={t("Example prompt")}
            text={t("Use Argon Recordings and get_summary_guide. Find my latest ready recording, ask which project if unclear, and summarize it in my language. Cite timestamps for decisions and actions, mention any gaps and use only retained evidence.")}
          />
        </details>
      )}
      {history.length > 0 && (
        <details>
          <summary>{t("History (")}{history.length})</summary>
          {history.map((g) => (
            <p key={g.id}>
              {g.label} · {g.revoked ? t("Revoked") : t("Expired")}{" "}
              {date(g.revoked ?? g.expires)}
            </p>
          ))}
        </details>
      )}
    </div>
  )
}

export function AgentAccess({
  account,
  onClose,
}: {
  account: Account
  onClose: () => void
}) {
  const t = useTranslation()
  const [page, setPage] = useState<Page>("Setup")
  const grants = useQuery({
    queryKey: ["agent-grants", account.id],
    queryFn: () => request<Grant[]>(grantsPath),
    retry: false,
  })
  const projects = useQuery({
    queryKey: ["projects"],
    queryFn: () => request<Project[]>("/api/projects"),
  })
  const refresh = () => Promise.all([grants.refetch(), projects.refetch()])
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DialogContent className="account-dialog agent-access">
        <DialogHeader>
          <DialogTitle>{t("MCP connections")}</DialogTitle>
          <DialogDescription>
            <ShieldCheck size={15} />
            {account.email}
          </DialogDescription>
        </DialogHeader>
        <nav aria-label={t("MCP setup")}>
          {(["Setup", "Connections"] as const).map((step) => (
            <button
              key={step}
              aria-current={page === step ? "page" : undefined}
              onClick={() => {
                setPage(step)
                if (step === "Connections") void refresh()
              }}
            >
              {t(step)}
            </button>
          ))}
        </nav>
        <div className="agent-body" key={page}>
          {page === "Setup" && <Setup />}
          {page !== "Setup" && (grants.error || projects.error) && (
            <div role="alert">
              {failure(grants.error ?? projects.error)}{" "}
              <Button
                size="sm"
                variant="outline"
                onClick={() => void refresh()}
              >
                {t("Retry")}
              </Button>
            </div>
          )}
          {page === "Connections" &&
            (grants.isPending ? (
              <p>{t("Checking access…")}</p>
            ) : (
              grants.data && (
                <Connections
                  grants={grants.data}
                  projects={projects.data ?? []}
                  refresh={refresh}
                  refreshing={grants.isFetching}
                />
              )
            ))}
        </div>
      </DialogContent>
    </Dialog>
  )
}
