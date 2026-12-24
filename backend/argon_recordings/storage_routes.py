"""Media usage for accessible projects and owner-only retention controls."""
from pathlib import Path
import time

from fastapi import HTTPException, Request
from pydantic import BaseModel, ConfigDict

from .recording_deletion import cleanup_media
from .recording_transfer import has_active_work


class ArchiveBody(BaseModel):
    model_config = ConfigDict(extra='forbid')
    archived: bool


class ProjectStorage(BaseModel):
    project_id: str
    name: str
    role: str
    archived: bool
    recording_count: int
    bytes_used: int
    source_bytes: int
    artifact_bytes: int
    audio_bytes: int
    frame_bytes: int


class AccountStorage(BaseModel):
    bytes_used: int
    project_count: int
    projects: list[ProjectStorage]


class ArchiveResult(BaseModel):
    id: str
    archived: bool


class SourceRemoval(BaseModel):
    id: str
    source_removed: bool
    bytes_freed: int


def file_size(path):
    try:
        return path.stat().st_size if not path.is_symlink() and path.is_file() else 0
    except FileNotFoundError:
        return 0


def project_storage(db, root, project):
    pid = project['id']
    rows = db.execute('SELECT id FROM recordings WHERE project_id=?', (pid,)).fetchall()
    source = sum(file_size(root/'sources'/row['id']) for row in rows)
    # Files in the result trees can also be registered artifacts. Count once.
    files = {}
    audio = frames = 0
    for item in db.execute("""SELECT a.kind,a.path FROM artifacts a JOIN recordings r
                              ON r.id=a.recording_id WHERE r.project_id=?""", (pid,)):
        path = Path(item['path'])
        if path not in files:
            files[path] = file_size(path)
            if item['kind'] == 'audio':
                audio += files[path]
            elif item['kind'] == 'frame':
                frames += files[path]
    for table, folder in [('jobs', root/'results'), ('visual_jobs', root/'results'/'visual')]:
        for job in db.execute(f"""SELECT j.id FROM {table} j JOIN recordings r
                                  ON r.id=j.recording_id WHERE r.project_id=?""", (pid,)):
            directory = folder/job['id']
            if not directory.is_symlink():
                for path in directory.rglob('*'):
                    if path not in files:
                        files[path] = file_size(path)
    retained = sum(files.values())
    return ProjectStorage(project_id=pid, name=project['name'], role=project['role'],
                          archived=bool(project['archived']), recording_count=len(rows),
                          bytes_used=source+retained, source_bytes=source, artifact_bytes=retained,
                          audio_bytes=audio, frame_bytes=frames)


def install(app, store):
    def accessible(db, request, pid=None):
        sql = """SELECT p.id,p.name,a.project_id IS NOT NULL AS archived,{}
                 FROM projects p LEFT JOIN archived_projects a ON a.project_id=p.id """
        params = []
        if app.state.accounts.enabled:
            sql = sql.format('m.role') + """JOIN memberships m ON m.project_id=p.id
                    JOIN users u ON u.id=m.user_id WHERE u.disabled=0 AND m.user_id=?"""
            params.append(request.state.account['id'])
        else:
            sql = sql.format("'owner' AS role") + ' WHERE 1'
        if pid is not None:
            sql += ' AND p.id=?'
            params.append(pid)
        return db.execute(sql + ' ORDER BY p.created DESC', params).fetchall()

    def require_owner(db, request, pid, message):
        rows = accessible(db, request, pid)
        if not rows:
            raise HTTPException(404, 'Project not found')
        if rows[0]['role'] != 'owner':
            raise HTTPException(403, message)

    @app.get('/api/projects/{pid}/storage', response_model=ProjectStorage)
    def project_storage_endpoint(pid: str, request: Request):
        with store().db() as db:
            db.execute('BEGIN')
            rows = accessible(db, request, pid)
            if not rows:
                raise HTTPException(404, 'Project not found')
            return project_storage(db, store().root, rows[0])

    @app.get('/api/account/storage', response_model=AccountStorage)
    def account_storage(request: Request):
        with store().db() as db:
            db.execute('BEGIN')
            projects = [project_storage(db, store().root, row) for row in accessible(db, request)]
        return AccountStorage(bytes_used=sum(p.bytes_used for p in projects),
                              project_count=len(projects), projects=projects)

    @app.patch('/api/projects/{pid}', response_model=ArchiveResult)
    def archive_project(pid: str, body: ArchiveBody, request: Request):
        with store().db() as db:
            db.execute('BEGIN IMMEDIATE')
            require_owner(db, request, pid, 'Only project owners can archive projects')
            account = getattr(request.state, 'account', None)
            if body.archived:
                db.execute('INSERT OR IGNORE INTO archived_projects VALUES(?,?,?)',
                           (pid, time.time(), account['id'] if account else None))
            else:
                db.execute('DELETE FROM archived_projects WHERE project_id=?', (pid,))
            if account:
                app.state.accounts.audit(db, account['id'], 'project-archived' if body.archived else 'project-restored', pid)
        return dict(id=pid, archived=body.archived)

    @app.delete('/api/recordings/{rid}/source', response_model=SourceRemoval)
    def remove_source(rid: str, request: Request):
        path = store().root / 'sources' / rid
        with store().db() as db:
            db.execute('BEGIN IMMEDIATE')
            row = db.execute('SELECT project_id,status,has_audio,has_video,bytes FROM recordings WHERE id=?', (rid,)).fetchone()
            if not row:
                raise HTTPException(404, 'Recording not found')
            require_owner(db, request, row['project_id'], 'Only project owners can remove original sources')
            if row['status'] != 'ready' or has_active_work(db, rid):
                raise HTTPException(409, 'Only completed recordings without active work can remove the original source')
            retained = {item['kind'] for item in db.execute(
                'SELECT kind,path FROM artifacts WHERE recording_id=?', (rid,)) if file_size(Path(item['path']))}
            if row['has_audio'] and 'audio' not in retained:
                raise HTTPException(409, 'Keep the source because no processed audio is available')
            if row['has_video'] and 'frame' not in retained:
                raise HTTPException(409, 'Keep the source because no visual captures are available')
            if not retained:
                raise HTTPException(409, 'Keep the source because no retained media is available')
            size = file_size(path) if row['bytes'] else 0
            db.execute("INSERT OR IGNORE INTO pending_media_cleanup VALUES(?,'source',?)", (rid, rid))
            db.execute('UPDATE recordings SET bytes=0 WHERE id=?', (rid,))
            if app.state.accounts.enabled:
                app.state.accounts.audit(db, request.state.account['id'], 'recording-source-removed', rid)
        cleanup_media(store(), rid)
        if path.exists():
            raise HTTPException(503, 'Original file cleanup is pending')
        return dict(id=rid, source_removed=True, bytes_freed=size)
