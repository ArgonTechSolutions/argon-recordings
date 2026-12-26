"""Explicit editor-owned report snapshots and private, bounded evidence exports."""
import asyncio
import hashlib
import json
from pathlib import Path
import shutil
import tempfile
import threading
import time
from typing import Literal

from fastapi import HTTPException, Request
from fastapi.responses import StreamingResponse, FileResponse
from pydantic import Field

from .contracts import Strict
from .report_names import ReportNameBatch, ReportNameUpdate, apply_names, name_update
from .report_changes import ApplyChanges, ProposalChange, apply_selection, changes, harmonize
from .evidence import snapshot
from .report_contract import (Report, Reference, Segment, InspectedImage, ImageAcknowledgement, Generator, ReportDraft,
                              ContractError, validate_citations, MAX_DRAFT_BYTES)
from .store import identity

MAX_IMAGE_BYTES = 4*1024**2
MAX_SNAPSHOT_BYTES = 4*1024**2
MAX_BUNDLE_BYTES = 64*1024**2
IMAGE_ID = r'^(?:asset:[a-f0-9]{32}|frame:frame-[0-9]{4}\.jpg)$'
SCHEMA = '''
CREATE TABLE IF NOT EXISTS report_versions(
 recording_id TEXT PRIMARY KEY REFERENCES recordings(id),revision INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS reports(
 id TEXT PRIMARY KEY,recording_id TEXT NOT NULL REFERENCES recordings(id),
 title TEXT NOT NULL,generator TEXT NOT NULL,payload TEXT NOT NULL,snapshot TEXT NOT NULL,
 status TEXT NOT NULL,revision INTEGER NOT NULL,created REAL NOT NULL,reviewed REAL);
CREATE INDEX IF NOT EXISTS reports_recording ON reports(recording_id);
CREATE TABLE IF NOT EXISTS report_archive(report_id TEXT PRIMARY KEY REFERENCES reports(id) ON DELETE CASCADE,archived REAL NOT NULL);
CREATE TABLE IF NOT EXISTS report_content_versions(
 report_id TEXT NOT NULL REFERENCES reports(id) ON DELETE CASCADE,version INTEGER NOT NULL,
 title TEXT NOT NULL,generator TEXT NOT NULL,payload TEXT NOT NULL,snapshot TEXT NOT NULL,
 origin TEXT NOT NULL,instruction TEXT NOT NULL,created REAL NOT NULL,
 PRIMARY KEY(report_id,version));
CREATE TABLE IF NOT EXISTS report_comments(
 id TEXT PRIMARY KEY,report_id TEXT NOT NULL REFERENCES reports(id) ON DELETE CASCADE,
 anchor_id TEXT,text TEXT NOT NULL,resolved INTEGER NOT NULL DEFAULT 0,created REAL NOT NULL,created_by TEXT);
CREATE INDEX IF NOT EXISTS report_comments_open ON report_comments(report_id,resolved,created);
CREATE TABLE IF NOT EXISTS report_proposals(
 job_id TEXT PRIMARY KEY REFERENCES report_generation(id) ON DELETE CASCADE,
 report_id TEXT NOT NULL REFERENCES reports(id) ON DELETE CASCADE,base_revision INTEGER NOT NULL,
 payload TEXT NOT NULL,generator TEXT NOT NULL,snapshot TEXT NOT NULL,inspected_images TEXT NOT NULL,
 instruction TEXT NOT NULL,state TEXT NOT NULL,created REAL NOT NULL,applied_version INTEGER);
'''


class ExportResponse(StreamingResponse):
    """Release export slots/files even when ASGI send fails before background tasks."""
    def __init__(self,*args,cleanup,**kwargs):
        self.cleanup=cleanup
        super().__init__(*args,**kwargs)

    async def __call__(self,scope,receive,send):
        try: await super().__call__(scope,receive,send)
        finally: self.cleanup()


class SaveReport(ReportDraft):
    expected_revision: int = Field(ge=0)


class RenameReport(Strict):
    title: str = Field(min_length=1, max_length=150, pattern=r'\S')
    expected_revision: int = Field(ge=0)


class ArchiveReport(Strict):
    archived: bool
    expected_revision: int = Field(ge=0)


class DeleteReport(Strict):
    confirm: Literal['delete-permanently']
    expected_revision: int = Field(ge=0)


class ReportView(Strict):
    id: str
    title: str
    status: Literal['draft','reviewed']
    revision: int
    stale: bool
    created: float
    reviewed: float | None
    archived: bool = False
    generator: Generator


class ReportsList(Strict):
    archived_count: int = 0
    revision: int
    reports: list[ReportView]


class ReportDetail(ReportView):
    name_update: ReportNameUpdate | None = None
    report: Report
    selected_image_count: int
    content_version: int


class EditReport(Strict):
    expected_revision: int = Field(ge=0)
    report: Report


class ContentVersion(Strict):
    version: int
    created: float
    origin: Literal['initial','manual','agent']
    instruction: str


class ContentVersions(Strict):
    versions: list[ContentVersion]


class ReportComment(Strict):
    id: str
    anchor_id: str | None
    text: str
    resolved: bool
    created: float


class CreateReportComment(Strict):
    anchor_id: str | None = None
    text: str = Field(min_length=1,max_length=4000)
    expected_revision: int = Field(ge=0)


class ResolveReportComment(Strict):
    resolved: bool


class ReportComments(Strict):
    comments: list[ReportComment]


class ReportProposal(Strict):
    changes: list[ProposalChange] = Field(default_factory=list)
    base_revision: int
    report: Report
    state: Literal['pending','applied','discarded']


class ReportProposalRow(Strict):
    job_id: str
    base_revision: int
    state: Literal['pending','applied','discarded']
    created: float


class ReportProposals(Strict):
    proposals: list[ReportProposalRow]


def reference_matches(left,right):
    """Appending derived media does not change existing transcript/image evidence."""
    def stable(ref):
        value=ref.model_dump() if hasattr(ref,'model_dump') else json.loads(json.dumps(ref))
        value['versions'].pop('extraction',None)
        return value
    return stable(left)==stable(right)


def current_reference(db, store, rid):
    state = snapshot(db,store,rid)
    if state.source_sha256 is None or state.duration is None:
        raise HTTPException(409,'Recording evidence is not ready')
    return Reference(recording_id=rid,source_sha256=state.source_sha256,
                     interval={'start':0,'end':state.duration},versions=state.versions.model_dump())


def image_record(db, rid, image_id):
    """Resolve registered evidence only. Paths stay inside this server boundary."""
    if image_id.startswith('asset:'):
        row = db.execute('SELECT * FROM visual_assets WHERE recording_id=? AND id=?',(rid,image_id[6:])).fetchone()
        if not row: raise HTTPException(422,'Selected image is not registered for this recording')
        manifest=json.loads(row['manifest'])
        if manifest['kind']!='image': raise HTTPException(422,'Select a screenshot rather than a clip')
        return Path(row['path']),{'id':image_id,'source_sha256':row['source_sha256'],
            'timestamp':manifest['actual_start'],'recipe_version':manifest['recipe_version'],
            'recipe':json.loads(row['recipe']),'manifest':manifest}
    name=image_id[6:]
    row=db.execute("SELECT path,time FROM artifacts WHERE recording_id=? AND name=? AND kind='frame'",(rid,name)).fetchone()
    if not row: raise HTTPException(422,'Selected image is not registered for this recording')
    source=db.execute('SELECT sha256 FROM recordings WHERE id=?',(rid,)).fetchone()
    return Path(row['path']),{'id':image_id,'source_sha256':source['sha256'],'timestamp':row['time'],
        'recipe_version':'legacy-sparse-v1','recipe':{'kind':'image','time':row['time']},'manifest':None}


def checked_image(path):
    try:
        with path.open('rb') as stream:
            data=stream.read(MAX_IMAGE_BYTES+1)
    except OSError: raise HTTPException(410,'Selected image is unavailable; regenerate it before importing a new draft') from None
    if len(data)>MAX_IMAGE_BYTES: raise HTTPException(422,'Selected image exceeds four MiB; choose a smaller screenshot')
    if not data.startswith(b'\xff\xd8\xff'): raise HTTPException(422,'Selected image is not a JPEG')
    return data,hashlib.sha256(data).hexdigest()


def speaker_snapshot(db,rid,reference,scope):
    from .speaker_review import apply_aliases, speaker_aliases
    raw=db.execute('SELECT * FROM diarization_results WHERE recording_id=?',(rid,)).fetchone()
    stale=bool(raw and (raw['source_sha256']!=reference.source_sha256 or raw['transcript_version']!=reference.versions.transcript))
    turns=[t for t in json.loads(raw['turns']) if t['start']<scope.end and t['end']>scope.start] if raw and not stale else []
    overrides=[]
    for row in db.execute('SELECT id,payload FROM speaker_overrides WHERE recording_id=? AND deleted=0 ORDER BY revision,id',(rid,)):
        item=json.loads(row['payload']);interval=item['interval']
        if interval['start']<scope.end and interval['end']>scope.start:
            overrides.append({'id':row['id'],**item})
    aliases = speaker_aliases(db, rid)
    apply_aliases(aliases, turns)
    apply_aliases(aliases, overrides)
    ids={t['speaker'] for t in turns}|{o['speaker'] for o in overrides if o['speaker']}
    names=[dict(row) for row in db.execute('SELECT id,label FROM speaker_identities WHERE recording_id=? ORDER BY id',(rid,)) if row['id'] in ids]
    return {'model':raw['model'] if raw else None,'automatic_stale':stale,'labels_are_user_assertions':True,
            'speakers':names,'turns':turns,'overrides':overrides,'scope':scope.model_dump()}


def install(app,get_store,reserve):
    exports=threading.BoundedSemaphore(2)

    def version(db,rid):
        row=db.execute('SELECT revision FROM report_versions WHERE recording_id=?',(rid,)).fetchone()
        return row['revision'] if row else 0

    def advance(db,rid,expected):
        if version(db,rid)!=expected: raise HTTPException(409,'Reports changed; refresh before saving')
        db.execute('INSERT INTO report_versions VALUES(?,?) ON CONFLICT(recording_id) DO UPDATE SET revision=excluded.revision',(rid,expected+1))
        return expected+1

    def report_row(db,rid,report_id):
        row=db.execute('SELECT r.*,EXISTS(SELECT 1 FROM report_archive a WHERE a.report_id=r.id) AS archived FROM reports r WHERE recording_id=? AND id=?',(rid,report_id)).fetchone()
        if not row: raise HTTPException(404,'Report not found')
        return row

    def view(row,current):
        report=Report.model_validate_json(row['payload'])
        return ReportView(**{k:row[k] for k in ('id','title','status','revision','created','reviewed')},
                          generator=json.loads(row['generator']),stale=not reference_matches(report.reference,current),archived=bool(row['archived']) if 'archived' in row.keys() else False)

    def ensure_content_version(db,row):
        latest=db.execute('SELECT max(version) FROM report_content_versions WHERE report_id=?',(row['id'],)).fetchone()[0]
        if latest is None:
            minimal_snapshot={'images':json.loads(row['snapshot']).get('images',[])}
            db.execute('INSERT INTO report_content_versions VALUES(?,?,?,?,?,?,?,?,?)',
                (row['id'],1,row['title'],row['generator'],row['payload'],json.dumps(minimal_snapshot),'initial','',row['created']))
            return 1
        return latest

    def detail_value(row,current,content_version=None):
        return ReportDetail(**view(row,current).model_dump(),report=json.loads(row['payload']),
            selected_image_count=len(json.loads(row['snapshot'])['images']),content_version=content_version or 1)

    def historical_value(row,current,version_row,revision=None):
        report=json.loads(version_row['payload'])
        stale=not reference_matches(Report.model_validate(report).reference,current)
        return ReportDetail(id=row['id'],title=version_row['title'],status=row['status'],
            revision=row['revision'] if revision is None else revision,stale=stale,created=version_row['created'],
            reviewed=row['reviewed'],archived=bool(row['archived']),generator=json.loads(version_row['generator']),
            report=report,selected_image_count=len(json.loads(version_row['snapshot'])['images']),content_version=version_row['version'])

    def validate_content(db,rid,report,acknowledgements,prior_snapshot=None,allow_new_images=False):
        acknowledgements=[a if isinstance(a,ImageAcknowledgement) else ImageAcknowledgement.model_validate(a) for a in acknowledgements]
        if len(report.model_dump_json().encode())>MAX_DRAFT_BYTES:
            raise HTTPException(413,'Report content exceeds the one MiB limit')
        current=current_reference(db,get_store(),rid)
        if report.reference!=current: raise HTTPException(409,'Recording evidence changed; regenerate or reconcile the draft')
        segments={}
        for sid in {c.evidence_id for c in report.citations if c.kind=='transcript'}:
            row=db.execute('SELECT id,start,end,text FROM segments WHERE recording_id=? AND id=?',(rid,sid)).fetchone()
            if row: segments[sid]=Segment(**dict(row))
        selected={c.evidence_id for c in report.citations if c.kind=='image'}
        prior_images={i['id']:i for i in ((prior_snapshot or {}).get('images') or [])}
        if prior_snapshot is not None and not allow_new_images:
            if not selected<=prior_images.keys(): raise HTTPException(422,'Manual edits can preserve registered images already cited by this report')
            acknowledgements=[ImageAcknowledgement(id=i,sha256=prior_images[i]['sha256'],inspected=True) for i in selected]
        if len({i.id for i in acknowledgements})!=len(acknowledgements) or selected!={i.id for i in acknowledgements}:
            raise HTTPException(422,'Acknowledge exactly the selected inspected images')
        images=[];snap_images=[]
        for acknowledgement in acknowledgements:
            path,item=image_record(db,rid,acknowledgement.id);_,digest=checked_image(path)
            if digest!=acknowledgement.sha256: raise HTTPException(409,'Selected image changed; inspect it again')
            if prior_snapshot is not None and acknowledgement.id in prior_images and digest!=prior_images[acknowledgement.id]['sha256']:
                raise HTTPException(409,'Previously cited image changed; reconcile the report before editing')
            item['sha256']=digest
            images.append(InspectedImage(**{k:item[k] for k in ('id','source_sha256','timestamp','recipe_version','sha256')},inspected=True))
            snap_images.append(item)
        for video in report.video_references:
            asset=db.execute('SELECT * FROM visual_assets WHERE recording_id=? AND id=?',(rid,video.asset_id)).fetchone()
            if not asset or asset['source_sha256']!=current.source_sha256: raise HTTPException(422,'Video reference is not registered for this source')
            manifest=json.loads(asset['manifest'])
            if manifest['kind']!='clip' or manifest['sha256']!=video.sha256 or video.interval.start!=manifest['actual_start'] or video.interval.end!=manifest['actual_end']:
                raise HTTPException(422,'Video reference does not match registered clip')
        try: validate_citations(report,current,segments,images)
        except ContractError as exc: raise HTTPException(422,str(exc)) from None
        captured={'reference':current.model_dump(),'segments':[s.model_dump() for s in sorted(segments.values(),key=lambda s:(s.start,s.id))],
            'project_id':db.execute('SELECT project_id FROM recordings WHERE id=?',(rid,)).fetchone()['project_id'],
            'speakers':speaker_snapshot(db,rid,current,report.scope),'images':snap_images,
            'coverage_is_importer_assertion':True,'inspection_is_importer_assertion':True}
        encoded=json.dumps(captured,ensure_ascii=False)
        if len(encoded.encode())>MAX_SNAPSHOT_BYTES: raise HTTPException(422,'Report snapshot exceeds four MiB; select a shorter scope')
        return current,captured,images

    def append_content_version(db,report_id,title,generator,report,snapshot_value,origin,instruction,created):
        minimal_snapshot={'images':snapshot_value.get('images',[])}
        latest=db.execute('SELECT max(version) FROM report_content_versions WHERE report_id=?',(report_id,)).fetchone()[0]
        if latest is None:
            db.execute('INSERT INTO report_content_versions VALUES(?,?,?,?,?,?,?,?,?)',
                (report_id,1,title,generator,report.model_dump_json(),json.dumps(minimal_snapshot,ensure_ascii=False),origin,instruction[:2000],created))
            return 1
        current=latest
        db.execute('INSERT INTO report_content_versions VALUES(?,?,?,?,?,?,?,?,?)',
            (report_id,current+1,title,generator,report.model_dump_json(),json.dumps(minimal_snapshot,ensure_ascii=False),origin,instruction[:2000],created))
        return current+1

    @app.get('/api/recordings/{rid}/reports',response_model=ReportsList)
    def reports(rid: str,include_archived: bool=False):
        store=get_store()
        with store.db() as db:
            db.execute('BEGIN IMMEDIATE');current=current_reference(db,store,rid)
            return ReportsList(archived_count=db.execute('SELECT count(*) FROM report_archive a JOIN reports r ON r.id=a.report_id WHERE r.recording_id=?',(rid,)).fetchone()[0],revision=version(db,rid),reports=[view(row,current) for row in db.execute('SELECT r.*,EXISTS(SELECT 1 FROM report_archive a WHERE a.report_id=r.id) AS archived FROM reports r WHERE recording_id=? AND (? OR NOT EXISTS(SELECT 1 FROM report_archive a WHERE a.report_id=r.id)) ORDER BY created DESC,id',(rid,include_archived))])

    def persist(rid: str,body: SaveReport,generation_id=None,*,update_existing_id=None,base_revision=None,proposal=False,instruction='',prior_proposal_id=None):
        store=get_store();report=body.report
        with store.db() as db:
            db.execute('BEGIN IMMEDIATE');current=current_reference(db,store,rid)
            if generation_id:
                job=db.execute('SELECT * FROM report_generation WHERE id=? AND recording_id=?',(generation_id,rid)).fetchone()
                if not job or job['state']!='running': raise HTTPException(409,'Generation cancelled')
                if app.state.accounts.enabled:
                    permission=db.execute('SELECT m.role FROM memberships m JOIN users u ON u.id=m.user_id JOIN recordings r ON r.project_id=m.project_id WHERE r.id=? AND m.user_id=? AND u.disabled=0',(rid,job['requester'])).fetchone()
                    if not permission or permission['role'] not in {'editor','owner'}: raise HTTPException(403,'Generation access was removed')
            if db.execute('SELECT count(*) FROM reports WHERE recording_id=?',(rid,)).fetchone()[0]>=100 and not update_existing_id:
                raise HTTPException(409,'Report history limit reached')
            previous=None
            if update_existing_id:
                previous=report_row(db,rid,update_existing_id)
                ensure_content_version(db,previous)
                if previous['archived']: raise HTTPException(409,'Archived reports cannot be edited')
                if previous['revision']!=base_revision: raise HTTPException(409,'Report changed; refresh before applying this update')
                if proposal and not generation_id: raise HTTPException(409,'Proposal generation is unavailable')
            current,captured,images=validate_content(db,rid,report,body.inspected_images,
                json.loads(previous['snapshot']) if previous else None,allow_new_images=proposal)
            encoded=json.dumps(captured,ensure_ascii=False)
            if shutil.disk_usage(store.root).free < reserve+MAX_BUNDLE_BYTES:
                raise HTTPException(507,'Insufficient reserved space for report storage/export')
            now=time.time();report_id=identity()
            if proposal:
                if prior_proposal_id:
                    replaced = db.execute("UPDATE report_proposals SET state='discarded' WHERE job_id=? AND report_id=? AND base_revision=? AND state='pending'",
                                          (prior_proposal_id,update_existing_id,base_revision))
                    if not replaced.rowcount:
                        raise HTTPException(409,'This proposal is no longer current')
                db.execute('INSERT INTO report_proposals VALUES(?,?,?,?,?,?,?,?,?,?,NULL)',(generation_id,update_existing_id,base_revision,report.model_dump_json(),body.generator.model_dump_json(),encoded,json.dumps([i.model_dump() for i in images]),instruction[:2000],'pending',now))
                report_id=update_existing_id
            elif update_existing_id:
                revision=advance(db,rid,version(db,rid))
                report_id=update_existing_id
                db.execute("UPDATE reports SET title=?,generator=?,payload=?,snapshot=?,status='draft',revision=?,reviewed=NULL WHERE id=?",
                    (previous['title'],body.generator.model_dump_json(),report.model_dump_json(),encoded,revision,report_id))
                content_version=append_content_version(db,report_id,previous['title'],body.generator.model_dump_json(),report,captured,'agent' if generation_id else 'manual',instruction,now)
            else:
                revision=advance(db,rid,body.expected_revision)
                db.execute('INSERT INTO reports VALUES(?,?,?,?,?,?,?,?,?,NULL)',(report_id,rid,body.title,body.generator.model_dump_json(),report.model_dump_json(),encoded,'draft',revision,now))
                content_version=append_content_version(db,report_id,body.title,body.generator.model_dump_json(),report,captured,'agent' if generation_id else 'initial',instruction,now)
            if generation_id:
                db.execute("UPDATE report_generation SET state='completed',stage=?,report_id=?,reserved=0,updated=? WHERE id=?",('Proposal ready' if proposal else 'Draft ready',report_id,now,generation_id))
            if proposal: return ReportProposal(base_revision=base_revision,report=report,state='pending')
            row=report_row(db,rid,report_id)
            return detail_value(row,current,content_version)

    @app.post('/api/recordings/{rid}/reports',response_model=ReportDetail,status_code=201)
    def save(rid: str,body: SaveReport):
        return persist(rid,body)

    @app.get('/api/recordings/{rid}/reports/{report_id}',response_model=ReportDetail)
    def detail(rid: str,report_id: str):
        store=get_store()
        with store.db() as db:
            db.execute('BEGIN IMMEDIATE');current=current_reference(db,store,rid);row=report_row(db,rid,report_id)
            result=detail_value(row,current,ensure_content_version(db,row))
            if not result.archived:
                result.name_update=preview_names(db,rid,current,row,result.report)
            return result

    @app.put('/api/recordings/{rid}/reports/{report_id}/content',response_model=ReportDetail)
    def edit_content(rid: str,report_id: str,body: EditReport):
        store=get_store()
        with store.db() as db:
            db.execute('BEGIN IMMEDIATE');current=current_reference(db,store,rid);row=report_row(db,rid,report_id)
            ensure_content_version(db,row)
            if row['archived']: raise HTTPException(409,'Archived reports cannot be edited')
            if row['revision']!=body.expected_revision: raise HTTPException(409,'Report changed; refresh before saving')
            return save_edit(db,rid,row,body.report)

    def save_edit(db,rid,row,report):
        report_id=row['id']
        revision=advance(db,rid,version(db,rid));prior=json.loads(row['snapshot'])
        current,captured,_=validate_content(db,rid,report,[],prior)
        encoded=json.dumps(captured,ensure_ascii=False);now=time.time()
        db.execute("UPDATE reports SET payload=?,snapshot=?,status='draft',revision=?,reviewed=NULL WHERE id=?",
            (report.model_dump_json(),encoded,revision,report_id))
        content_version=append_content_version(db,report_id,row['title'],row['generator'],report,captured,'manual','',now)
        return detail_value(report_row(db,rid,report_id),current,content_version)

    def preview_names(db,rid,current,row,report):
        if report.reference.versions.speakers == current.versions.speakers:
            return None
        refreshed=report.reference.model_copy(deep=True)
        refreshed.versions.speakers=current.versions.speakers
        if not reference_matches(refreshed,current):
            return None
        previous=json.loads(row['snapshot']).get('speakers')
        latest=speaker_snapshot(db,rid,current,report.scope)
        return name_update(db,report,current,previous,latest)

    def batch_names(db,rid,current,confirmed=None):
        revision=version(db,rid)
        conflict='The reports or speakers changed. Review the names again.'
        if confirmed and (confirmed.revision!=revision or confirmed.reference!=current):
            raise HTTPException(409,conflict)
        # Materialize only IDs. Validate and save one snapshot at a time. Any
        # mismatch (including a newly pending proposal) rolls back the whole batch.
        rows=db.execute("""SELECT r.id, EXISTS(SELECT 1 FROM report_proposals p
            WHERE p.report_id=r.id AND p.state='pending') AS pending
            FROM reports r WHERE r.recording_id=? AND NOT EXISTS(
            SELECT 1 FROM report_archive a WHERE a.report_id=r.id) ORDER BY r.id""",(rid,)).fetchall()
        refining={json.loads(job['request']).get('previous_report_id') for job in db.execute(
            "SELECT request FROM report_generation WHERE recording_id=? AND state IN ('queued','running')",(rid,))}
        ids=[]
        skipped=0
        for info in rows:
            row=report_row(db,rid,info['id'])
            report=Report.model_validate_json(row['payload'])
            if report.reference.versions.speakers==current.versions.speakers:
                continue
            update=None if info['pending'] or info['id'] in refining else preview_names(db,rid,current,row,report)
            if update is None:
                skipped+=1
                continue
            if not update.names and not update.edits:
                continue
            ids.append(row['id'])
            if confirmed:
                ensure_content_version(db,row)
                apply_names(report,update)
                save_edit(db,rid,row,report)
        batch=ReportNameBatch(reference=current,revision=revision,report_ids=ids,skipped=skipped)
        if confirmed and confirmed!=batch:
            raise HTTPException(409,conflict)
        return batch

    @app.get('/api/recordings/{rid}/reports/name-updates/batch',response_model=ReportNameBatch)
    def preview_batch(rid: str):
        store=get_store()
        with store.db() as db:
            db.execute('BEGIN IMMEDIATE')
            return batch_names(db,rid,current_reference(db,store,rid))

    @app.post('/api/recordings/{rid}/reports/name-updates/batch',response_model=ReportNameBatch)
    def apply_batch(rid: str,body: ReportNameBatch):
        store=get_store()
        with store.db() as db:
            db.execute('BEGIN IMMEDIATE')
            return batch_names(db,rid,current_reference(db,store,rid),body)

    @app.get('/api/recordings/{rid}/reports/{report_id}/versions',response_model=ContentVersions)
    def content_versions(rid: str,report_id: str):
        with get_store().db() as db:
            report_row(db,rid,report_id)
            row=db.execute('SELECT * FROM reports WHERE id=?',(report_id,)).fetchone();ensure_content_version(db,row)
            return ContentVersions(versions=[ContentVersion(version=r['version'],created=r['created'],origin=r['origin'],instruction=r['instruction'])
                for r in db.execute('SELECT version,created,origin,instruction FROM report_content_versions WHERE report_id=? ORDER BY version DESC',(report_id,))])

    @app.get('/api/recordings/{rid}/reports/{report_id}/versions/{number}',response_model=ReportDetail)
    def content_version(rid: str,report_id: str,number: int):
        store=get_store()
        with store.db() as db:
            db.execute('BEGIN IMMEDIATE');current=current_reference(db,store,rid);row=report_row(db,rid,report_id);ensure_content_version(db,row)
            historical=db.execute('SELECT * FROM report_content_versions WHERE report_id=? AND version=?',(report_id,number)).fetchone()
            if not historical: raise HTTPException(404,'Report version not found')
            return historical_value(row,current,historical)

    @app.get('/api/recordings/{rid}/reports/{report_id}/comments',response_model=ReportComments)
    def comments(rid: str,report_id: str):
        with get_store().db() as db:
            report_row(db,rid,report_id)
            return ReportComments(comments=[ReportComment(id=r['id'],anchor_id=r['anchor_id'],text=r['text'],resolved=bool(r['resolved']),created=r['created'])
                for r in db.execute('SELECT id,anchor_id,text,resolved,created FROM report_comments WHERE report_id=? ORDER BY created,id',(report_id,))])

    @app.post('/api/recordings/{rid}/reports/{report_id}/comments',response_model=ReportComment,status_code=201)
    def add_comment(rid: str,report_id: str,body: CreateReportComment,request: Request):
        with get_store().db() as db:
            db.execute('BEGIN IMMEDIATE');row=report_row(db,rid,report_id)
            if not body.text.strip(): raise HTTPException(422,'Comment text cannot be blank')
            if row['archived']: raise HTTPException(409,'Archived reports cannot receive comments')
            if row['revision']!=body.expected_revision: raise HTTPException(409,'Report changed; refresh before adding a comment')
            if body.anchor_id is not None:
                report=Report.model_validate_json(row['payload'])
                if body.anchor_id not in {item.id for item in report.items}: raise HTTPException(422,'Comment anchor must identify a report item or be null')
            cid=identity();created=time.time();account=getattr(request.state,'account',None)
            db.execute('INSERT INTO report_comments VALUES(?,?,?,?,?,?,?)',(cid,report_id,body.anchor_id,body.text.strip(),0,created,account.get('id') if account else None))
            return ReportComment(id=cid,anchor_id=body.anchor_id,text=body.text.strip(),resolved=False,created=created)

    @app.patch('/api/recordings/{rid}/reports/{report_id}/comments/{cid}',response_model=ReportComment)
    def resolve_comment(rid: str,report_id: str,cid: str,body: ResolveReportComment):
        with get_store().db() as db:
            db.execute('BEGIN IMMEDIATE');row=report_row(db,rid,report_id)
            if row['archived']: raise HTTPException(409,'Archived reports cannot be changed')
            comment=db.execute('SELECT * FROM report_comments WHERE id=? AND report_id=?',(cid,report_id)).fetchone()
            if not comment: raise HTTPException(404,'Comment not found')
            db.execute('UPDATE report_comments SET resolved=? WHERE id=?',(int(body.resolved),cid))
            return ReportComment(id=cid,anchor_id=comment['anchor_id'],text=comment['text'],resolved=body.resolved,created=comment['created'])

    @app.get('/api/recordings/{rid}/reports/{report_id}/proposals',response_model=ReportProposals)
    def proposals(rid: str,report_id: str):
        with get_store().db() as db:
            report_row(db,rid,report_id)
            return ReportProposals(proposals=[ReportProposalRow(job_id=r['job_id'],base_revision=r['base_revision'],state=r['state'],created=r['created'])
                for r in db.execute('SELECT job_id,base_revision,state,created FROM report_proposals WHERE report_id=? ORDER BY created DESC',(report_id,))])

    @app.get('/api/recordings/{rid}/reports/{report_id}/proposals/{jid}',response_model=ReportProposal)
    def proposal(rid: str,report_id: str,jid: str):
        with get_store().db() as db:
            target=report_row(db,rid,report_id)
            row=db.execute('SELECT * FROM report_proposals WHERE report_id=? AND job_id=?',(report_id,jid)).fetchone()
            if not row: raise HTTPException(404,'Proposal not found')
            report=Report.model_validate_json(row['payload'])
            plan=[]
            if row['state']=='pending' and row['base_revision']==target['revision']:
                before=Report.model_validate_json(target['payload'])
                plan=changes(before,harmonize(before,report))
            return ReportProposal(base_revision=row['base_revision'],report=report,state=row['state'],changes=plan)

    @app.post('/api/recordings/{rid}/reports/{report_id}/proposals/{jid}/apply',response_model=ReportDetail)
    def apply_proposal(rid: str,report_id: str,jid: str,body: ApplyChanges | None = None):
        store=get_store()
        with store.db() as db:
            db.execute('BEGIN IMMEDIATE');current=current_reference(db,store,rid);target=report_row(db,rid,report_id)
            p=db.execute('SELECT * FROM report_proposals WHERE report_id=? AND job_id=?',(report_id,jid)).fetchone()
            if not p: raise HTTPException(404,'Proposal not found')
            if body and body.expected_revision!=p['base_revision']:
                raise HTTPException(409,'This proposal is no longer current')
            if p['state']=='applied':
                v=db.execute('SELECT * FROM report_content_versions WHERE report_id=? AND version=?',(report_id,p['applied_version'])).fetchone()
                return historical_value(target,current,v)
            if p['state']!='pending': raise HTTPException(409,'Discarded proposal cannot be applied')
            if target['archived']: raise HTTPException(409,'Archived reports cannot be changed')
            ensure_content_version(db,target)
            if target['revision']!=p['base_revision']: raise HTTPException(409,'Report changed after this proposal; review it again before applying')
            job=db.execute('SELECT * FROM report_generation WHERE id=? AND recording_id=? AND state=\'completed\'',(jid,rid)).fetchone()
            if not job: raise HTTPException(409,'Proposal generation is no longer available')
            if app.state.accounts.enabled:
                role=db.execute('SELECT m.role FROM memberships m JOIN recordings r ON r.project_id=m.project_id JOIN users u ON u.id=m.user_id WHERE r.id=? AND m.user_id=? AND u.disabled=0',(rid,job['requester'])).fetchone()
                if not role or role['role'] not in {'editor','owner'}: raise HTTPException(403,'Generation access was removed')
            report=Report.model_validate_json(p['payload']);previous=json.loads(target['snapshot'])
            complete=True
            if body:
                report,complete=apply_selection(Report.model_validate_json(target['payload']),report,body.change_ids)
            images_by_id={i['id']:i for i in previous.get('images',[])}
            images_by_id.update({i['id']:i for i in json.loads(p['inspected_images'])})
            selected={c.evidence_id for c in report.citations if c.kind=='image'}
            acknowledgements=[{'id':i,'sha256':images_by_id[i]['sha256'],'inspected':True} for i in selected]
            current,captured,images=validate_content(db,rid,report,acknowledgements,previous,allow_new_images=True)
            revision=advance(db,rid,version(db,rid));now=time.time();encoded=json.dumps(captured,ensure_ascii=False)
            db.execute("UPDATE reports SET payload=?,generator=?,snapshot=?,status='draft',revision=?,reviewed=NULL WHERE id=?",
                (report.model_dump_json(),p['generator'],encoded,revision,report_id))
            content_version=append_content_version(db,report_id,target['title'],p['generator'],report,captured,'agent',p['instruction'],now)
            if complete:
                db.execute("UPDATE report_proposals SET state='applied',applied_version=? WHERE job_id=?",(content_version,jid))
            else:
                # Keep the full target. Recompute the remaining diff against this saved version.
                db.execute("UPDATE report_proposals SET base_revision=? WHERE job_id=?",(revision,jid))
            return detail_value(report_row(db,rid,report_id),current,content_version)

    @app.post('/api/recordings/{rid}/reports/{report_id}/proposals/{jid}/discard',response_model=ReportProposal)
    def discard_proposal(rid: str,report_id: str,jid: str):
        with get_store().db() as db:
            db.execute('BEGIN IMMEDIATE');report_row(db,rid,report_id)
            p=db.execute('SELECT * FROM report_proposals WHERE report_id=? AND job_id=?',(report_id,jid)).fetchone()
            if not p: raise HTTPException(404,'Proposal not found')
            if p['state']=='applied': raise HTTPException(409,'Applied proposal cannot be discarded')
            db.execute("UPDATE report_proposals SET state='discarded' WHERE job_id=? AND state='pending'",(jid,))
            return ReportProposal(base_revision=p['base_revision'],report=json.loads(p['payload']),state='discarded')

    @app.patch('/api/recordings/{rid}/reports/{report_id}',response_model=ReportView)
    def rename(rid: str, report_id: str, body: RenameReport):
        store=get_store()
        with store.db() as db:
            db.execute('BEGIN IMMEDIATE')
            current=current_reference(db,store,rid)
            report_row(db,rid,report_id)
            revision=advance(db,rid,body.expected_revision)
            db.execute('UPDATE reports SET title=?,revision=? WHERE id=?',
                       (body.title.strip(),revision,report_id))
            return view(report_row(db,rid,report_id),current)

    @app.post('/api/recordings/{rid}/reports/{report_id}/archive',response_model=ReportView)
    def archive(rid: str,report_id: str,body: ArchiveReport):
        store=get_store()
        with store.db() as db:
            db.execute('BEGIN IMMEDIATE');current=current_reference(db,store,rid)
            report_row(db,rid,report_id)
            revision=advance(db,rid,body.expected_revision)
            if body.archived:db.execute('INSERT OR REPLACE INTO report_archive VALUES(?,?)',(report_id,time.time()))
            else:db.execute('DELETE FROM report_archive WHERE report_id=?',(report_id,))
            db.execute('UPDATE reports SET revision=? WHERE id=?',(revision,report_id))
            return view(report_row(db,rid,report_id),current)

    @app.delete('/api/recordings/{rid}/reports/{report_id}')
    def delete(rid: str,report_id: str,body: DeleteReport):
        store=get_store()
        with store.db() as db:
            db.execute('BEGIN IMMEDIATE');report_row(db,rid,report_id)
            for job in db.execute("SELECT request FROM report_generation WHERE recording_id=? AND state IN ('queued','running')",(rid,)):
                if json.loads(job['request']).get('previous_report_id')==report_id:
                    raise HTTPException(409,'Wait for the active refinement to finish or cancel it before deleting this report')
            revision=advance(db,rid,body.expected_revision)
            # Usage and generation receipts remain; deleted drafts cannot be reopened.
            db.execute('UPDATE report_generation SET report_id=NULL WHERE report_id=?',(report_id,))
            db.execute('DELETE FROM reports WHERE id=?',(report_id,))
            return {'deleted':True,'revision':revision}

    @app.get('/api/recordings/{rid}/reports/{report_id}/clips/{asset_id}')
    def report_clip(rid: str,report_id: str,asset_id: str):
        with get_store().db() as db:
            report=Report.model_validate_json(report_row(db,rid,report_id)['payload'])
            video=next((v for v in report.video_references if v.asset_id==asset_id),None)
            asset=db.execute('SELECT * FROM visual_assets WHERE recording_id=? AND id=?',(rid,asset_id)).fetchone()
            if not video or not asset: raise HTTPException(404,'Report clip not found')
            if asset['source_sha256']!=report.reference.source_sha256: raise HTTPException(409,'Report clip source changed')
            path=Path(asset['path'])
            try:
                if path.stat().st_size>128*1024**2: raise HTTPException(422,'Report clip exceeds media limit')
                digest=hashlib.sha256()
                with path.open('rb') as stream:
                    for block in iter(lambda:stream.read(65536),b''): digest.update(block)
            except OSError: raise HTTPException(410,'Report clip is unavailable') from None
            if digest.hexdigest()!=video.sha256: raise HTTPException(409,'Report clip integrity changed')
            return FileResponse(path,media_type='video/mp4',headers={'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'})

    @app.get('/api/recordings/{rid}/reports/{report_id}/export.html')
    @app.get('/api/recordings/{rid}/reports/{report_id}/export.zip')
    def export(rid: str,report_id: str,request: Request):
        store=get_store()
        if not exports.acquire(blocking=False): raise HTTPException(429,'Two report exports are already in progress')
        temporary=None;released=False;lock=threading.Lock()

        def cleanup():
            nonlocal released
            with lock:
                if not released:
                    released=True
                    try:
                        if temporary is not None: temporary.close()
                    finally: exports.release()
        try:
            if shutil.disk_usage(store.root).free<reserve+MAX_BUNDLE_BYTES:
                raise HTTPException(507,'Insufficient reserved space for export')
            with store.db() as db:
                db.execute('BEGIN IMMEDIATE');current=current_reference(db,store,rid);row=report_row(db,rid,report_id)
                metadata=view(row,current).model_dump();report=Report.model_validate_json(row['payload']);captured=json.loads(row['snapshot'])
                metadata['checked_reference']=current.model_dump();metadata['checked_at']=time.time()
                paths={}
                for image in captured['images']:
                    path,item=image_record(db,rid,image['id'])
                    if item['source_sha256']!=image['source_sha256'] or item['timestamp']!=image['timestamp']:
                        raise HTTPException(409,'Selected media metadata changed; import a new draft')
                    paths[image['id']]=path
            temporary=tempfile.TemporaryFile(dir=store.root/'results')
            from .report_bundle import write_bundle, standalone
            is_html=request.url.path.endswith('/export.html')
            if is_html:
                temporary.write(standalone(report,captured,metadata,paths))
            else:
                write_bundle(temporary,report,captured,metadata,paths)
            size=temporary.tell();temporary.seek(0)

            async def chunks():
                try:
                    while block:=await asyncio.to_thread(temporary.read,65536): yield block
                finally: cleanup()
            return ExportResponse(chunks(),cleanup=cleanup,media_type='text/html' if is_html else 'application/zip',headers={
                'Content-Disposition':f'attachment; filename="argon-report-{report_id}.{"html" if is_html else "zip"}"',
                'Content-Length':str(size),'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'})
        except BaseException:
            cleanup();raise

    return persist
