# Argon Recordings

- Argon owns this project. The project knowledge base belongs in YouTrack; its article is pending.
- Preserve the current `backend/`, `web/`, `docs/`, and `scripts/` layout.
- Use large-v3-turbo on CPU with INT8 and two threads. Preserve shadcn preset `b5xcvlbv6`.
- Validate backend tests, the OpenAPI contract, the frontend production build, and lint when changing the corresponding application code.
- Keep every supported interface language (currently English and Spanish) in sync. Add or update translations with each user-facing change, including accessibility labels, errors, administration, MCP consent, prompts, tool descriptions and hosted guides. Use the typed web catalog and verify both languages and automatic selection. Keep protocol identifiers, user content, spoken language and report language independent of the interface language.
- Use conventional commits. Keep recordings, model weights, mutable data, and secrets out of Git.
- Do not start dev servers or persistent services without an explicit request.
