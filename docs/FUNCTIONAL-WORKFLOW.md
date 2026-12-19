# Speakers → video → agent summary

This is the local functional workflow. Deployment and private client pairing remain separate. Model optimization is deferred; automatic speaker labels are experimental and can be corrected without rerunning transcription.

## In the recording

1. Open a processed recording and expand **Review speakers**. Add a name with **Add speaker**, select a time range and use **Assign range**. Rename, reset a range or undo an edit as needed. This works without a diarization model or automatic result. If an analysis worker is configured, **Analyze speakers** is optional. Speaker edits preserve transcript text.
2. Mark a useful point/range. Extract a readable still or a short motion clip under visual evidence; use source resolution for small text and higher source-supported frame rate for motion. Zoom a screenshot or play a clip against the recording audio. Automatic visual suggestions require explicit acceptance; manual marks win.
3. Open **MCP connections**. Choose your client and click **Copy setup prompt**.

## Connect the agent

Paste the prompt into the agent. [Sign in to Argon Recordings](AGENT-ACCESS.md) in your browser, select projects and approve access. Enable media requests only if needed. Confirm access with `get_connection`. The remote MCP server provides the current summary skill through `get_summary_guide`.

Suggested request (replace the project/recording and language):

> Use recording-summary to summarize this recording in Spanish. Read all transcript pages and the reviewed speaker labels/marks. Inspect useful screenshots; request missing evidence if permitted. Cite source times, distinguish explicit statements from inference, and leave unsupported owners or dates unknown. Return a readable summary and an importable report draft JSON. Refresh source/evidence revisions before finalizing.

The agent runs synthesis; the app does not need a hosted LLM account. A missing derive permission permits reading retained evidence but prevents requesting new images/clips. The MCP client must be able to reach the Recordings instance.

## Review and export

Import the generated JSON under **Reports**, save the draft, inspect its citations/images and mark it reviewed. **Export ZIP** includes the report, selected images, transcript/speaker snapshot, source provenance and checksums. A later edit makes the report stale rather than silently rewriting the reviewed snapshot; regenerate against current evidence when needed.

The skill's draft schema and revision checks are described in [SUMMARY-WORKFLOW.md](SUMMARY-WORKFLOW.md) and [REPORTS.md](REPORTS.md). A structurally valid draft still needs your review for factual accuracy. Automatic model quality, Spanish/private-recording acceptance, installed Philemon behavior and actual owner-client pairing remain separate from this local workflow.
