from contextlib import contextmanager
from pathlib import Path
import sqlite3
import time
import uuid

SCHEMA = '''
CREATE TABLE projects(id TEXT PRIMARY KEY,name TEXT NOT NULL,created REAL NOT NULL);
CREATE TABLE recordings(id TEXT PRIMARY KEY,project_id TEXT NOT NULL REFERENCES projects(id),title TEXT NOT NULL,
 filename TEXT NOT NULL,language TEXT NOT NULL,status TEXT NOT NULL,bytes INTEGER DEFAULT 0,sha256 TEXT,
 duration REAL,error TEXT,created REAL NOT NULL,transcription_provider TEXT NOT NULL DEFAULT 'local',
 diarize INTEGER NOT NULL DEFAULT 0,has_video INTEGER,has_audio INTEGER,transcription_requester TEXT);
CREATE TABLE jobs(id TEXT PRIMARY KEY,recording_id TEXT NOT NULL UNIQUE REFERENCES recordings(id),state TEXT NOT NULL,
 priority INTEGER NOT NULL,lease_id TEXT,lease_until REAL,worker TEXT,attempts INTEGER DEFAULT 0,
 progress REAL DEFAULT 0,stage TEXT DEFAULT 'Waiting for worker',result_sha TEXT,created REAL NOT NULL);
CREATE TABLE segments(id TEXT PRIMARY KEY,recording_id TEXT NOT NULL REFERENCES recordings(id),start REAL NOT NULL,
 end REAL NOT NULL,text TEXT NOT NULL,words TEXT NOT NULL);
CREATE VIRTUAL TABLE segment_search USING fts5(text,segment_id UNINDEXED,recording_id UNINDEXED);
CREATE TABLE artifacts(recording_id TEXT NOT NULL,name TEXT NOT NULL,time REAL,kind TEXT NOT NULL,path TEXT NOT NULL,
 PRIMARY KEY(recording_id,name));
PRAGMA user_version=1;
'''


def identity():
    return uuid.uuid4().hex


class Store:
    dedicated_preparation = False

    def __init__(self, root: Path, recover_uploads=True):
        self.on_commit = None
        self.worker_limit = 1
        self.root = root
        for folder in ['sources', 'staging', 'results']:
            (root / folder).mkdir(parents=True, exist_ok=True)
        self.path = root / 'recordings.sqlite'
        with self.db() as db:
            version = db.execute('PRAGMA user_version').fetchone()[0]
            if version == 0:
                db.executescript(SCHEMA)
            elif version != 1:
                raise RuntimeError('Unsupported database version; automatic migration is disabled')
            recording_columns = {row[1] for row in db.execute('PRAGMA table_info(recordings)')}
            if 'transcription_provider' not in recording_columns:
                db.execute("ALTER TABLE recordings ADD COLUMN transcription_provider TEXT NOT NULL DEFAULT 'local'")
            if 'diarize' not in recording_columns:
                db.execute('ALTER TABLE recordings ADD COLUMN diarize INTEGER NOT NULL DEFAULT 0')
            if 'has_video' not in recording_columns:
                db.execute('ALTER TABLE recordings ADD COLUMN has_video INTEGER')
            if 'has_audio' not in recording_columns:
                db.execute('ALTER TABLE recordings ADD COLUMN has_audio INTEGER')
            if 'transcription_requester' not in recording_columns:
                db.execute('ALTER TABLE recordings ADD COLUMN transcription_requester TEXT')
            db.executescript("""
CREATE TABLE IF NOT EXISTS archived_projects(project_id TEXT PRIMARY KEY REFERENCES projects(id), archived REAL NOT NULL, actor TEXT);
CREATE TABLE IF NOT EXISTS job_progress(job_id TEXT PRIMARY KEY REFERENCES jobs(id),payload TEXT NOT NULL,updated REAL NOT NULL);
CREATE TABLE IF NOT EXISTS embeddings(recording_id TEXT NOT NULL REFERENCES recordings(id),start REAL NOT NULL,
 end REAL NOT NULL,text TEXT NOT NULL,vector BLOB NOT NULL,model TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS embeddings_recording ON embeddings(recording_id);
CREATE TABLE IF NOT EXISTS embedding_versions(recording_id TEXT PRIMARY KEY REFERENCES recordings(id),model TEXT NOT NULL,sha TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS corrections(id TEXT PRIMARY KEY,recording_id TEXT NOT NULL REFERENCES recordings(id),
 segment_id TEXT NOT NULL REFERENCES segments(id),original TEXT NOT NULL,hint TEXT NOT NULL,state TEXT NOT NULL,
 lease_id TEXT,lease_until REAL,attempts INTEGER DEFAULT 0,proposal TEXT,error TEXT,created REAL NOT NULL);
""")
            correction_columns = {r[1] for r in db.execute('PRAGMA table_info(corrections)')}
            for column in ('worker', 'batch_id', 'requested_language'):
                if column not in correction_columns:
                    db.execute(f'ALTER TABLE corrections ADD COLUMN {column} TEXT')
            if 'provider' not in correction_columns:
                db.execute("ALTER TABLE corrections ADD COLUMN provider TEXT NOT NULL DEFAULT 'local'")
            db.execute('CREATE INDEX IF NOT EXISTS corrections_queue ON corrections(state,created)')
            db.executescript("""
CREATE TABLE IF NOT EXISTS preparations(job_id TEXT PRIMARY KEY REFERENCES jobs(id),lease_id TEXT NOT NULL,duration REAL NOT NULL,artifacts TEXT NOT NULL,result_sha TEXT NOT NULL,has_video INTEGER,has_audio INTEGER,openai_audio_mode TEXT);
CREATE TABLE IF NOT EXISTS chunks(id TEXT PRIMARY KEY,job_id TEXT NOT NULL REFERENCES jobs(id),ordinal INTEGER NOT NULL,boundary INTEGER NOT NULL DEFAULT 0,start REAL NOT NULL,end REAL NOT NULL,core_start REAL NOT NULL,core_end REAL NOT NULL,path TEXT NOT NULL,bytes INTEGER NOT NULL,sha256 TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'queued',lease_id TEXT,lease_until REAL,worker TEXT,attempts INTEGER NOT NULL DEFAULT 0,result TEXT,result_sha TEXT,error TEXT,UNIQUE(job_id,ordinal));
CREATE INDEX IF NOT EXISTS chunks_queue ON chunks(state,job_id);
CREATE TABLE IF NOT EXISTS pipeline_progress(job_id TEXT PRIMARY KEY REFERENCES jobs(id),started REAL NOT NULL);
CREATE TABLE IF NOT EXISTS api_transcription_runs(job_id TEXT PRIMARY KEY REFERENCES jobs(id),state TEXT NOT NULL,error TEXT,created REAL NOT NULL);
""")
            if 'has_video' not in {r[1] for r in db.execute('PRAGMA table_info(preparations)')}:
                db.execute('ALTER TABLE preparations ADD COLUMN has_video INTEGER')
            if 'has_audio' not in {r[1] for r in db.execute('PRAGMA table_info(preparations)')}:
                db.execute('ALTER TABLE preparations ADD COLUMN has_audio INTEGER')
            if 'openai_audio_mode' not in {r[1] for r in db.execute('PRAGMA table_info(preparations)')}:
                db.execute('ALTER TABLE preparations ADD COLUMN openai_audio_mode TEXT')
            # An interrupted upload can be retried. Completed source files are never pruned here.
            if recover_uploads:
                db.execute("UPDATE recordings SET status='awaiting_upload' WHERE status='uploading'")
            from .recording_deletion import SCHEMA as deletion_schema
            db.executescript(deletion_schema)
            from .evidence import SCHEMA as evidence_schema
            db.executescript(evidence_schema)
            from .diarization import SCHEMA as diarization_schema
            db.executescript(diarization_schema)
            if 'model' not in {r[1] for r in db.execute('PRAGMA table_info(diarization_jobs)')}:
                db.execute("ALTER TABLE diarization_jobs ADD COLUMN model TEXT NOT NULL DEFAULT ''")
            from .speaker_review import SCHEMA as speaker_review_schema
            db.executescript(speaker_review_schema)
            from .visual_jobs import SCHEMA as visual_schema
            db.executescript(visual_schema)
            from .analysis_jobs import SCHEMA as analysis_schema
            db.executescript(analysis_schema)
            from .reports import SCHEMA as reports_schema
            db.executescript(reports_schema)
            from .report_generation import SCHEMA as generation_schema
            db.executescript(generation_schema)
            from .ai_settings import SCHEMA as ai_schema
            db.executescript(ai_schema)
            from .admin_system import SCHEMA as management_schema
            db.executescript(management_schema)
            from .operational_logs import SCHEMA as logs_schema
            db.executescript(logs_schema)

    @contextmanager
    def db(self):
        db = sqlite3.connect(self.path, timeout=10)
        db.row_factory = sqlite3.Row
        db.execute('PRAGMA foreign_keys=ON')
        db.execute('PRAGMA journal_mode=WAL')
        try:
            yield db
            db.commit()
            if db.total_changes and self.on_commit is not None:
                self.on_commit()
        except BaseException:
            db.rollback()
            raise
        finally:
            db.close()

    def project(self, project_id):
        with self.db() as db:
            return db.execute('SELECT * FROM projects WHERE id=?', (project_id,)).fetchone()

    def recording(self, recording_id):
        with self.db() as db:
            return db.execute('SELECT * FROM recordings WHERE id=?', (recording_id,)).fetchone()

    def capacity_available(self, db, worker=None):
        if self.dedicated_preparation and worker == 'prepare':
            return not db.execute("SELECT 1 FROM jobs WHERE worker='prepare' AND state='running' AND lease_until>?", (time.time(),)).fetchone()
        active = []
        for table in ('jobs', 'corrections', 'chunks', 'diarization_jobs', 'visual_jobs', 'analysis_jobs'):
            active.extend(db.execute(f"SELECT worker FROM {table} WHERE state='running' AND lease_until>?", (time.time(),)).fetchall())
        if self.dedicated_preparation:
            active = [row for row in active if row['worker'] != 'prepare']
        return len(active) < self.worker_limit and (worker is None or not any(r['worker'] == worker for r in active))

    def claim(self, worker, *, legacy=False):
        if self.dedicated_preparation and worker != 'prepare':
            return None
        now = time.time()
        with self.db() as db:
            db.execute('BEGIN IMMEDIATE')
            if not self.capacity_available(db, worker):
                return None
            exhausted = db.execute("SELECT recording_id FROM jobs WHERE state='running' AND lease_until<=? AND attempts>=3", (now,)).fetchall()
            for row in exhausted:
                db.execute("UPDATE jobs SET state='failed',stage='Lease retries exhausted' WHERE recording_id=?", (row[0],))
                db.execute("UPDATE recordings SET status='failed',error='Worker lease expired repeatedly' WHERE id=?", (row[0],))
            legacy_filter = " AND r.transcription_provider='local' AND r.diarize=0" if legacy else ''
            job = db.execute("SELECT j.* FROM jobs j JOIN recordings r ON r.id=j.recording_id WHERE (j.state='queued' OR (j.state='running' AND j.lease_until<=? AND j.attempts<3))" + legacy_filter + " ORDER BY j.priority*300-j.created DESC LIMIT 1", (now,)).fetchone()
            if not job:
                return None
            db.execute('DELETE FROM job_progress WHERE job_id=?', (job['id'],))
            lease = identity()
            db.execute("UPDATE jobs SET state='running',lease_id=?,lease_until=?,worker=?,attempts=attempts+1,progress=0,stage='Starting' WHERE id=?", (lease, now + 120, worker, job['id']))
            db.execute("UPDATE recordings SET status='running',error=NULL WHERE id=?", (job['recording_id'],))
            recording = dict(db.execute('SELECT * FROM recordings WHERE id=?', (job['recording_id'],)).fetchone())
            recording.pop('transcription_requester', None)
            return {'job_id': job['id'], 'lease_id': lease, 'lease_seconds': 120, 'recording': recording}


def lease_row(db, job_id, lease):
    row = db.execute('SELECT * FROM jobs WHERE id=?', (job_id,)).fetchone()
    if not row or row['state'] != 'running' or row['lease_id'] != lease or row['lease_until'] <= time.time():
        return None
    return row
