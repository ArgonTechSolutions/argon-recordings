import { TranscriptionDebug } from "./transcription-debug"
import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { request, preview } from "@/lib/api"
import { setSessionTransport, type AccountSession } from "@/lib/account-session"
import { UserRound, LogOut, Shield, Menu, Layers3, Plug } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { ValueSelect } from "@/components/value-select"
import { AdminSecurity } from "./admin-security"
import { AdminAI } from "./admin-ai"
import { AdminBudgets, MonthlyUsage } from "./usage-budgets"
import { AdminSystem } from "./admin-system"
import { AdminLogs } from "./admin-logs"
import { AgentAccess, AgentConsent } from "./agent-access"
import "./accounts.css"

const Session = createContext<AccountSession | null>(null)
export const useAccountSession = () => useContext(Session)
const message = (error: unknown) =>
  error instanceof Error ? error.message : "Something went wrong"

export function AuthGate({
  children,
  audience = "app",
}: {
  children: ReactNode
  audience?: "app" | "admin"
}) {
  const cache = useQueryClient()
  const previous = useRef<string | null | undefined>(undefined)
  const [accessGeneration, setAccessGeneration] = useState(0)
  const [error, setError] = useState(
    new URLSearchParams(location.search).has("auth_error")
      ? "Single sign-on could not be completed. Try again."
      : ""
  )
  const [pending, setPending] = useState(false)
  const [enrolling, setEnrolling] = useState(false)
  const session = useQuery({
    queryKey: ["account-session", audience],
    enabled: !preview,
    queryFn: async () => {
      const value = await request<AccountSession>(
        `/api/auth/session?audience=${audience}`
      )
      const identity = value.user?.id ?? null
      if (previous.current !== undefined && previous.current !== identity) {
        cache.removeQueries({
          predicate: (query) => query.queryKey[0] !== "account-session",
        })
      }
      previous.current = identity
      setSessionTransport(value, audience)
      return value
    },
    staleTime: 5000,
    retry: false,
  })
  const userId = session.data?.user?.id ?? null
  const refetchSession = session.refetch
  useEffect(() => {
    const changed = () => {
      cache.clear()
      setAccessGeneration((value) => value + 1)
      void refetchSession()
    }
    window.addEventListener("recordings-access-changed", changed)
    return () =>
      window.removeEventListener("recordings-access-changed", changed)
  }, [cache, refetchSession])
  const pendingMcp = new URLSearchParams(location.search).get("mcp")
  const mcpFlow = audience === "app" && pendingMcp && /^[a-f0-9]{32}$/.test(pendingMcp) ? pendingMcp : null
  const fragment = new URLSearchParams(location.hash.slice(1))
  const invitation = fragment.get("invite")
  const reset = fragment.get("reset")
  if (preview) return children
  if (session.isPending) return <main className="account-screen">Loading…</main>
  if (session.isError)
    return (
      <main className="account-screen">
        <p role="alert">Sign-in service unavailable.</p>
        <Button onClick={() => session.refetch()}>Try again</Button>
      </main>
    )
  const value = session.data!
  if (!value.enabled)
    return audience === "admin" ? (
      <main className="account-screen">
        Enable account mode to manage this instance.
      </main>
    ) : (
      children
    )
  if (audience === "admin" && value.user && (!value.mfa_verified || enrolling))
    return (
      <main className="account-screen">
        <AdminSecurity
          locked
          onEnrollment={() => setEnrolling(true)}
          onVerified={async () => {
            setEnrolling(false)
            await session.refetch()
          }}
        />
      </main>
    )
  if (value.user && !invitation && !reset)
    return (
      <Session.Provider key={`${userId}:${accessGeneration}`} value={value}>
        {mcpFlow ? <AgentConsent flow={mcpFlow} account={value.user} /> : children}
      </Session.Provider>
    )
  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setPending(true)
    setError("")
    const form = new FormData(event.currentTarget)
    try {
      const password = String(form.get("password"))
      if (reset)
        await request("/api/auth/reset-password", {
          method: "POST",
          body: JSON.stringify({ token: reset, password }),
        })
      else if (invitation)
        await request("/api/auth/accept-invitation", {
          method: "POST",
          body: JSON.stringify({
            token: invitation,
            name: form.get("name"),
            password,
          }),
        })
      else
        await request("/api/auth/login", {
          method: "POST",
          body: JSON.stringify({
            email: form.get("email"),
            password,
            audience,
          }),
        })
      if (!mcpFlow) history.replaceState(null, "", location.pathname)
      cache.removeQueries({
        predicate: (query) => query.queryKey[0] !== "account-session",
      })
      await session.refetch()
    } catch (error) {
      setError(message(error))
    } finally {
      setPending(false)
    }
  }
  async function singleSignOn() {
    setPending(true)
    setError("")
    try {
      const response = await request<{ url: string }>("/api/auth/oidc/start", {
        method: "POST",
        body: JSON.stringify({ audience, invitation }),
      })
      if (mcpFlow) sessionStorage.setItem("recordings-mcp-return", mcpFlow)
      location.assign(response.url)
    } catch (error) {
      setError(message(error))
      setPending(false)
    }
  }
  return (
    <main className="account-screen">
      <form onSubmit={submit} className="account-form">
        <h1>
          {reset
            ? "Reset password"
            : invitation
              ? "Accept invitation"
              : audience === "admin"
                ? "Instance administration"
                : "Sign in"}
        </h1>
        {mcpFlow && <p>Sign in to review access for an MCP client. Only continue if you started this connection.</p>}
        {invitation && (
          <label>
            Name
            <Input name="name" autoComplete="name" required maxLength={100} />
          </label>
        )}
        {!invitation && !reset && (
          <label>
            Email
            <Input name="email" type="email" autoComplete="username" required />
          </label>
        )}
        <label>
          Password
          <Input
            name="password"
            type="password"
            autoComplete={
              invitation || reset ? "new-password" : "current-password"
            }
            required
            minLength={invitation || reset ? 15 : undefined}
            maxLength={128}
          />
        </label>
        {(invitation || reset) && <small>Use 15–128 characters.</small>}
        <Button type="submit" disabled={pending}>
          {pending
            ? "Please wait…"
            : reset
              ? "Save password"
              : invitation
                ? "Create account"
                : "Sign in"}
        </Button>
        {value.oidc && !reset && (
          <Button
            type="button"
            variant="outline"
            onClick={singleSignOn}
            disabled={pending}
          >
            Continue with single sign-on
          </Button>
        )}
        {error && <p role="alert">{error}</p>}
        {!invitation && !reset && (
          <small>
            Ask your instance administrator for an invitation or password reset.
          </small>
        )}
      </form>
    </main>
  )
}

export function AccountControls() {
  const session = useContext(Session)
  const [open, setOpen] = useState(false)
  const [error, setError] = useState("")
  const [mcpOpen, setMcpOpen] = useState(false)
  const [adminAccessError, setAdminAccessError] = useState("")
  const [checkingAdminAccess, setCheckingAdminAccess] = useState(false)
  if (!session?.user) return null
  async function logout(all = false) {
    try {
      await request(all ? "/api/auth/logout-all" : "/api/auth/logout", {
        method: "POST",
      })
      location.reload()
    } catch (error) {
      setError(message(error))
    }
  }
  async function openAdministration(
    event: React.MouseEvent<HTMLAnchorElement>
  ) {
    event.preventDefault()
    if (checkingAdminAccess) return
    setCheckingAdminAccess(true)
    setAdminAccessError("")
    try {
      const response = await fetch("/admin/", { cache: "no-store", signal: AbortSignal.timeout(8000) })
      if (!response.ok || !response.headers.get("content-type")?.includes("text/html")) {
        throw new Error("Private administration route unavailable")
      }
      location.assign("/admin/")
    } catch {
      setAdminAccessError(
        "Administration is unavailable here. Connect to Argon Network and retry. Already connected? Ask your administrator to check private DNS."
      )
    } finally {
      setCheckingAdminAccess(false)
    }
  }
  return (
    <div className="account-controls">
      <span>{session.user.name}</span>
      <Button variant="ghost" onClick={() => setOpen(true)}>
        <UserRound size={16} /> Account
      </Button>
      <Button variant="ghost" onClick={() => setMcpOpen(true)}>
        <Plug size={16} /> MCP connections
      </Button>
      {mcpOpen && (
        <AgentAccess key={session.user.id} account={session.user} onClose={() => setMcpOpen(false)} />
      )}
      {!!session.user.admin && (
        <a
          href="/admin/"
          onClick={openAdministration}
          aria-busy={checkingAdminAccess}
        >
          <Shield size={16} /> {checkingAdminAccess ? "Checking access…" : "Administration"}
        </a>
      )}
      {adminAccessError && (
        <p className="account-admin-access-error" role="alert">
          {adminAccessError}
        </p>
      )}
      <Button variant="ghost" onClick={() => logout()}>
        <LogOut size={16} /> Sign out
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="account-dialog">
          <DialogHeader>
            <DialogTitle>Account</DialogTitle>
          </DialogHeader>
          <p>{session.user.email}</p>
          {open && !!session.user.admin && <TranscriptionDebug adminId={session.user.id} />}
          {open && <MonthlyUsage />}
          <form
            className="account-form"
            onSubmit={async (event) => {
              event.preventDefault()
              const form = new FormData(event.currentTarget)
              try {
                await request("/api/auth/password", {
                  method: "POST",
                  body: JSON.stringify({
                    current: form.get("current"),
                    password: form.get("password"),
                  }),
                })
                location.reload()
              } catch (error) {
                setError(message(error))
              }
            }}
          >
            <label>
              Current password
              <Input
                name="current"
                type="password"
                autoComplete="current-password"
                required
              />
            </label>
            <label>
              New password
              <Input
                name="password"
                type="password"
                autoComplete="new-password"
                required
                minLength={15}
                maxLength={128}
              />
            </label>
            <Button type="submit">Change password and sign out</Button>
          </form>
          {session.oidc && (
            <Button
              variant="outline"
              onClick={async () => {
                try {
                  const result = await request<{ url: string }>(
                    "/api/auth/oidc/start",
                    { method: "POST", body: JSON.stringify({ link: true }) }
                  )
                  location.assign(result.url)
                } catch (error) {
                  setError(message(error))
                }
              }}
            >
              Link single sign-on
            </Button>
          )}
          <Button variant="outline" onClick={() => logout(true)}>
            Sign out all devices
          </Button>
          <Button variant="outline" onClick={() => {
            setOpen(false)
            setMcpOpen(true)
          }}>
            <Plug /> Manage MCP connections
          </Button>
          {error && <p role="alert">{error}</p>}
        </DialogContent>
      </Dialog>
    </div>
  )
}

type User = {
  id: string
  email: string
  name: string
  admin: number
  disabled: number
}
type Settings = {
  registration: "invite" | "closed"
  oidc: { issuer: string } | null
}
const adminTabs = [
  "Users",
  "AI & budgets",
  "Security",
  "System",
  "Activity",
  "Logs",
] as const
type AdminTab = (typeof adminTabs)[number]

export function AdminPanel() {
  const [menuOpen, setMenuOpen] = useState(false)
  const [tab, setTab] = useState<AdminTab>(() => {
    const value = new URLSearchParams(location.search).get("tab")
    return adminTabs.find((tab) => tab === value) ?? "Users"
  })
  const session = useContext(Session)
  const cache = useQueryClient()
  const [error, setError] = useState("")
  const [link, setLink] = useState("")
  const users = useQuery({
    queryKey: ["admin-users"],
    queryFn: () => request<User[]>("/api/admin/users"),
  })
  const settings = useQuery({
    queryKey: ["admin-settings"],
    queryFn: () => request<Settings>("/api/admin/settings"),
  })
  const invitations = useQuery({
    queryKey: ["admin-invitations"],
    queryFn: () =>
      request<{ email: string; expires: number; used: number | null }[]>(
        "/api/admin/invitations"
      ),
  })
  const audit = useQuery({
    queryKey: ["admin-audit"],
    queryFn: () =>
      request<
        { id: number; action: string; target: string | null; created: number }[]
      >("/api/admin/audit"),
  })
  async function act(path: string, method: string, body?: unknown) {
    setError("")
    setLink("")
    try {
      const result = await request<{ token?: string }>(path, {
        method,
        body: body ? JSON.stringify(body) : undefined,
      })
      if (result.token)
        setLink(
          `${location.origin}/#${path.endsWith("/reset") ? "reset" : "invite"}=${result.token}`
        )
      await cache.invalidateQueries({
        predicate: (q) => String(q.queryKey[0]).startsWith("admin-"),
      })
    } catch (error) {
      setError(message(error))
    }
  }
  return (
    <main className="admin-screen">
      <header>
        <Button
          variant="outline"
          className="admin-menu-trigger"
          aria-label="Open admin navigation"
          aria-expanded={menuOpen}
          onClick={() => setMenuOpen(true)}
        >
          <Menu size={20} />
        </Button>
        <h1>
          <span className="admin-desktop-control">Instance administration</span>
          <span className="admin-mobile-title">Administration</span>
        </h1>
        <a href="/" className="admin-desktop-control">
          Recordings
        </a>
        <a
          href="/"
          className="admin-mobile-brand"
          aria-label="Argon Recordings"
        >
          <Layers3 size={22} />
        </a>
        <Button
          variant="outline"
          className="admin-desktop-control"
          onClick={async () => {
            await request("/api/auth/logout", { method: "POST" })
            location.reload()
          }}
        >
          Sign out
        </Button>
      </header>
      <p className="admin-desktop-control">
        {session?.user?.name} · {session?.user?.email}
      </p>
      <div className="admin-layout">
        <aside className="admin-sidebar">
          <p className="muted">Manage instance</p>
          <nav
            className="admin-navigation"
            aria-label="Administration sections"
          >
            {adminTabs.map((value) => (
              <Button
                key={value}
                variant={tab === value ? "default" : "outline"}
                aria-current={tab === value ? "page" : undefined}
                onClick={() => {
                  setMenuOpen(false)
                  setTab(value)
                  const url = new URL(location.href)
                  url.searchParams.set("tab", value)
                  history.replaceState(null, "", url)
                }}
              >
                {value}
              </Button>
            ))}
          </nav>
        </aside>
        <Dialog open={menuOpen} onOpenChange={setMenuOpen}>
          <DialogContent
            className="admin-menu-dialog"
            style={{ top: 0, left: 0, translate: "0 0", transform: "none" }}
          >
            <DialogHeader>
              <DialogTitle>Administration</DialogTitle>
            </DialogHeader>
            <nav
              className="admin-navigation"
              aria-label="Administration sections"
            >
              {adminTabs.map((value) => (
                <Button
                  key={value}
                  variant={tab === value ? "default" : "outline"}
                  aria-current={tab === value ? "page" : undefined}
                  onClick={() => {
                    setMenuOpen(false)
                    setTab(value)
                    const url = new URL(location.href)
                    url.searchParams.set("tab", value)
                    history.replaceState(null, "", url)
                  }}
                >
                  {value}
                </Button>
              ))}
            </nav>
            <div className="admin-menu-account">
              <strong>{session?.user?.name}</strong>
              <span>{session?.user?.email}</span>
              <a href="/">Back to recordings</a>
              <Button
                variant="outline"
                onClick={async () => {
                  try {
                    await request("/api/auth/logout", { method: "POST" })
                    location.reload()
                  } catch (error) {
                    setError(message(error))
                  }
                }}
              >
                Sign out
              </Button>
              {error && <p role="alert">{error}</p>}
            </div>
          </DialogContent>
        </Dialog>
        <section aria-label={`${tab} administration`} className="admin-content">
          {tab === "Security" && (
            <>
              <section className="admin-card">
                <h2>Passkeys and recovery</h2>
                <AdminSecurity
                  onVerified={async () => {
                    await cache.refetchQueries({
                      queryKey: ["account-session", "admin"],
                    })
                  }}
                />
              </section>
            </>
          )}
          {tab === "System" && <AdminSystem />}
          {tab === "Logs" && <AdminLogs />}
          {(error || users.isError || settings.isError) && (
            <p role="alert">
              {error ||
                "Administration could not be loaded. Sign in again and retry."}
            </p>
          )}
          {link && (
            <section className="admin-card">
              <label>
                Share this one-time link
                <Input
                  aria-label="One-time link"
                  value={link}
                  readOnly
                  onFocus={(event) => event.target.select()}
                />
              </label>
              <Button variant="outline" onClick={() => setLink("")}>
                Dismiss
              </Button>
            </section>
          )}
          {tab === "AI & budgets" && (
            <>
              <AdminBudgets users={users.data ?? []} />
              <AdminAI />
            </>
          )}
          {tab === "Users" && (
            <>
              <section className="admin-card">
                <h2>Registration</h2>
                {settings.data && (
                  <ValueSelect
                    label="Registration policy"
                    value={settings.data.registration}
                    onChange={(registration) =>
                      act("/api/admin/settings", "PATCH", { registration })
                    }
                    items={[
                      { value: "invite", label: "Invitation only" },
                      { value: "closed", label: "Closed" },
                    ]}
                  />
                )}
                <p>
                  {settings.data?.oidc
                    ? `Single sign-on: ${settings.data.oidc.issuer}`
                    : "Single sign-on is not configured."}
                </p>
              </section>
              <section className="admin-card">
                <h2>Invite a user</h2>
                <form
                  className="admin-inline"
                  onSubmit={(event) => {
                    event.preventDefault()
                    const form = new FormData(event.currentTarget)
                    void act("/api/admin/invitations", "POST", {
                      email: form.get("email"),
                    })
                  }}
                >
                  <Input
                    aria-label="Invitation email"
                    name="email"
                    type="email"
                    placeholder="Email address"
                    required
                  />
                  <Button
                    type="submit"
                    disabled={settings.data?.registration !== "invite"}
                  >
                    Create invitation
                  </Button>
                </form>
                {invitations.error && (
                  <p role="alert">
                    Could not load invitations: {invitations.error.message}
                  </p>
                )}
                {invitations.data
                  ?.filter((invite) => !invite.used)
                  .map((invite) => (
                    <div className="admin-row" key={invite.email}>
                      <span>{invite.email}</span>
                      <Button
                        variant="ghost"
                        onClick={() =>
                          act("/api/admin/invitations", "DELETE", {
                            email: invite.email,
                          })
                        }
                      >
                        Revoke invitation
                      </Button>
                    </div>
                  ))}
              </section>
              <section className="admin-card">
                <h2>Users</h2>
                {users.data?.map((user) => (
                  <article className="admin-row" key={user.id}>
                    <div>
                      <strong>{user.name}</strong>
                      <p>{user.email}</p>
                      <small>
                        {user.disabled
                          ? "Suspended"
                          : user.admin
                            ? "Administrator"
                            : "Member"}
                      </small>
                    </div>
                    <div className="admin-actions">
                      <Button
                        variant="outline"
                        onClick={() =>
                          act(`/api/admin/users/${user.id}`, "PATCH", {
                            admin: !user.admin,
                            disabled: !!user.disabled,
                          })
                        }
                      >
                        {user.admin ? "Remove admin" : "Make admin"}
                      </Button>
                      <Button
                        variant="outline"
                        onClick={() =>
                          act(`/api/admin/users/${user.id}`, "PATCH", {
                            admin: !!user.admin,
                            disabled: !user.disabled,
                          })
                        }
                      >
                        {user.disabled ? "Reactivate" : "Suspend"}
                      </Button>
                      <Button
                        variant="outline"
                        onClick={() =>
                          act(`/api/admin/users/${user.id}/reset`, "POST")
                        }
                      >
                        Password reset
                      </Button>
                    </div>
                  </article>
                ))}
              </section>
            </>
          )}
          {tab === "Activity" && (
            <section className="admin-card">
              <h2>Recent account activity</h2>
              {audit.isPending && <p>Loading activity…</p>}
              {audit.error && (
                <p role="alert">
                  Could not load activity: {audit.error.message}
                </p>
              )}
              {audit.data?.map((row) => (
                <p key={row.id}>
                  {new Date(row.created * 1000).toLocaleString()} · {row.action}{" "}
                  {row.target}
                </p>
              ))}
            </section>
          )}
        </section>
      </div>
    </main>
  )
}

export function ProjectMembers({ projectId }: { projectId: string }) {
  const cache = useQueryClient()
  const [open, setOpen] = useState(false)
  const [error, setError] = useState("")
  const [role, setRole] = useState("viewer")
  const members = useQuery({
    queryKey: ["members", projectId],
    enabled: open,
    queryFn: () =>
      request<{ email: string; name: string; role: string }[]>(
        `/api/projects/${projectId}/members`
      ),
  })
  async function update(email: string, remove = false) {
    try {
      await request(`/api/projects/${projectId}/members`, {
        method: remove ? "DELETE" : "PUT",
        body: JSON.stringify(remove ? { email } : { email, role }),
      })
      await cache.invalidateQueries({ queryKey: ["members", projectId] })
      setError("")
    } catch (error) {
      setError(message(error))
    }
  }
  return (
    <>
      <Button variant="outline" onClick={() => setOpen(true)}>
        Project members
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Project members</DialogTitle>
          </DialogHeader>
          <form
            className="account-form"
            onSubmit={(event) => {
              event.preventDefault()
              void update(
                String(new FormData(event.currentTarget).get("email"))
              )
            }}
          >
            <label>
              Account email
              <Input name="email" type="email" required />
            </label>
            <ValueSelect
              label="Project role"
              value={role}
              onChange={setRole}
              items={[
                { value: "viewer", label: "Viewer" },
                { value: "editor", label: "Editor" },
                { value: "owner", label: "Owner" },
              ]}
            />
            <Button type="submit">Add or update member</Button>
          </form>
          {members.data?.map((member) => (
            <div className="admin-row" key={member.email}>
              <span>
                {member.email} · {member.role}
              </span>
              <Button
                variant="ghost"
                onClick={() => update(member.email, true)}
              >
                Remove
              </Button>
            </div>
          ))}
          {error && <p role="alert">{error}</p>}
        </DialogContent>
      </Dialog>
    </>
  )
}
