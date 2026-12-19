"""Remove project content, retaining charge attribution and durable cleanup work."""
import logging
import re
import shutil

from fastapi import HTTPException

from .recording_transfer import has_active_work

SCHEMA = """
CREATE TABLE IF NOT EXISTS pending_media_cleanup(
    recording_id TEXT NOT NULL, kind TEXT NOT NULL, object_id TEXT NOT NULL,
    PRIMARY KEY(recording_id,kind,object_id));
"""


def archive_costs(db, rid):
    # A pending reservation can still be settled by a provider response.
    if db.execute("""SELECT 1 FROM ai_call_costs a JOIN report_generation g ON g.id=a.job_id
                     WHERE g.recording_id=? AND a.status='pending'""", (rid,)).fetchone():
        raise HTTPException(409, "Wait for report billing to finish before deleting this recording")
    db.execute("""INSERT INTO archived_report_costs
        SELECT 'call',a.id,a.job_id,g.requester,a.period,a.model,a.cost,a.status,a.reason,a.created
        FROM ai_call_costs a JOIN report_generation g ON g.id=a.job_id WHERE g.recording_id=?""", (rid,))
    # Mirror Generation.month_cost: older jobs can have costs without individual calls.
    db.execute("""INSERT INTO archived_report_costs
        SELECT 'legacy',g.id,g.id,g.requester,g.period,NULL,g.cost-coalesce(sum(a.cost),0),
               'completed',NULL,g.created
        FROM report_generation g LEFT JOIN ai_call_costs a ON g.id=a.job_id
        WHERE g.recording_id=? GROUP BY g.id HAVING g.cost>coalesce(sum(a.cost),0)""", (rid,))
    db.execute("""DELETE FROM ai_call_costs WHERE job_id IN
        (SELECT id FROM report_generation WHERE recording_id=?) AND id IN
        (SELECT id FROM archived_report_costs WHERE kind='call')""", (rid,))


def cleanup_media(store, recording_id=None):
    # Use server-created IDs only. Never follow paths recorded in artifact metadata.
    with store.db() as db:
        pending = db.execute("""SELECT recording_id,kind,object_id FROM pending_media_cleanup
                                WHERE ? IS NULL OR recording_id=?""", (recording_id, recording_id)).fetchall()
    for rid, kind, key in pending:
        folder = {'source': 'sources', 'job': 'results', 'visual': 'results/visual'}[kind]
        directory = store.root / folder
        target = directory / key
        try:
            if not re.fullmatch('[0-9a-f]{32}', key) or directory.resolve() != store.root.resolve() / folder:
                raise OSError("Invalid media location")
            if kind == 'source' or target.is_symlink():
                target.unlink(missing_ok=True)
            elif target.exists():
                shutil.rmtree(target)
        except OSError:
            logging.exception("Deleted recording media cleanup pending for %s", rid)
            continue
        with store.db() as db:
            db.execute("""DELETE FROM pending_media_cleanup
                          WHERE recording_id=? AND kind=? AND object_id=?""", (rid, kind, key))


def remove_recording(store, manager, user, rid):
    with store.db() as db:
        db.execute("BEGIN IMMEDIATE")
        row = db.execute("SELECT project_id,status FROM recordings WHERE id=?", (rid,)).fetchone()
        if not row:
            raise HTTPException(404, "Recording not found")
        if manager.enabled:
            owner = user and db.execute("""SELECT 1 FROM memberships m JOIN users u ON m.user_id=u.id
                WHERE m.project_id=? AND m.user_id=? AND m.role='owner' AND u.disabled=0""",
                (row['project_id'], user['id'])).fetchone()
            if not owner:
                raise HTTPException(403, "Only project owners can delete recordings")
        if row['status'] == 'uploading' or has_active_work(db, rid, allow_draft=True):
            raise HTTPException(409, "Wait for processing to finish before deleting this recording")

        archive_costs(db, rid)
        db.execute("INSERT INTO pending_media_cleanup VALUES(?,'source',?)", (rid, rid))
        for table, kind in [('jobs', 'job'), ('visual_jobs', 'visual')]:
            db.execute(f"""INSERT INTO pending_media_cleanup SELECT recording_id,?,id
                           FROM {table} WHERE recording_id=?""", (kind, rid))

        for table in ('job_progress', 'chunks', 'preparations', 'pipeline_progress', 'api_transcription_runs'):
            db.execute(f"DELETE FROM {table} WHERE job_id IN (SELECT id FROM jobs WHERE recording_id=?)", (rid,))
        db.execute("DELETE FROM analysis_decisions WHERE job_id IN (SELECT id FROM analysis_jobs WHERE recording_id=?)", (rid,))
        for table in (
            'reports', 'report_versions', 'report_readings', 'report_generation',
            'analysis_jobs', 'visual_assets', 'visual_jobs', 'visual_mark_history', 'visual_marks',
            'speaker_edit_history', 'speaker_overrides', 'speaker_identities',
            'diarization_results', 'diarization_jobs', 'corrections', 'evidence_versions',
            'embedding_versions', 'embeddings', 'segment_search', 'segments', 'artifacts', 'jobs',
        ):
            db.execute(f"DELETE FROM {table} WHERE recording_id=?", (rid,))
        # Keep the meeting request key so an old invitation cannot trigger a new import.
        db.execute("""UPDATE meeting_captures SET phase='cancelled',error='Recording deleted'
                      WHERE id=? AND phase='complete'""", (rid,))
        db.execute("DELETE FROM recordings WHERE id=?", (rid,))
        if manager.enabled:
            manager.audit(db, user["id"], "recording-deleted", rid)
    cleanup_media(store, rid)
