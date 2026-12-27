"""One paid request per original passage. Never replay an uncertain charge."""
import io
import json

from .chunk_tasks import OPENAI_FILE_LIMIT, post_transcription
from .contracts import Segment
from .transcription_costs import (
    AudioAdmissionError, FILE_MODEL, mark_audio_uncertain, release_audio_call,
    reserve_transcription, settle_audio_call,
)
from .worker import crop_audio


def recover_interrupted(store):
    with store.db() as db:
        db.execute('BEGIN IMMEDIATE')
        db.execute("""UPDATE audio_call_costs SET status='uncertain' WHERE status='pending'
                      AND chunk_id IN (SELECT id FROM corrections WHERE provider='openai')""")
        db.execute("""UPDATE corrections SET state='failed',error='OpenAI transcription interrupted'
                      WHERE provider='openai' AND state IN ('queued','running')""")


def run_batch(app, batch, requester):
    store = app.state.store
    generation = app.state.generation
    call_id = None
    try:
        with store.db() as db:
            passages = db.execute("""
                SELECT c.id,c.recording_id,c.requested_language,s.start,s.end,a.path,r.project_id
                FROM corrections c JOIN segments s ON s.id=c.segment_id
                JOIN recordings r ON r.id=c.recording_id
                JOIN artifacts a ON a.recording_id=r.id AND a.name='audio.wav'
                WHERE c.batch_id=? AND c.provider='openai' AND c.state='queued' ORDER BY s.start,c.id
            """, (batch,)).fetchall()
        if not passages:
            raise ValueError('No audio')
        for row in passages:
            seconds = row['end'] - row['start']
            if seconds * 32000 + 44 >= OPENAI_FILE_LIMIT:
                raise ValueError('Passage exceeds upload limit')
            audio = io.BytesIO()
            crop_audio(row['path'], audio, row['start'], row['end'])
            audio.seek(0)
            with generation._key_lock:
                key = generation.key
            with store.db() as db:
                db.execute('BEGIN IMMEDIATE')
                # Discarding a batch fences both the next call and late results.
                if not db.execute("UPDATE corrections SET state='running' WHERE id=? AND state='queued'",
                                  (row['id'],)).rowcount:
                    return
                if app.state.accounts.enabled and app.state.accounts.role(requester, row['project_id']) not in {'owner', 'editor'}:
                    raise AudioAdmissionError('Access to this recording was removed before transcription')
                if not key:
                    raise AudioAdmissionError('OpenAI transcription is disabled or has no API key configured.')
                call_id = reserve_transcription(db, generation, row['id'], row['recording_id'],
                                                requester, FILE_MODEL, seconds)
            response = post_transcription(key, audio, row['requested_language'])
            if not 200 <= response.status_code < 300:
                if 300 <= response.status_code < 500 and response.status_code != 408:
                    with store.db() as db:
                        release_audio_call(db, call_id)
                raise RuntimeError('Transcription failed')
            result = response.json()
            with store.db() as db:
                settle_audio_call(db, call_id, result.get('usage'))
            call_id = None
            text = result.get('text')
            with store.db() as db:
                if not isinstance(text, str) or not text.strip() or len(text.strip()) > 8192:
                    db.execute("""UPDATE corrections SET state='failed',error='OpenAI transcription failed'
                                  WHERE id=? AND state='running'""", (row['id'],))
                    continue
                proposal = Segment(start=row['start'], end=row['end'], text=text.strip())
                db.execute("""UPDATE corrections SET state='proposed',proposal=?
                              WHERE id=? AND state='running'""", (json.dumps([proposal.model_dump()]), row['id']))
    except Exception as exc:
        # Don't expose audio, provider responses or credentials in user-facing errors.
        message = str(exc) if isinstance(exc, AudioAdmissionError) else 'OpenAI transcription failed'
        with store.db() as db:
            if call_id:
                mark_audio_uncertain(db, call_id)
            db.execute("""UPDATE corrections SET state='failed',error=? WHERE batch_id=?
                          AND provider='openai' AND state IN ('queued','running')""", (message, batch))
