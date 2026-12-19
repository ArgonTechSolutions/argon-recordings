import { AuthGate } from "@/components/accounts"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { StrictMode } from "react"
import { createRoot } from "react-dom/client"

import "./index.css"
import App from "./App.tsx"
import { ThemeProvider } from "@/components/theme-provider.tsx"

// An OIDC sign-in returns to the fixed app root. Resume only the local
// consent screen, whose request is also bound to an HttpOnly browser cookie.
try {
  const flow = sessionStorage.getItem("recordings-mcp-return")
  if (flow) {
    sessionStorage.removeItem("recordings-mcp-return")
    if (location.pathname === "/" && !location.search && !location.hash && /^[a-f0-9]{32}$/.test(flow)) {
      history.replaceState(null, "", "/?mcp=" + flow)
    }
  }
} catch {
  // Storage may be disabled. Ordinary account sign-in must still work.
}

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: 1 } },
})

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ThemeProvider>
      <QueryClientProvider client={queryClient}>
        <AuthGate>
          <App />
        </AuthGate>
      </QueryClientProvider>
    </ThemeProvider>
  </StrictMode>
)
