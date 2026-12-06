"""Import audio from visible meeting participants into the regular processing queue."""
import asyncio
import os
import time
from contextlib import suppress
from datetime import UTC, datetime, timedelta
from typing import Literal

import httpx
from fastapi import HTTPException, Request
from pydantic import Field

from .contracts import Strict
from .meeting_bots import LIVE_ADAPTERS, CaptureError, MeetingBot
from .source_upload import write_source
from .store import identity


SCHEMA = """
CREATE TABLE IF NOT EXISTS meeting_captures(
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), request_key TEXT NOT NULL,
 requester TEXT, meeting_url TEXT NOT NULL, title TEXT NOT NULL, language TEXT NOT NULL, engine TEXT NOT NULL,
 diarize INTEGER NOT NULL, event_id TEXT, bot_id TEXT, phase TEXT NOT NULL DEFAULT 'queued', provider_state TEXT,
 stop_requested INTEGER NOT NULL DEFAULT 0, stop_sent INTEGER NOT NULL DEFAULT 0, revoked INTEGER NOT NULL DEFAULT 0,
 error TEXT, next_check REAL NOT NULL DEFAULT 0, created REAL NOT NULL,
 UNIQUE(project_id,request_key));
CREATE INDEX IF NOT EXISTS meeting_due ON meeting_captures(phase,next_check);
CREATE TABLE IF NOT EXISTS meeting_capture_keys(project_id TEXT NOT NULL, request_key TEXT NOT NULL,
 capture_id TEXT NOT NULL REFERENCES meeting_captures(id), PRIMARY KEY(project_id,request_key));
CREATE TABLE IF NOT EXISTS meeting_calendar_subscriptions(
 project_id TEXT PRIMARY KEY REFERENCES projects(id), requester TEXT, enabled INTEGER NOT NULL, error TEXT);
"""


class MeetingRequest(Strict):
    meeting_url: str = Field(max_length=2048)
    request_key: str = Field(pattern='^[a-f0-9]{32}$')
    title: str = Field(min_length=1, max_length=150, pattern=r'\S')
    language: Literal['auto', 'en', 'es'] = 'auto'
    transcription_provider: Literal['local', 'openai'] = 'local'
    diarize: bool = False


class CaptureView(Strict):
    id: str
    title: str
    phase: Literal['queued','dispatching','active','importing','import_failed','complete','failed','cancelled']
    provider_state: str | None
    error: str | None
    stop_requested: bool
    created: float
    recording_id: str | None


class CaptureList(Strict):
    enabled: bool
    invite_address: str | None
    calendar_enabled: bool
    calendar_error: str | None
    captures: list[CaptureView]


class CalendarSwitch(Strict):
    enabled: bool


ACTIVE = "('queued','dispatching','active','importing')"


def view(row):
    return CaptureView(**{k: row[k] for k in ('id','title','phase','provider_state','error','stop_requested','created')},
                       recording_id=row['id'] if row['phase'] == 'complete' else None)


class MeetingCaptures:
    def __init__(self, app, settings):
        self.app, self.settings = app, settings
        self.store, self.accounts = app.state.store, app.state.accounts
        with self.store.db() as db:
            db.executescript(SCHEMA)
        self.adapter: MeetingBot | None = getattr(settings, 'meeting_bot', None)
        if not self.adapter and os.getenv('RECORDINGS_MEETING_ORIGIN'):
            adapter = LIVE_ADAPTERS[os.environ.get('RECORDINGS_MEETING_PROVIDER','attendee-google-meet')]
            self.adapter = adapter(os.environ['RECORDINGS_MEETING_ORIGIN'], os.environ['RECORDINGS_MEETING_KEY_FILE'],
                                   os.environ['RECORDINGS_MEETING_MEDIA_ORIGIN'],
                                   use_login=os.getenv('RECORDINGS_MEETING_USE_LOGIN') == 'true')
        self.calendar = getattr(settings, 'meeting_calendar', None)
        if not self.calendar and os.getenv('RECORDINGS_MEETING_CALENDAR_ID'):
            self.calendar = {k: os.environ['RECORDINGS_MEETING_' + k.upper()] for k in
                             ('calendar_id', 'project_id', 'invite_address', 'organizer')}
        self.wake, self.task, self.calendar_due = asyncio.Event(), None, 0
        self.transfers = {}

    def start(self):
        if self.adapter:
            self.task = asyncio.create_task(self.run())

    async def close(self):
        if self.task:
            self.task.cancel()
            with suppress(asyncio.CancelledError):
                await self.task
        for transfer in self.transfers.values():
            transfer.cancel()
        await asyncio.gather(*self.transfers.values(),return_exceptions=True)

    def require_adapter(self):
        if not self.adapter:
            raise HTTPException(409, 'The meeting participant is not configured.')

    def row(self, pid, cid):
        with self.store.db() as db:
            row = db.execute('SELECT * FROM meeting_captures WHERE id=? AND project_id=?', (cid, pid)).fetchone()
        if not row:
            raise HTTPException(404, 'Meeting capture not found')
        return row

    def authorized(self, row):
        return not self.accounts.enabled or self.accounts.role(row['requester'], row['project_id']) in ('owner', 'editor')

    def calendar_for(self, pid):
        return self.calendar if self.adapter and self.calendar and self.calendar['project_id'] == pid else None

    def listing(self, pid):
        calendar = self.calendar_for(pid)
        with self.store.db() as db:
            rows = db.execute(f'SELECT * FROM meeting_captures WHERE project_id=? ORDER BY phase IN {ACTIVE} DESC,created DESC LIMIT 100', (pid,))
            sub = db.execute('SELECT * FROM meeting_calendar_subscriptions WHERE project_id=?', (pid,)).fetchone()
            return CaptureList(enabled=bool(self.adapter), invite_address=calendar['invite_address'] if calendar else None,
                               calendar_enabled=bool(calendar and sub and sub['enabled']), calendar_error=sub['error'] if calendar and sub else None,
                               captures=[view(row) for row in rows])

    def insert(self, pid, requester, key, url, title, language='auto', engine='local', diarize=False, event_id=None):
        with self.store.db() as db:
            db.execute('BEGIN IMMEDIATE')
            known = db.execute('SELECT * FROM meeting_captures WHERE project_id=? AND request_key=?', (pid,key)).fetchone()
            if not known:
                known = db.execute('''SELECT m.* FROM meeting_captures m JOIN meeting_capture_keys k ON k.capture_id=m.id
                                   WHERE k.project_id=? AND k.request_key=?''',(pid,key)).fetchone()
            if known:
                if not event_id and (url,title,language,engine,int(diarize)) != tuple(known[k] for k in ('meeting_url','title','language','engine','diarize')):
                    raise HTTPException(409, 'This invitation identifier has already been used with other settings.')
                return view(known)
            active = db.execute(f'SELECT * FROM meeting_captures WHERE project_id=? AND meeting_url=? AND phase IN {ACTIVE}', (pid,url)).fetchone()
            if active:
                if not event_id and (title,language,engine,int(diarize)) != tuple(active[k] for k in ('title','language','engine','diarize')):
                    raise HTTPException(409,'This meeting already has a participant with different recording settings.')
                db.execute('INSERT INTO meeting_capture_keys VALUES(?,?,?)',(pid,key,active['id']))
                return view(active)
            cid = identity()
            db.execute('''INSERT INTO meeting_captures(id,project_id,requester,request_key,meeting_url,title,language,engine,
                          diarize,event_id,created) VALUES(?,?,?,?,?,?,?,?,?,?,?)''',
                       (cid,pid,requester,key,url,title,language,engine,int(diarize),event_id,time.time()))
        self.wake.set()
        return view(self.row(pid,cid))

    def update(self, cid, **changes):
        with self.store.db() as db:
            db.execute('UPDATE meeting_captures SET ' + ','.join(k+'=?' for k in changes) + ' WHERE id=?', (*changes.values(),cid))

    def calendar_owner(self, sub):
        return not self.accounts.enabled or self.accounts.role(sub['requester'], sub['project_id']) == 'owner'

    async def invited(self):
        now = datetime.now(UTC)
        calendar = self.calendar
        async for event in self.adapter.invitations(calendar['calendar_id'], start=(now-timedelta(minutes=5)).isoformat(), end=now.isoformat()):
            accepted = self.adapter.accepted_invitation(event, calendar['invite_address'].casefold(), calendar['organizer'].casefold())
            if (accepted and now-timedelta(minutes=5) <= accepted[2] <= now
                    and datetime.fromisoformat(event['end_time'].replace('Z','+00:00')) > now):
                occurrence = accepted[0]+'@'+accepted[2].astimezone(UTC).isoformat()
                yield occurrence, accepted[1], str(event.get('name') or 'Meeting').strip()[:150] or 'Meeting'

    async def calendar_sync(self):
        pid = self.calendar['project_id']
        with self.store.db() as db:
            sub = db.execute('SELECT * FROM meeting_calendar_subscriptions WHERE project_id=? AND enabled=1', (pid,)).fetchone()
        if not sub:
            return
        if not self.calendar_owner(sub):
            with self.store.db() as db:
                db.execute("UPDATE meeting_calendar_subscriptions SET enabled=0,error='Project owner access ended.' WHERE project_id=?", (pid,))
            return
        try:
            async for event_id, url, title in self.invited():
                self.insert(pid, sub['requester'], 'calendar:'+event_id, url, title, event_id=event_id)
            error = None
        except (httpx.HTTPError, CaptureError, ValueError, KeyError, TypeError):
            error = 'Could not read accepted invitations. The calendar will be checked again.'
        with self.store.db() as db:
            db.execute('UPDATE meeting_calendar_subscriptions SET error=? WHERE project_id=? AND error IS NOT ?', (error,pid,error))

    async def invitation_current(self, row, *, joining=False):
        if not self.calendar_for(row['project_id']):
            return False
        with self.store.db() as db:
            sub = db.execute('SELECT * FROM meeting_calendar_subscriptions WHERE project_id=? AND enabled=1', (row['project_id'],)).fetchone()
        if not sub or not self.calendar_owner(sub):
            return False
        calendar = self.calendar
        event_id, _, start = row['event_id'].partition('@')
        async for event in self.adapter.invitations(calendar['calendar_id'],event_id=event_id):
            accepted = self.adapter.accepted_invitation(event,calendar['invite_address'].casefold(),calendar['organizer'].casefold())
            if (accepted and accepted[0] == event_id and accepted[1] == row['meeting_url']
                    and accepted[2].astimezone(UTC).isoformat() == start):
                if not joining:
                    return True
                now = datetime.now(UTC)
                return (now-timedelta(minutes=5) <= accepted[2] <= now
                        and datetime.fromisoformat(event['end_time'].replace('Z','+00:00')) > now)
        return False

    async def run(self):
        while True:
            self.wake.clear()
            if self.calendar and time.time() >= self.calendar_due:
                self.calendar_due = time.time()+30
                await self.calendar_sync()
            with self.store.db() as db:
                rows = list(db.execute(f'SELECT * FROM meeting_captures WHERE phase IN {ACTIVE} AND next_check<=? ORDER BY next_check,created LIMIT 25', (time.time(),)))
            for row in rows:
                if row['phase'] != 'importing':
                    await self.step(row)
                elif not self.transfers:
                    transfer = asyncio.create_task(self.step(row))
                    self.transfers[row['id']] = transfer
                    transfer.add_done_callback(lambda _, cid=row['id']: self.transfers.pop(cid,None))
            with suppress(asyncio.TimeoutError):
                await asyncio.wait_for(self.wake.wait(), timeout=5)

    async def step(self, row):
        cid = row['id']
        try:
            if row['phase'] == 'importing':
                if not self.authorized(row):
                    return self.update(cid, phase='cancelled', error='Project edit access ended.')
                return await self.import_audio(row)
            if row['phase'] == 'queued':
                if row['stop_requested'] or not self.authorized(row):
                    return self.update(cid, phase='cancelled')
                if row['event_id'] and not await self.invitation_current(row,joining=True):
                    return self.update(cid, phase='cancelled', error='The accepted invitation is no longer current.')
                with self.store.db() as db:
                    changed = db.execute("UPDATE meeting_captures SET phase='dispatching' WHERE id=? AND phase='queued' AND stop_requested=0", (cid,)).rowcount
                if not changed:
                    return
                participant = await self.adapter.join(row['meeting_url'],cid)
            elif row['phase'] == 'dispatching':
                # A lost POST response may hide a successful creation. Reconcile using its durable key.
                participant = await self.adapter.find(cid)
                if not participant:
                    if time.time()-row['created'] >= 600:
                        return self.update(cid,phase='cancelled' if row['stop_requested'] else 'failed',
                                           error='No participant was found. Check the meeting before sending another invitation.')
                    return self.update(cid, error='Checking whether the recorder received the invitation.', next_check=time.time()+30)
            else:
                participant = await self.adapter.status(row['bot_id'])
            self.update(cid, bot_id=participant.id, provider_state=participant.state, phase='active', error=None, next_check=time.time()+10)
            current = self.row(row['project_id'], cid)
            denied = participant.state == 'joined_recording_permission_denied'
            reason = 'Meeting invitation or project access ended.'
            if denied:
                reason = 'The host did not allow recording.'
            elif row['revoked'] and row['error']:
                reason = row['error']
            allowed = not denied and not current['revoked'] and self.authorized(current)
            if allowed and current['event_id']:
                try:
                    allowed = await self.invitation_current(current)
                except (httpx.HTTPError,CaptureError,ValueError,KeyError,TypeError):
                    allowed = False
            if not allowed:
                self.update(cid,revoked=1,stop_requested=1,error=reason)
            if participant.state in ('ended','fatal_error','data_deleted') or participant.recording == 'failed':
                if allowed and participant.recording == 'complete' and participant.state != 'data_deleted':
                    self.update(cid, phase='importing', next_check=0)
                    self.wake.set()
                else:
                    self.update(cid, phase='cancelled' if current['stop_requested'] or not allowed else 'failed',
                                error=reason if not allowed else 'The participant left without an available audio recording.')
            elif current['stop_requested'] or not allowed:
                if not current['stop_sent'] and participant.state not in ('leaving','post_processing'):
                    await self.adapter.stop(participant)
                    if participant.state == 'scheduled':
                        self.update(cid, phase='cancelled')
                    else:
                        self.update(cid, stop_requested=1,stop_sent=1)
        except (httpx.HTTPError, CaptureError, HTTPException, OSError, ValueError, KeyError, TypeError) as exc:
            phase = self.row(row['project_id'],cid)['phase']
            error = str(exc) if isinstance(exc, CaptureError) else 'Meeting recorder unavailable. Checking again.'
            if phase == 'importing':
                error = str(exc.detail) if isinstance(exc, HTTPException) else (str(exc) if isinstance(exc,CaptureError) else 'Could not download the meeting audio.')
                self.update(cid, phase='import_failed', error=error)
            elif isinstance(exc,httpx.HTTPStatusError) and exc.response.status_code in (400,401,403,404,422):
                status = exc.response.status_code
                if phase == 'active' and status != 404:
                    self.update(cid,error=f'The recorder returned HTTP {status}. Checking the participant again.',next_check=time.time()+30)
                else:
                    self.update(cid,phase='failed',error=f'The meeting recorder rejected the request (HTTP {status}).')
            else:
                self.update(cid, error=error, next_check=time.time()+30)

    async def import_audio(self, row):
        cid = row['id']
        staging = self.store.root/'staging'/('meeting-'+cid+'.part')
        target = self.store.root/'sources'/cid
        async with self.app.state.upload_lock:
            staging.unlink(missing_ok=True)
            try:
                if row['event_id'] and not await self.invitation_current(row):
                    return self.update(cid,phase='cancelled',revoked=1,error='The calendar invitation ended before import.')
                async with self.adapter.audio(row['bot_id']) as response:
                    nbytes, digest = await write_source(response.aiter_bytes(65536), staging, self.settings.max_upload,
                                                        self.settings.reserve, response.headers.get('content-length'))
                if row['event_id'] and not await self.invitation_current(row):
                    return self.update(cid,phase='cancelled',revoked=1,error='The calendar invitation ended before import.')
                with self.store.db() as db:
                    db.execute('BEGIN IMMEDIATE')
                    if db.execute('SELECT phase FROM meeting_captures WHERE id=?',(cid,)).fetchone()[0] != 'importing':
                        return
                    if self.accounts.enabled and not db.execute("""SELECT 1 FROM memberships m JOIN users u ON u.id=m.user_id
                         WHERE m.project_id=? AND m.user_id=? AND u.disabled=0 AND m.role IN ('editor','owner')""",
                         (row['project_id'],row['requester'])).fetchone():
                        db.execute("UPDATE meeting_captures SET phase='cancelled',error='Project edit access ended.' WHERE id=?", (cid,))
                        return
                    staging.replace(target)
                    db.execute("""INSERT INTO recordings(id,project_id,title,filename,language,status,bytes,sha256,created,
                                 transcription_provider,diarize,transcription_requester) VALUES(?,?,?,'meeting.mp3',?,'queued',?,?,?,?,?,?)""",
                               (cid,row['project_id'],row['title'],row['language'],nbytes,digest,time.time(),row['engine'],row['diarize'],row['requester']))
                    db.execute("INSERT INTO jobs(id,recording_id,state,priority,created) VALUES(?,?,'queued',0,?)",(identity(),cid,time.time()))
                    db.execute("UPDATE meeting_captures SET phase='complete',error=NULL WHERE id=?",(cid,))
            finally:
                staging.unlink(missing_ok=True)


def install(app, project_or_404):
    prefix = '/api/projects/{pid}/meeting-captures'

    def service(pid):
        project_or_404(pid)
        return app.state.meeting_captures

    @app.get(prefix, response_model=CaptureList)
    def list_captures(pid: str):
        return service(pid).listing(pid)

    @app.post(prefix, response_model=CaptureView, status_code=202)
    async def invite_participant(pid: str, body: MeetingRequest, request: Request):
        svc = service(pid)
        svc.require_adapter()
        try:
            url = svc.adapter.canonical_url(body.meeting_url.strip())
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from None
        if body.transcription_provider == 'openai':
            from .ai_settings import controls
            with svc.store.db() as db:
                if not controls(db, app.state.generation.budget).enabled or not app.state.generation.key:
                    raise HTTPException(409, 'OpenAI transcription is disabled or has no API key configured.')
        account = getattr(request.state,'account',None)
        return svc.insert(pid, account['id'] if account else None, body.request_key, url, body.title.strip(),
                          body.language, body.transcription_provider, body.diarize)

    @app.put(prefix+'/calendar', response_model=CaptureList)
    async def switch_calendar(pid: str, body: CalendarSwitch, request: Request):
        svc = service(pid)
        if not svc.calendar_for(pid):
            raise HTTPException(409, 'No invitation calendar is connected to this project.')
        account = getattr(request.state,'account',None)
        uid = account['id'] if account else None
        if svc.accounts.enabled and svc.accounts.role(uid,pid) != 'owner':
            raise HTTPException(403, 'Project ownership is required to manage invitations.')
        with svc.store.db() as db:
            db.execute('INSERT OR REPLACE INTO meeting_calendar_subscriptions VALUES(?,?,?,NULL)', (pid,uid,int(body.enabled)))
        svc.calendar_due = 0
        svc.wake.set()
        return svc.listing(pid)

    @app.post(prefix+'/{cid}/stop', response_model=CaptureView)
    async def stop_capture(pid: str, cid: str):
        svc = service(pid)
        svc.require_adapter()
        svc.row(pid,cid)
        with svc.store.db() as db:
            if not db.execute("""UPDATE meeting_captures SET stop_requested=1,next_check=0,
                              phase=CASE WHEN phase='queued' THEN 'cancelled' ELSE phase END
                              WHERE id=? AND phase IN ('queued','dispatching','active')""",(cid,)).rowcount:
                raise HTTPException(409, 'This participant has finished.')
        svc.wake.set()
        return view(svc.row(pid,cid))

    @app.post(prefix+'/{cid}/retry-import', response_model=CaptureView)
    async def retry_import(pid: str, cid: str):
        svc = service(pid)
        svc.require_adapter()
        svc.row(pid,cid)
        with svc.store.db() as db:
            if not db.execute("UPDATE meeting_captures SET phase='importing',error=NULL,next_check=0 WHERE id=? AND phase='import_failed'",(cid,)).rowcount:
                raise HTTPException(409, 'Only failed audio imports can be retried.')
        svc.wake.set()
        return view(svc.row(pid,cid))
