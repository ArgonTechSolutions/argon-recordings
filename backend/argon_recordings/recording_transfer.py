"""Move a recording and its attached evidence between projects."""
from fastapi import HTTPException, Request

from .contracts import Recording, RecordingMove


ACTIVE_WORK = (
    "SELECT 1 FROM jobs WHERE recording_id=? AND state IN ('queued','running','prepared')",
    "SELECT 1 FROM report_generation WHERE recording_id=? AND state IN ('queued','running')",
    "SELECT 1 FROM diarization_jobs WHERE recording_id=? AND state IN ('queued','running')",
    "SELECT 1 FROM visual_jobs WHERE recording_id=? AND state IN ('queued','running')",
    "SELECT 1 FROM analysis_jobs WHERE recording_id=? AND state IN ('queued','running')",
    "SELECT 1 FROM corrections WHERE recording_id=? AND state IN ('queued','running')",
    "SELECT 1 FROM chunks c JOIN jobs j ON j.id=c.job_id WHERE j.recording_id=? AND c.state IN ('queued','running')",
    "SELECT 1 FROM api_transcription_runs a JOIN jobs j ON j.id=a.job_id WHERE j.recording_id=? AND a.state IN ('queued','running')",
)


def has_active_work(db, rid, *, allow_draft=False):
    if not allow_draft and db.execute(
        "SELECT 1 FROM jobs WHERE recording_id=? AND state='awaiting_upload'", (rid,)
    ).fetchone():
        return True
    return any(
        db.execute(query, (rid,)).fetchone() for query in ACTIVE_WORK
    )


def install(app, get_store, view):
    @app.post("/api/recordings/{rid}/move", response_model=Recording)
    def move_recording(rid: str, body: RecordingMove, request: Request):
        store = get_store()
        user = getattr(request.state, "account", None)
        manager = app.state.accounts

        with store.db() as db:
            db.execute("BEGIN IMMEDIATE")
            recording = db.execute(
                "SELECT project_id FROM recordings WHERE id=?", (rid,)
            ).fetchone()
            if not recording:
                raise HTTPException(404, "Recording not found")
            source_id = recording["project_id"]
            if manager.enabled:
                source_role = db.execute(
                    "SELECT m.role FROM memberships m JOIN users u ON u.id=m.user_id "
                    "WHERE m.user_id=? AND m.project_id=? AND u.disabled=0",
                    (user["id"], source_id),
                ).fetchone()
                if not source_role:
                    raise HTTPException(404, "Project not found")
                if source_role["role"] != "owner":
                    raise HTTPException(403, "Only the source project owner can move a recording")

            if source_id != body.project_id:
                destination = db.execute(
                    "SELECT id FROM projects WHERE id=?", (body.project_id,)
                ).fetchone()
                if not destination:
                    raise HTTPException(404, "Project not found")

                if manager.enabled:
                    destination_role = db.execute(
                        "SELECT m.role FROM memberships m JOIN users u ON u.id=m.user_id "
                        "WHERE m.user_id=? AND m.project_id=? AND u.disabled=0",
                        (user["id"], body.project_id),
                    ).fetchone()
                    if not destination_role:
                        raise HTTPException(404, "Project not found")
                    if destination_role["role"] not in {"owner", "editor"}:
                        raise HTTPException(403, "An editor or owner role is required in the destination project")

                if has_active_work(db, rid):
                    raise HTTPException(409, "Wait for active recording work to finish before moving it")

                db.execute(
                    "UPDATE recordings SET project_id=? WHERE id=?",
                    (body.project_id, rid),
                )
                if manager.enabled:
                    manager.audit(
                        db,
                        user["id"],
                        "recording-moved",
                        f"{rid}:{source_id}:{body.project_id}",
                    )

        row = store.recording(rid)
        if row is None:
            raise HTTPException(404, "Recording not found")
        return Recording.model_validate(view(row))
