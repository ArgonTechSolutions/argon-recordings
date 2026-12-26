"""Generation runs real API/storage/report code with only OpenAI transport substituted."""
import copy
import json

import httpx
import pytest
from fastapi import HTTPException

from test_workflow import client
from test_reports import draft, save, unpack
from test_accounts import team, login, invited
from argon_recordings.report_generation import Generation, GenerateReport, strict_schema
from argon_recordings.report_reading import READER_MODEL, WRITER_MODEL, EVIDENCE_BYTES, encode, writer_evidence
from argon_recordings.report_contract import Report


@pytest.fixture(autouse=True)
def isolated(monkeypatch):
    monkeypatch.setenv('OPENAI_API_KEY','synthetic-test-only')
    monkeypatch.delenv('RECORDINGS_OPENAI_KEY_FILE',raising=False)
    monkeypatch.setenv('RECORDINGS_AI_BUDGET_USD','10')
    monkeypatch.setattr(Generation,'start',lambda self: None)


def queue(client,rid,**body):
    r=client.post(f'/api/recordings/{rid}/report-generation',json=body)
    assert r.status_code==202,r.text
    jid=r.json()['id']
    with client.app.state.store.db() as db:
        db.execute("UPDATE report_generation SET state='running' WHERE id=?",(jid,))
    return jid


def reading_response(payload):
    source=json.loads(payload['input'][0]['content'])
    items=source.get('passages',source.get('notes',[]))
    ids=list(dict.fromkeys(sid for item in items for sid in item.get('segment_ids',[item.get('id')])))[:4]
    value={'notes':[{'text':'Internal source summary: '+items[0].get('text','Source notes'),'segment_ids':ids}]}
    # Keep the structured response within its real field bounds.
    value['notes'][0]['text']=value['notes'][0]['text'][:600]
    return httpx.Response(200,json={'status':'completed','output':[{'type':'message','role':'assistant','content':[{'type':'output_text','text':json.dumps(value)}]}],
                                    'usage':{'input_tokens':100,'output_tokens':80}})


def writer_output(report):
    value=copy.deepcopy(report)
    for c in value['citations']:
        if c.pop('kind')=='transcript': c['evidence_id']='p0'
        c.pop('interval')
    return json.dumps(value)


def transport(monkeypatch,client,body,*,images=True,alter=None,hook=None):
    original=httpx.AsyncClient; sent=[]
    def respond(request):
        payload=json.loads(request.content); sent.append(payload)
        assert payload['store'] is False and payload['model'] in {READER_MODEL,WRITER_MODEL}
        if payload['model']==READER_MODEL: return reading_response(payload)
        index=sum(p['model']==WRITER_MODEL for p in sent)
        if images and index==1:
            output=[{'type':'function_call','call_id':'read','name':'list_visuals','arguments':'{"offset":0}'}]
        elif images and index==2:
            output=[{'type':'function_call','call_id':'pixels','name':'inspect_image','arguments':'{"image_id":"frame:frame-0000.jpg"}'}]
        else:
            report=copy.deepcopy(body['report'])
            if not images:
                report['citations']=[c for c in report['citations'] if c['kind']=='transcript']
                report['items'][0]['citation_ids']=['speech']
            if alter: alter(report)
            if hook: hook()
            output=[{'type':'message','role':'assistant','content':[{'type':'output_text','text':writer_output(report)}]}]
        return httpx.Response(200,json={'status':'completed','output':output,'usage':{'input_tokens':100,'output_tokens':80}})
    monkeypatch.setattr(httpx,'AsyncClient',lambda **kwargs: original(**kwargs,transport=httpx.MockTransport(respond)))
    return sent


def test_generation_uses_real_pixels_and_saves_unreviewed_cited_draft(client,tmp_path,monkeypatch):
    rid,body,_=draft(client,tmp_path); jid=queue(client,rid,visuals=True)
    sent=transport(monkeypatch,client,body)
    client.portal.call(client.app.state.generation.run,jid)
    state=client.get(f'/api/recordings/{rid}/report-generation').json()
    job=state['jobs'][0]
    assert job['state']=='completed' and job['input_tokens']==400 and job['estimated_cost_usd']>0
    assert state['committed_usd']>0 and state['reservation_usd']==0
    report=client.get(f'/api/recordings/{rid}/reports/{job["report_id"]}').json()
    assert report['status']=='draft' and report['selected_image_count']==1
    assert report['generator']['model']==WRITER_MODEL
    image=sent[-1]['input'][-1]['output'][1]
    assert image['type']=='input_image' and image['image_url'].startswith('data:image/jpeg;base64,')
    with client.app.state.store.db() as db:
        trace=json.loads(db.execute('SELECT trace FROM report_generation WHERE id=?',(jid,)).fetchone()[0])
    assert [x['tool'] for x in trace]==['list_visuals','inspect_image']
    unpack(client,rid,job['report_id'])


def test_unsupplied_image_and_unread_citations_are_rejected(client,tmp_path,monkeypatch):
    rid,body,_=draft(client,tmp_path); jid=queue(client,rid,visuals=False)
    transport(monkeypatch,client,body,images=False,alter=lambda report: report['citations'].append(body['report']['citations'][1]))
    with pytest.raises(HTTPException):
        client.portal.call(client.app.state.generation.run,jid)
    assert client.get(f'/api/recordings/{rid}/reports').json()['reports']==[]


def test_source_change_and_cancel_during_paid_call_prevent_publication(client,tmp_path,monkeypatch):
    rid,body,_=draft(client,tmp_path); jid=queue(client,rid,visuals=False)
    def change():
        with client.app.state.store.db() as db: db.execute("UPDATE segments SET text='Changed' WHERE recording_id=?",(rid,))
    transport(monkeypatch,client,body,images=False,hook=change)
    with pytest.raises(HTTPException) as e: client.portal.call(client.app.state.generation.run,jid)
    assert e.value.status_code==409
    assert client.get(f'/api/recordings/{rid}/reports').json()['reports']==[]
    with client.app.state.store.db() as db: db.execute("UPDATE report_generation SET state='cancelled',reserved=0 WHERE id=?",(jid,))
    # Independently check cancellation inside the final save transaction.
    from argon_recordings.reports import SaveReport
    with pytest.raises(HTTPException) as e: client.app.state.generation.save_report(rid,SaveReport(**body),generation_id=jid)
    assert e.value.status_code==409


def test_advisory_estimate_queue_cancel_and_range(client,tmp_path):
    rid,_,_=draft(client,tmp_path); engine=client.app.state.generation
    engine.budget=.001
    base=f'/api/recordings/{rid}/report-generation'
    estimate=client.post(base+'/estimate',json={})
    assert estimate.status_code==200 and estimate.json()['allowance_warning']
    r=client.post(base,json={'start':.2,'end':.8}); assert r.status_code==202
    assert client.post(base,json={}).status_code in {409,429}
    assert client.get(base).json()['budget_mode']=='advisory'
    assert client.get(base).json()['committed_usd']>engine.budget
    jid=r.json()['id']
    with engine.store.db() as db:
        body=json.loads(db.execute('SELECT request FROM report_generation WHERE id=?',(jid,)).fetchone()[0])
    assert body['start']==0 and body['end']==1
    assert client.post(base+'/'+jid+'/cancel').json()['state']=='cancelled'
    assert client.get(base).json()['committed_usd']==0
    assert client.post(base,json={'end':50}).status_code==422
    engine.key=''
    assert client.post(base,json={}).status_code==503


def test_provider_failures_are_redacted_and_not_retried(client,tmp_path,monkeypatch):
    rid,body,_=draft(client,tmp_path); jid=queue(client,rid)
    original=httpx.AsyncClient; called=[]
    def fail(request):
        called.append(True)
        return httpx.Response(401,json={'error':'synthetic-private-response-not-for-browser'})
    monkeypatch.setattr(httpx,'AsyncClient',lambda **kwargs: original(**kwargs,transport=httpx.MockTransport(fail)))
    with pytest.raises(HTTPException) as exc: client.portal.call(client.app.state.generation.run,jid)
    assert 'synthetic-private' not in str(exc.value.detail) and len(called)==1
    with client.app.state.store.db() as db:
        assert db.execute('SELECT cost FROM report_generation WHERE id=?',(jid,)).fetchone()[0]==0


def test_membership_removed_before_tool_prevents_provider_call(team,tmp_path,monkeypatch):
    app,owner,manager,uid=team; headers=login(owner)
    pid=owner.post('/api/projects',json={'name':'Private'},headers=headers).json()['id']
    with manager.store.db() as db:
        rid='a'*32
        db.execute("INSERT INTO recordings(id,project_id,title,filename,language,status,sha256,duration,created) VALUES(?,?,?,?,?,'ready',?,1,0)",(rid,pid,'Demo','x.wav','en','b'*64))
        db.execute("INSERT INTO segments(id,recording_id,start,end,text,words) VALUES(?,?,0,1,'Hello','[]')",('segment',rid))
    viewer,vh=invited(app,manager,uid,'viewer-ai@example.com')
    try:
        with manager.store.db() as db:
            viewer_id=db.execute('SELECT id FROM users WHERE email=?',('viewer-ai@example.com',)).fetchone()[0]
            db.execute("INSERT INTO memberships VALUES(?,?,'viewer')",(pid,viewer_id))
        base=f'/api/recordings/{rid}/report-generation'
        assert viewer.get(base).status_code==200
        assert viewer.post(base,json={},headers=vh).status_code==403
        queued=owner.post(base,json={},headers=headers); assert queued.status_code==202,queued.text
        jid=queued.json()['id']
        with manager.store.db() as db:db.execute("UPDATE report_generation SET state='failed' WHERE id=?",(jid,))
        assert viewer.post(f'{base}/{jid}/retry',headers=vh).status_code==403
        assert owner.post(f'{base}/{jid}/retry').status_code==403  # CSRF is still required.
        with manager.store.db() as db:
            db.execute("UPDATE report_generation SET state='running' WHERE id=?",(jid,))
            db.execute('DELETE FROM memberships WHERE project_id=? AND user_id=?',(pid,uid))
        with pytest.raises(HTTPException) as exc: owner.portal.call(app.state.generation.run,jid)
        assert exc.value.status_code==403
        assert owner.get(base).status_code==404
        assert owner.post(f'{base}/{jid}/retry',headers=headers).status_code==404
    finally: viewer.close()


def test_strict_schema_has_no_optional_object_keys():
    def check(value):
        if isinstance(value,dict):
            if value.get('type')=='object':
                assert set(value['required'])==set(value['properties']) and value['additionalProperties'] is False
            for v in value.values(): check(v)
        elif isinstance(value,list):
            for v in value: check(v)
    check(strict_schema(Report.model_json_schema()))


def test_clip_references_are_source_bound_playable_and_export_as_references(client,tmp_path):
    import hashlib
    rid,body,_=draft(client,tmp_path); asset_id='c'*32
    media=tmp_path/'clip.mp4';media.write_bytes(b'\x00\x00\x00\x18ftypisom-synthetic-video')
    sha=hashlib.sha256(media.read_bytes()).hexdigest()
    manifest={'kind':'clip','actual_start':0,'actual_end':1,'sha256':sha}
    with client.app.state.store.db() as db:
        db.execute("INSERT INTO visual_jobs(id,recording_id,source_sha256,recipe,cache_key,state,created) VALUES(?,?,?,'{}',?,'completed',0)",(asset_id,rid,body['report']['reference']['source_sha256'],asset_id))
        db.execute('INSERT INTO visual_assets VALUES(?,?,?,?,?,?)',(asset_id,rid,body['report']['reference']['source_sha256'],'{}',json.dumps(manifest),str(media)))
    body['report']['template_version']='argon-summary-v2'
    body['report']['video_references']=[{'item_id':'action','asset_id':asset_id,'sha256':sha,'interval':{'start':0,'end':1},'caption':'Demonstration'}]
    saved=save(client,rid,body)
    url=f'/api/recordings/{rid}/reports/{saved["id"]}/clips/{asset_id}'
    assert client.get(url).content==media.read_bytes()
    archive,_=unpack(client,rid,saved['id'])
    assert b'video is not included' in archive.read('report.html')
    assert not any(n.endswith('.mp4') for n in archive.namelist())
    media.write_bytes(b'changed')
    assert client.get(url).status_code==409
    assert client.get(url.replace(asset_id,'d'*32)).status_code==404
    body['expected_revision']=1; body['report']['video_references'][0]['interval']['end']=.5
    assert client.post(f'/api/recordings/{rid}/reports',json=body).status_code==422


def test_refinement_preserves_old_report_and_creates_a_new_draft(client,tmp_path,monkeypatch):
    rid,body,_=draft(client,tmp_path); previous=save(client,rid,body)
    jid=queue(client,rid,previous_report_id=previous['id'],kind='custom',instruction='Make this concise',visuals=False)
    sent=transport(monkeypatch,client,body,images=False)
    client.portal.call(client.app.state.generation.run,jid)
    assert json.loads(next(p for p in sent if p['model']==WRITER_MODEL)['input'][0]['content'])['previous_report']['items']==previous['report']['items']
    rows=client.get(f'/api/recordings/{rid}/reports').json()['reports']
    assert len(rows)==2 and rows[0]['title']=='Refined report' and rows[0]['status']=='draft'
    assert client.get(f'/api/recordings/{rid}/reports/{previous["id"]}').json()['report']==previous['report']


def test_update_existing_generates_persisted_proposal_then_applies_idempotently(client,tmp_path,monkeypatch):
    rid,body,_=draft(client,tmp_path);previous=save(client,rid,body)
    root=f'/api/recordings/{rid}/reports/{previous["id"]}'
    comment=client.post(root+'/comments',json={'anchor_id':'action','text':'Please clarify the deadline from the transcript.','expected_revision':previous['revision']})
    assert comment.status_code==201,comment.text
    request={'kind':'custom','instruction':'Add a concise follow-up','previous_report_id':previous['id'],
             'update_existing':True,'base_revision':previous['revision']}
    jid=queue(client,rid,**request)
    sent=transport(monkeypatch,client,body)
    client.portal.call(client.app.state.generation.run,jid)
    assert client.get(f'/api/recordings/{rid}/reports/{previous["id"]}').json()['report']==previous['report']
    proposal_url=f'/api/recordings/{rid}/reports/{previous["id"]}/proposals/{jid}'
    proposal=client.get(proposal_url)
    assert proposal.status_code==200 and proposal.json()['state']=='pending'
    assert client.get(f'/api/recordings/{rid}/reports/{previous["id"]}/proposals').json()['proposals'][0]['job_id']==jid
    # The queue snapshot also reaches the writer as editorial requests, never source evidence.
    writer=next(p for p in sent if p['model']==WRITER_MODEL)
    detail=writer['input'][0]['content'][0]['text'] if isinstance(writer['input'][0]['content'],list) else writer['input'][0]['content']
    context=json.loads(detail)
    assert context['kind']=='custom'
    assert context['editorial_comments'][0]['text']=='Please clarify the deadline from the transcript.'
    assert context['editorial_comments'][0]['id']==comment.json()['id']
    assert context['evidence'][0]['id']==context['previous_report']['citations'][0]['evidence_id']=='p0'
    applied=client.post(proposal_url+'/apply')
    assert applied.status_code==200,applied.text
    assert applied.json()['id']==previous['id'] and applied.json()['content_version']==2
    repeated=client.post(proposal_url+'/apply')
    assert repeated.status_code==200 and repeated.json()['content_version']==2
    assert client.get(proposal_url).json()['state']=='applied'
    assert client.get(f'/api/recordings/{rid}/reports/{previous["id"]}/versions').json()['versions'][0]['origin']=='agent'


def test_report_update_revision_conflict_stops_before_provider_call(client,tmp_path,monkeypatch):
    rid,body,_=draft(client,tmp_path);previous=save(client,rid,body)
    jid=queue(client,rid,previous_report_id=previous['id'],update_existing=True,base_revision=previous['revision'])
    calls=[];original=httpx.AsyncClient
    def transport(request):
        calls.append(True)
        return httpx.Response(200,json={})
    monkeypatch.setattr(httpx,'AsyncClient',lambda **kwargs: original(**kwargs,transport=httpx.MockTransport(transport)))
    with client.app.state.store.db() as db: db.execute('UPDATE reports SET revision=revision+1 WHERE id=?',(previous['id'],))
    with pytest.raises(HTTPException) as exc: client.portal.call(client.app.state.generation.run,jid)
    assert exc.value.status_code==409 and calls==[]


def test_update_proposal_can_add_new_registered_image_while_preserving_old_one(client,tmp_path,monkeypatch):
    import hashlib
    rid,body,_=draft(client,tmp_path);previous=save(client,rid,body);asset_id='e'*32;image_id='asset:'+asset_id
    media=b'\xff\xd8\xffnew-registered-image';path=tmp_path/'new-visual.jpg';path.write_bytes(media);digest=hashlib.sha256(media).hexdigest()
    source=body['report']['reference']['source_sha256']
    manifest={'kind':'image','actual_start':0,'actual_end':0,'sha256':digest,'recipe_version':'test-image-v1'}
    with client.app.state.store.db() as db:
        db.execute("INSERT INTO visual_jobs(id,recording_id,source_sha256,recipe,cache_key,state,created) VALUES(?,?,?,'{}',?,'completed',0)",(asset_id,rid,source,asset_id))
        db.execute('INSERT INTO visual_assets VALUES(?,?,?,?,?,?)',(asset_id,rid,source,'{}',json.dumps(manifest),str(path)))
    changed=copy.deepcopy(body['report'])
    changed['citations'].append({'id':'screen2','kind':'image','evidence_id':image_id,'interval':{'start':0,'end':0}})
    changed['items'][0]['citation_ids'].append('screen2')
    body['report']=changed
    jid=queue(client,rid,previous_report_id=previous['id'],update_existing=True,base_revision=previous['revision'])
    original=httpx.AsyncClient;calls=[];writers=0
    def respond(request):
        nonlocal writers
        payload=json.loads(request.content);calls.append(payload)
        if payload['model']==READER_MODEL:return reading_response(payload)
        writers+=1
        if writers==1:output=[{'type':'function_call','call_id':'read','name':'list_visuals','arguments':'{"offset":0}'}]
        elif writers==2:output=[{'type':'function_call','call_id':'new-image','name':'inspect_image','arguments':json.dumps({'image_id':image_id})}]
        else:output=[{'type':'message','role':'assistant','content':[{'type':'output_text','text':writer_output(changed)}]}]
        return httpx.Response(200,json={'status':'completed','output':output,'usage':{'input_tokens':100,'output_tokens':80}})
    monkeypatch.setattr(httpx,'AsyncClient',lambda **kwargs:original(**kwargs,transport=httpx.MockTransport(respond)))
    client.portal.call(client.app.state.generation.run,jid)
    proposal_url=f'/api/recordings/{rid}/reports/{previous["id"]}/proposals/{jid}'
    assert client.get(proposal_url).status_code==200
    applied=client.post(proposal_url+'/apply')
    assert applied.status_code==200,applied.text
    assert applied.json()['selected_image_count']==2


def test_open_comments_guide_reader_cache_and_retry_keeps_original_snapshot(client,tmp_path,monkeypatch):
    rid,body,_=draft(client,tmp_path);previous=save(client,rid,body)
    root=f'/api/recordings/{rid}/reports/{previous["id"]}'
    original_text='¿Cuál fue la cifra aprobada, con moneda y periodo?'
    comment=client.post(root+'/comments',json={'anchor_id':'action','text':original_text,'expected_revision':previous['revision']})
    request={'kind':'custom','instruction':'Incorpora mis comentarios','previous_report_id':previous['id'],
             'update_existing':True,'base_revision':previous['revision'],'visuals':False}
    jid=queue(client,rid,**request)
    original=httpx.AsyncClient;sent=[];writer_calls=0
    def respond(request):
        nonlocal writer_calls
        payload=json.loads(request.content);sent.append(payload)
        if payload['model']==READER_MODEL:
            reader_context=json.loads(payload['input'][0]['content'])
            assert reader_context['editorial_comment_requests']==[{'anchor_id':'action','text':original_text}]
            source=reader_context['passages'][0]
            value={'notes':[{'text':'Cifra aprobada: USD 300 por mes.','segment_ids':[source['id']]}]}
            output=[{'type':'message','role':'assistant','content':[{'type':'output_text','text':json.dumps(value)}]}]
        else:
            writer_calls+=1
            writer_context=json.loads(payload['input'][0]['content'])
            assert 'USD 300 por mes' in writer_context['transcript_notes'][0]['text']
            assert writer_context['editorial_comments'][0]['text']==original_text
            assert not payload['tools']
            report=copy.deepcopy(body['report']);report['citations']=[c for c in report['citations'] if c['kind']=='transcript']
            report['items'][0]['citation_ids']=['speech']
            output=[{'type':'message','role':'assistant','content':[{'type':'output_text','text':writer_output(report)}]}]
        return httpx.Response(200,json={'status':'completed','output':output,'usage':{'input_tokens':100,'output_tokens':80}})
    monkeypatch.setattr(httpx,'AsyncClient',lambda **kwargs:original(**kwargs,transport=httpx.MockTransport(respond)))
    client.portal.call(client.app.state.generation.run,jid)
    estimate=client.post(f'/api/recordings/{rid}/report-generation/estimate',json=request)
    assert estimate.status_code==200 and estimate.json()['cached_batches']==1
    with client.app.state.store.db() as db:
        snapshot=json.loads(db.execute('SELECT comments FROM report_generation_editorial WHERE job_id=?',(jid,)).fetchone()[0])
        db.execute("UPDATE report_generation SET state='failed',reserved=0 WHERE id=?",(jid,))
    assert snapshot==[{'id':comment.json()['id'],'anchor_id':'action','text':original_text}]
    assert client.patch(root+'/comments/'+comment.json()['id'],json={'resolved':True}).status_code==200
    newer=client.post(root+'/comments',json={'anchor_id':None,'text':'What was the final headcount?','expected_revision':previous['revision']})
    assert newer.status_code==201
    estimate=client.post(f'/api/recordings/{rid}/report-generation/estimate',json=request)
    assert estimate.status_code==200 and estimate.json()['cached_batches']==0
    retry=client.post(f'/api/recordings/{rid}/report-generation/{jid}/retry')
    assert retry.status_code==202,retry.text
    retry_id=retry.json()['id']
    with client.app.state.store.db() as db:
        assert json.loads(db.execute('SELECT comments FROM report_generation_editorial WHERE job_id=?',(retry_id,)).fetchone()[0])==snapshot
        db.execute("UPDATE report_generation SET state='running' WHERE id=?",(retry_id,))
        db.execute('DELETE FROM report_readings WHERE recording_id=?',(rid,))
    sent.clear();writer_calls=0
    client.portal.call(client.app.state.generation.run,retry_id)
    reader_payload=next(p for p in sent if p['model']==READER_MODEL)
    assert json.loads(reader_payload['input'][0]['content'])['editorial_comment_requests']==[{'anchor_id':'action','text':original_text}]


def test_stale_and_foreign_refinement_rejected_before_paid_call(client,tmp_path):
    rid,body,_=draft(client,tmp_path); previous=save(client,rid,body)
    with client.app.state.store.db() as db: db.execute("UPDATE segments SET text='Changed' WHERE recording_id=?",(rid,))
    jid=queue(client,rid,previous_report_id=previous['id'])
    with pytest.raises(HTTPException) as exc: client.portal.call(client.app.state.generation.run,jid)
    assert exc.value.status_code==409
    with client.app.state.store.db() as db: db.execute('UPDATE report_generation SET request=? WHERE id=?',(json.dumps({'previous_report_id':'f'*32}),jid))
    with pytest.raises(HTTPException) as exc: client.portal.call(client.app.state.generation.run,jid)
    assert exc.value.status_code==404


def test_literal_assignment_correction_is_bounded_and_preserves_validation(client,tmp_path,monkeypatch):
    rid,body,_=draft(client,tmp_path); jid=queue(client,rid,visuals=False)
    def invalidate(report):
        report['items'][0]['owner']['text']='Alice (inferred owner)'
    sent=transport(monkeypatch,client,body,images=False,alter=invalidate)
    with pytest.raises(HTTPException) as exc: client.portal.call(client.app.state.generation.run,jid)
    assert exc.value.status_code==422 and len(sent)==4
    assert 'Correct the report' in sent[-1]['input'][-1]['content']
    assert len(sent[-1]['input'])==len(sent[-2]['input'])==3
    with client.app.state.store.db() as db:
        trace=json.loads(db.execute('SELECT trace FROM report_generation WHERE id=?',(jid,)).fetchone()[0])
    assert [entry['attempt'] for entry in trace if entry['tool']=='writer_validation']==[1,2,3]
    assert 'Alice' not in encode(trace)
    assert client.get(f'/api/recordings/{rid}/reports').json()['reports']==[]


@pytest.mark.parametrize('delay_ticks',[0,95])
def test_visual_request_reuses_real_worker_queue_and_inspects_registered_result(client,tmp_path,monkeypatch,delay_ticks):
    from test_visual_jobs import manifest
    from test_reports import JPEG
    from test_workflow import AUTH
    rid,body,_=draft(client,tmp_path); jid=queue(client,rid,visuals=True)
    g=client.app.state.generation; original_schedule=g.visual_actions['schedule']; original=httpx.AsyncClient; requests=[]
    import asyncio
    tasks=[];ticks=0;gate=asyncio.Event();native_sleep=asyncio.sleep
    if not delay_ticks:gate.set()
    async def tick(seconds):
        nonlocal ticks
        if seconds==1:
            ticks+=1
            if ticks>=delay_ticks:gate.set()
            await native_sleep(0)
        else:await native_sleep(seconds)
    monkeypatch.setattr(asyncio,'sleep',tick)
    async def publish():
        await gate.wait()
        with g.store.db() as db:
            trace=json.loads(db.execute('SELECT trace FROM report_generation WHERE id=?',(jid,)).fetchone()[0])
        assert trace[-1]['tool']=='request_visual' and trace[-1]['state']=='waiting'
        assert trace[-1]['visual_job_id'] and not trace[-1]['available']
        # Use the real ASGI worker routes while generation awaits its durable visual job.
        async with original(transport=httpx.ASGITransport(app=client.app),base_url='http://testserver') as worker:
            claim=(await worker.post('/api/worker/visual/claim',headers=AUTH)).json()
            headers={**AUTH,'X-Lease-Id':claim['lease_id']}
            assert (await worker.put(f'/api/worker/visual/{claim["id"]}/media',headers=headers,content=JPEG)).status_code==200
            m=manifest(JPEG);m.update(requested_start=0,requested_end=0,actual_start=0,actual_end=0)
            response=await worker.post(f'/api/worker/visual/{claim["id"]}/complete',headers=headers,json=m)
            assert response.status_code==200,response.text
    def schedule(rid,request,principal):
        job=original_schedule(rid,request,principal)
        tasks.append(asyncio.create_task(publish()))
        return job
    monkeypatch.setitem(g.visual_actions,'schedule',schedule)
    def respond(request):
        payload=json.loads(request.content);requests.append(payload)
        if payload['model']==READER_MODEL: return reading_response(payload)
        count=sum(p['model']==WRITER_MODEL for p in requests)
        if count==1: output=[{'type':'function_call','call_id':'read','name':'list_visuals','arguments':'{"offset":0}'}]
        elif count==2: output=[{'type':'function_call','call_id':'extract','name':'request_visual','arguments':'{"kind":"image","start":0,"end":0}'}]
        elif count==3:
            data=json.loads(payload['input'][-1]['output'])
            output=[{'type':'function_call','call_id':'inspect','name':'inspect_image','arguments':json.dumps({'image_id':data['image_id']})}]
        else:
            report=copy.deepcopy(body['report'])
            report['reference']=json.loads(payload['instructions'].split('\nCurrent reference: ')[1].split('\nScope: ')[0])
            image=json.loads(payload['input'][-1]['output'][0]['text'])
            report['citations'][1]['evidence_id']=image['id']
            output=[{'type':'message','role':'assistant','content':[{'type':'output_text','text':writer_output(report)}]}]
        return httpx.Response(200,json={'status':'completed','output':output,'usage':{'input_tokens':100,'output_tokens':100}})
    monkeypatch.setattr(httpx,'AsyncClient',lambda **kwargs: original(**kwargs,transport=httpx.MockTransport(respond)))
    client.portal.call(g.run,jid)
    jobs=client.get(f'/api/recordings/{rid}/report-generation').json()['jobs']
    assert jobs[0]['state']=='completed' and len(requests)==5
    assert ticks>=delay_ticks
    for task in tasks:
        assert task.done()
        task.result()
    with g.store.db() as db:
        trace=json.loads(db.execute('SELECT trace FROM report_generation WHERE id=?',(jid,)).fetchone()[0])
    assert trace[-1]['image']['sha256']==__import__('hashlib').sha256(JPEG).hexdigest()


def test_private_key_file_contract_and_rejected_file_types(client,tmp_path,monkeypatch):
    key=tmp_path/'api.env';key.write_text('OPENAI_API_KEY="synthetic-secret-file"\n');key.chmod(0o600)
    monkeypatch.setenv('RECORDINGS_OPENAI_KEY_FILE',str(key))
    engine=Generation(client.app,None,None,None)
    assert engine.key=='synthetic-secret-file'
    key.chmod(0o644)
    with pytest.raises(ValueError): Generation(client.app,None,None,None)
    key.chmod(0o600);link=tmp_path/'link';link.symlink_to(key)
    monkeypatch.setenv('RECORDINGS_OPENAI_KEY_FILE',str(link))
    with pytest.raises(ValueError): Generation(client.app,None,None,None)
    monkeypatch.setenv('RECORDINGS_OPENAI_KEY_FILE',str(key));key.write_text('x'*4097)
    with pytest.raises(ValueError): Generation(client.app,None,None,None)


def test_custom_request_requires_a_task_and_focus_is_separate(client,tmp_path,monkeypatch):
    rid,body,_=draft(client,tmp_path)
    base=f'/api/recordings/{rid}/report-generation'
    for instruction in ['', '   ']:
        response=client.post(base,json={'kind':'custom','instruction':instruction,'focus':'Deployment details'})
        assert response.status_code==422 and response.json()['detail']=='Describe what the custom report should do'
    assert client.get(base).json()['jobs']==[]
    guidance={'kind':'custom','instruction':'Write an implementation guide',
              'focus':'Which budget was approved? I thought it was USD 300.'}
    jid=queue(client,rid,**guidance)
    sent=transport(monkeypatch,client,body,images=False)
    client.portal.call(client.app.state.generation.run,jid)
    reader, writer = sent
    for call in (reader, writer):
        payload = json.loads(call['input'][0]['content'])
        assert payload['request'] == guidance['instruction']
        assert payload['focus'] == guidance['focus']
    assert not writer['tools']
    assert payload['evidence'][0]['offset'] == 0
    assert client.get(base).json()['jobs'][0]['state']=='completed'
    for request, expected in [(guidance, 1), ({**guidance, 'focus':'What were the final head counts?'}, 0), ({}, 0)]:
        assert client.post(base+'/estimate',json=request).json()['cached_batches'] == expected


def test_scope_expansion_preserves_requested_fractional_video_bounds(client,tmp_path):
    rid,_,_=draft(client,tmp_path)
    with client.app.state.store.db() as db:
        db.execute('UPDATE recordings SET duration=1.037 WHERE id=?',(rid,))
        db.execute('UPDATE segments SET start=.137,end=.9 WHERE recording_id=?',(rid,))
    response=client.post(f'/api/recordings/{rid}/report-generation',json={'start':.03,'end':1.037})
    assert response.status_code==202,response.text
    with client.app.state.store.db() as db:
        request=json.loads(db.execute('SELECT request FROM report_generation WHERE id=?',(response.json()['id'],)).fetchone()[0])
    assert request['start']==.03 and request['end']==1.037


def test_report_uses_current_names_for_reader_and_writer_without_changing_quotes(client,tmp_path,monkeypatch):
    from test_speaker_review import mutation
    rid,body,_=draft(client,tmp_path)
    base=f'/api/recordings/{rid}'
    text='Yo llevo el postre.'
    with client.app.state.store.db() as db:
        db.execute("UPDATE segments SET text=?,words='[]' WHERE recording_id=?",(text,rid))
    speaker=client.post(base+'/speakers',json={**mutation(client,rid),'label':'Luis'}).json()['id']
    assert client.post(base+'/speaker-overrides',json={**mutation(client,rid),'override':{
        'interval':{'start':0,'end':1},'speaker':speaker}}).is_success
    sent=transport(monkeypatch,client,body,images=False)
    report=body['report']
    report['items'][0]['owner']=None
    report['language']='es'
    for name in ['Luis','Lucía']:
        if name!='Luis':
            assert client.put(base+'/speakers/'+speaker,json={**mutation(client,rid),'label':name}).is_success
        report['reference']['versions']=client.get(base+'/evidence').json()['versions']
        report['items'][0]['text']=name+' lleva el postre.'
        estimate=client.post(base+'/report-generation/estimate',json={}).json()
        assert estimate['cached_batches']==0
        sent.clear()
        client.portal.call(client.app.state.generation.run,queue(client,rid))
        reader,writer=sent
        for payload,key in ((reader,'passages'),(writer,'evidence')):
            passage=json.loads(payload['input'][0]['content'])[key][0]
            assert passage['speaker_names']==[name] and passage['text']==text
            assert 'speaker_names' in payload['instructions'] and name not in payload['instructions']
        assert 'speaker-0' not in encode(sent)
        assert client.post(base+'/report-generation/estimate',json={}).json()['cached_batches']==1
    assert 'Luis' not in encode(sent)


def test_report_names_respect_manual_word_assignments_merges_and_unknown_ranges(client,tmp_path):
    from test_speaker_review import mutation
    rid,_,_=draft(client,tmp_path)
    base=f'/api/recordings/{rid}'
    with client.app.state.store.db() as db:
        words=[{'word':'Uno','start':0,'end':.4},{'word':' dos','start':.5,'end':1}]
        db.execute('UPDATE segments SET text=?,words=? WHERE recording_id=?',('Uno dos',json.dumps(words),rid))
        db.execute('UPDATE recordings SET duration=3 WHERE id=?',(rid,))
        for i in [1,2]:
            db.execute('INSERT INTO segments(id,recording_id,start,end,text,words) VALUES(?,?,?,?,?,?)',
                       (f'part-{i}',rid,i,i+1,'Sin palabras alineadas.','[]'))
    def source():
        with client.app.state.store.db() as db:
            return client.app.state.generation.source(db,rid,GenerateReport(end=2))[2]
    def assign(start,end,speaker):
        assert client.post(base+'/speaker-overrides',json={**mutation(client,rid),'override':{
            'interval':{'start':start,'end':end},'speaker':speaker}}).is_success
    ana,luis,other=[client.post(base+'/speakers',json={**mutation(client,rid),'label':name}).json()['id']
                    for name in ('Ana','Luis','Fuera del intervalo')]
    assign(0,2,ana)
    assign(.5,1,luis)
    assign(1.5,2,None)
    assign(2,3,other)
    assert [p['speaker_names'] for p in source()]==[['Ana','Luis'],['Ana',None]]
    assert client.post(base+'/speakers/merge',json={**mutation(client,rid),'source':ana,'destination':luis}).is_success
    assert [p['speaker_names'] for p in source()]==[['Luis'],['Luis',None]]
    assign(0,2,None)
    assert all('speaker_names' not in p for p in source())


def test_report_named_automatic_speaker_respects_edits_and_stale_diarization(client,tmp_path):
    from test_speaker_review import mutation
    rid,body,_=draft(client,tmp_path)
    base=f'/api/recordings/{rid}'
    ref=body['report']['reference']
    with client.app.state.store.db() as db:
        db.execute("INSERT INTO speaker_identities VALUES(?, 'speaker-0', '')",(rid,))
        db.execute("INSERT INTO diarization_results VALUES(?,?,?,?,?,?)",(rid,'job',ref['source_sha256'],
            ref['versions']['transcript'],'test',json.dumps([{'start':0,'end':1,'speaker':'speaker-0'}])))
        unnamed=client.app.state.generation.source(db,rid,GenerateReport())[2][0]
        assert unnamed['voice_id']=='speaker-0' and 'speaker_names' not in unnamed
    assert client.put(base+'/speakers/speaker-0',json={**mutation(client,rid),'label':'Ana'}).is_success
    with client.app.state.store.db() as db:
        named=client.app.state.generation.source(db,rid,GenerateReport())[2][0]
        assert named['speaker_names']==['Ana'] and 'voice_id' not in named
        db.execute('UPDATE diarization_results SET transcript_version=transcript_version+1 WHERE recording_id=?',(rid,))
        assert 'speaker_names' not in client.app.state.generation.source(db,rid,GenerateReport())[2][0]
    assert client.post(base+'/speaker-overrides',json={**mutation(client,rid),'override':{
        'interval':{'start':0,'end':1},'speaker':'speaker-0'}}).is_success
    with client.app.state.store.db() as db:
        assert client.app.state.generation.source(db,rid,GenerateReport())[2][0]['speaker_names']==['Ana']


def test_writer_receives_corrections_and_unselected_passages(client,tmp_path,monkeypatch):
    rid,body,_=draft(client,tmp_path)
    correction='Corrección: se aprobaron 8 500 soles por trimestre.'
    agreement='Lucía enviará el contrato el viernes.'
    with client.app.state.store.db() as db:
        db.execute('UPDATE segments SET text=text || ? WHERE recording_id=?',(' Contexto.'*300+correction,rid))
        db.execute('UPDATE recordings SET duration=6 WHERE id=?',(rid,))
        for i in range(1,6):
            db.execute('INSERT INTO segments(id,recording_id,start,end,text,words) VALUES(?,?,?,?,?,?)',
                       (f'part-{i}',rid,i,i+1,agreement if i==5 else 'Una propuesta.', '[]'))
        body['report']['reference']=client.app.state.generation.source(db,rid,GenerateReport())[0].model_dump()
    body['report']['scope']['end']=6
    jid=queue(client,rid,kind='report',start=.3,end=5.7)
    sent=transport(monkeypatch,client,body,images=False)
    client.portal.call(client.app.state.generation.run,jid)
    reader,writer=sent
    context=json.loads(writer['input'][0]['content'])
    assert context['scope']=={'start':0,'end':6}
    assert context['evidence_complete'] and len(context['evidence'])==6
    assert correction not in encode(context['transcript_notes'])
    assert 'p5' not in encode(context['transcript_notes'])
    assert context['evidence'][0]['text'].endswith(correction)
    assert context['evidence'][5]['text']==agreement
    assert not writer['tools']


def test_compact_report_evidence_keeps_names_aligned_across_unnamed_rows():
    from argon_recordings.report_reading import evidence_columns
    passages=[{'id':f'p{i}','start':i,'end':i+1,'text':'De acuerdo.'} for i in range(1100)]
    passages[1001]['speaker_names']=['Lucía']
    evidence,complete=writer_evidence(passages,[],{})
    assert complete and isinstance(evidence[0],list)
    columns=evidence_columns(passages)
    assert dict(zip(columns,evidence[1001],strict=True))==passages[1001]
    assert dict(zip(columns,evidence[1000],strict=True))['speaker_names'] is None


def test_repeated_reader_note_does_not_crowd_out_a_different_request():
    from argon_recordings.report_reading import ReadingNote, distinct_notes
    repeated=[ReadingNote(text='Check access.',segment_ids=[f'p{i}']) for i in range(8)]
    constraint=ReadingNote(text='Check access only during the first 15 minutes.',segment_ids=['p9'])
    notes=distinct_notes([*repeated,constraint])
    assert len(notes)==2 and notes[1]==constraint
    assert notes[0].segment_ids==['p0','p1','p6','p7']


def test_fragmented_review_preserves_every_turn_and_its_citation_without_paging(client,tmp_path,monkeypatch):
    rid,body,_=draft(client,tmp_path)
    with client.app.state.store.db() as db:
        db.execute('UPDATE recordings SET duration=3600 WHERE id=?',(rid,))
        for i in range(1,1079):
            text='A discussion about several proposed changes.'
            if i==710:
                text='Import exactly four digits, including leading zeroes.'
            db.execute('INSERT INTO segments(id,recording_id,start,end,text,words) VALUES(?,?,?,?,?,?)',
                       (f'{i:032x}',rid,i*3+.01,i*3+1.57,text,'[]'))
        ref,_,source=client.app.state.generation.source(db,rid,GenerateReport())
    body['report']['reference']=ref.model_dump()
    body['report']['scope']['end']=3600
    jid=queue(client,rid,kind='actions')
    sent=transport(monkeypatch,client,body,images=False)
    client.portal.call(client.app.state.generation.run,jid)
    writer,=[p for p in sent if p['model']==WRITER_MODEL]
    context=json.loads(writer['input'][0]['content'])
    assert context['evidence_complete'] and not writer['tools']
    assert 'leading zeroes' not in encode(context['transcript_notes'])
    assert [dict(zip(context['evidence_columns'],row)) for row in context['evidence']]==[dict(p,id=f'p{i}') for i,p in enumerate(source)]
    assert len(encode(context['evidence']).encode())<=128*1024
    old=[[s['id'],s['start'],s['end'],s['text']] for s in source]
    assert len(encode(context['evidence'])) < .8*len(encode(old))


def test_writer_resolves_only_visible_sources_and_rejects_name_alone(client,tmp_path):
    from argon_recordings.report_generation import WriterReport
    from argon_recordings.report_contract import ContractError,Segment
    rid,body,_=draft(client,tmp_path)
    report=body['report']
    report['citations']=report['citations'][:1]
    report['items'][0]['citation_ids']=['speech']
    raw=writer_output(report)
    writer=WriterReport.model_validate_json(raw)
    with pytest.raises(ContractError,match='Unknown passage'):
        writer.expand({}, {})
    sid=report['citations'][0]['evidence_id']
    source={'p0':Segment(id=sid,start=0,end=1,text='Alice: I will send the patch by Friday.')}
    assert writer.expand(source,{}).model_dump()==Report.model_validate(report).model_dump()
    writer.items[0].owner.quote='Alice'
    with pytest.raises(ContractError,match='name alone'):
        writer.expand(source,{})


def test_estimate_accounts_for_tools_edits_and_repair_rounds(client,tmp_path):
    rid,body,_=draft(client,tmp_path)
    previous=save(client,rid,body)
    def estimate(**kwargs):
        response=client.post(f'/api/recordings/{rid}/report-generation/estimate',json={'kind':'report',**kwargs})
        assert response.status_code==200,response.text
        result=response.json()
        assert 0<result['low_usd']<result['estimated_cost_usd']<result['high_usd']
        return result
    base=estimate()
    visual=estimate(visuals=True)
    edit=estimate(visuals=True,previous_report_id=previous['id'])
    assert base['estimated_cost_usd']<visual['estimated_cost_usd']<edit['estimated_cost_usd']
    assert visual['high_usd']>3*base['low_usd']


def test_long_source_page_is_citable_with_canonical_id_and_time(client,tmp_path,monkeypatch):
    rid,body,_=draft(client,tmp_path)
    with client.app.state.store.db() as db:
        db.execute('UPDATE recordings SET duration=201 WHERE id=?',(rid,))
        for i in range(1,201):
            db.execute('INSERT INTO segments(id,recording_id,start,end,text,words) VALUES(?,?,?,?,?,?)',
                       (f'canonical-{i}',rid,i,i+1,'General discussion. '*42,'[]'))
    from test_speaker_review import mutation
    base=f'/api/recordings/{rid}'
    speaker=client.post(base+'/speakers',json={**mutation(client,rid),'label':'Ana'}).json()['id']
    assert client.post(base+'/speaker-overrides',json={**mutation(client,rid),'override':{
        'interval':{'start':0,'end':201},'speaker':speaker}}).is_success
    with client.app.state.store.db() as db:
        ref,_,_=client.app.state.generation.source(db,rid,GenerateReport())
    jid=queue(client,rid)
    original=httpx.AsyncClient
    requested=[]
    def respond(request):
        payload=json.loads(request.content)
        if payload['model']==READER_MODEL: return reading_response(payload)
        context=json.loads(payload['input'][0]['content'])
        assert not context['evidence_complete']
        assert all(p['speaker_names']==['Ana'] for p in context['evidence'])
        if not requested:
            visible={s['offset'] for s in context['evidence']}
            requested.append(next(i for i in range(1,201) if i not in visible))
            output=[{'type':'function_call','call_id':'read','name':'read_transcript','arguments':encode({'offset':requested[0]})}]
        else:
            row=json.loads(payload['input'][-1]['output'])['items'][0]
            assert row['id']==f'p{requested[0]}' and row['speaker_names']==['Ana']
            value={'reference':ref.model_dump(),'scope':context['scope'],'language':'en','coverage':'complete',
                   'citations':[{'id':'example','evidence_id':row['id']}],
                   'items':[{'id':'result','kind':'summary','basis':'explicit','text':row['text'],'citation_ids':['example']}]}
            output=[{'type':'message','content':[{'type':'output_text','text':encode(value)}]}]
        return httpx.Response(200,json={'status':'completed','output':output,'usage':{'input_tokens':100,'output_tokens':80}})
    monkeypatch.setattr(httpx,'AsyncClient',lambda **kw: original(**kw,transport=httpx.MockTransport(respond)))
    client.portal.call(client.app.state.generation.run,jid)
    with client.app.state.store.db() as db:
        row=db.execute('SELECT trace,payload FROM report_generation g JOIN reports p ON g.report_id=p.id WHERE g.id=?',(jid,)).fetchone()
    offset=requested[0]
    assert json.loads(row['trace'])[-1]['segment_ids'][0]==f'canonical-{offset}'
    assert json.loads(row['payload'])['citations']==[{'id':'example','kind':'transcript','evidence_id':f'canonical-{offset}',
                                                     'interval':{'start':offset,'end':offset+1}}]


def test_writer_samples_literal_excerpts_from_long_passage_including_late_correction():
    text='Revisión del proyecto. '*4500+'Corrijo: el presupuesto es de 8 500 soles.'+' Revisión del proyecto.'*4500+' Se suspende la entrega.'
    passages=[{'id':'long','text':text,'start':0,'end':3600}]
    evidence,complete=writer_evidence(passages,[],{'focus':'presupuesto'})
    assert not complete and len(encode(evidence).encode())<=EVIDENCE_BYTES
    assert '8 500 soles' in encode(evidence)
    assert evidence[-1]['text'].endswith('Se suspende la entrega.')
    for item in evidence:
        assert item['offset']==0 and item['truncated']
        assert item['text']==text[item['char_start']:item['char_start']+900]


def test_long_review_retains_client_exceptions_missing_inputs_and_delivery_channel():
    turns=[{'id':f'p{i}','start':i,'end':i+1,'text':'Seguimiento 12. '*45} for i in range(360)]
    cases={57:'Para este cliente la fecha es opcional.',
           149:'Si falta el nombre, editarlo en la ficha antes de guardar.',
           293:'Enviar el acceso por separado y evitar el enlace público.'}
    for i,text in cases.items():
        turns[i]['text']=text
    selected,complete=writer_evidence(turns,[],{})
    assert not complete
    literal={p['offset']:p['text'] for p in selected}
    assert all(literal.get(i)==text for i,text in cases.items())
    assert len(encode(selected).encode())<=EVIDENCE_BYTES


def test_hour_long_reading_is_batched_cached_and_never_pages_with_the_writer(client,tmp_path,monkeypatch):
    from argon_recordings.report_reading import price
    rid,body,_=draft(client,tmp_path)
    with client.app.state.store.db() as db:
        db.execute('UPDATE recordings SET duration=3600 WHERE id=?',(rid,))
        for index in range(1,1200):
            db.execute('INSERT INTO segments(id,recording_id,start,end,text,words) VALUES(?,?,?,?,?,?)',
                       (f'source-{index}',rid,index*3,index*3+1,'Synthetic meeting context about decisions and follow-up actions. '*8,'[]'))
    body['report']['scope']['end']=3600
    # Source checksum remains unchanged, transcript revision is computed from all passages.
    with client.app.state.store.db() as db:
        body['report']['reference']=client.app.state.generation.source(db,rid,GenerateReport())[0].model_dump()
    jid=queue(client,rid,visuals=False)
    sent=transport(monkeypatch,client,body,images=False)
    client.portal.call(client.app.state.generation.run,jid)
    readers=[p for p in sent if p['model']==READER_MODEL]
    writers=[p for p in sent if p['model']==WRITER_MODEL]
    observed=[s['start'] for p in readers for s in json.loads(p['input'][0]['content']).get('passages',[])]
    assert len(readers)>12 and len(writers)==1
    assert [tool['name'] for tool in writers[0]['tools']]==['read_transcript']
    context=json.loads(writers[0]['input'][0]['content'])
    assert not context['evidence_complete']
    assert all(note['offsets']==[int(sid[1:]) for sid in note['segment_ids']]
               for note in context['transcript_notes'])
    assert len(encode(context['evidence']).encode())<=EVIDENCE_BYTES
    assert {s['offset']//100 for s in context['evidence']}==set(range(12))
    assert len(observed)==1200 and len(set(observed))==1200
    assert all(len(json.dumps(p['input']).encode())<35000 for p in readers)
    state=client.get(f'/api/recordings/{rid}/report-generation').json()
    assert state['jobs'][0]['state']=='completed'
    assert state['jobs'][0]['estimated_cost_usd']==pytest.approx(len(readers)*price(READER_MODEL,100,80)+price(WRITER_MODEL,100,80))
    cached_estimate=client.post(f'/api/recordings/{rid}/report-generation/estimate',json={}).json()
    assert cached_estimate['cached_batches']==sum('passages' in json.loads(p['input'][0]['content']) for p in readers)
    next_job=queue(client,rid,visuals=False)
    sent.clear()
    client.portal.call(client.app.state.generation.run,next_job)
    assert [p['model'] for p in sent]==[WRITER_MODEL]
    with client.app.state.store.db() as db: db.execute("UPDATE segments SET text='Changed source content' WHERE recording_id=? AND start=0",(rid,))
    refreshed=client.post(f'/api/recordings/{rid}/report-generation/estimate',json={}).json()
    assert refreshed['cached_batches']==0


def test_reader_cannot_invent_canonical_source_ids(client,tmp_path,monkeypatch):
    rid,_,_=draft(client,tmp_path);jid=queue(client,rid)
    original=httpx.AsyncClient
    def respond(request):
        response=reading_response(json.loads(request.content));data=response.json()
        value=json.loads(data['output'][0]['content'][0]['text']);value['notes'][0]['segment_ids']=['unknown-source']
        data['output'][0]['content'][0]['text']=json.dumps(value)
        return httpx.Response(200,json=data)
    monkeypatch.setattr(httpx,'AsyncClient',lambda **kwargs: original(**kwargs,transport=httpx.MockTransport(respond)))
    with pytest.raises(HTTPException) as error:client.portal.call(client.app.state.generation.run,jid)
    assert 'valid transcript references' in error.value.detail
    with client.app.state.store.db() as db:assert not db.execute('SELECT 1 FROM report_readings').fetchone()


def test_optional_tool_rounds_finalize_instead_of_failing_on_step_limit(client,tmp_path,monkeypatch):
    from argon_recordings.report_generation import VISUAL_ROUNDS
    rid,body,_=draft(client,tmp_path);jid=queue(client,rid,visuals=True)
    original=httpx.AsyncClient;sent=[]
    def respond(request):
        payload=json.loads(request.content);sent.append(payload)
        if payload['model']==READER_MODEL:return reading_response(payload)
        if payload['tools']:
            output=[{'type':'function_call','call_id':f'read-{len(sent)}','name':'list_visuals','arguments':'{"offset":0}'}]
        else:
            report=copy.deepcopy(body['report']);report['citations']=report['citations'][:1]
            report['items'][0]['citation_ids']=['speech']
            output=[{'type':'message','role':'assistant','content':[{'type':'output_text','text':writer_output(report)}]}]
        return httpx.Response(200,json={'status':'completed','output':output,'usage':{'input_tokens':100,'output_tokens':100}})
    monkeypatch.setattr(httpx,'AsyncClient',lambda **kwargs: original(**kwargs,transport=httpx.MockTransport(respond)))
    client.portal.call(client.app.state.generation.run,jid)
    assert len(sent)==VISUAL_ROUNDS+2 and sent[-1]['tools']==[]
    assert client.get(f'/api/recordings/{rid}/report-generation').json()['jobs'][0]['state']=='completed'


@pytest.mark.parametrize('limited_model',[READER_MODEL,WRITER_MODEL])
def test_known_output_token_exhaustion_expands_once_and_preserves_usage(client,tmp_path,monkeypatch,limited_model):
    rid,body,_=draft(client,tmp_path);jid=queue(client,rid,visuals=False)
    sent=transport(monkeypatch,client,body,images=False)
    transport_factory=httpx.AsyncClient;limited=[]
    # Wrap only the synthetic upstream handler, keeping real HTTPX behavior.
    # The original fixture factory already contains the real successful handler.
    def factory(**kwargs):
        http=transport_factory(**kwargs)
        handler=http._transport.handler
        def respond(request):
            payload=json.loads(request.content)
            if payload['model']==limited_model and not limited:
                limited.append(payload)
                return httpx.Response(200,json={'status':'incomplete','incomplete_details':{'reason':'max_output_tokens'},'output':[],
                                               'usage':{'input_tokens':100,'output_tokens':200}})
            return handler(request)
        http._transport=httpx.MockTransport(respond)
        return http
    monkeypatch.setattr(httpx,'AsyncClient',factory)
    client.portal.call(client.app.state.generation.run,jid)
    retried=next(p for p in sent if p['model']==limited_model)
    assert retried['max_output_tokens']==limited[0]['max_output_tokens']*2
    job=client.get(f'/api/recordings/{rid}/report-generation').json()['jobs'][0]
    assert job['state']=='completed' and job['input_tokens']==300
    with client.app.state.store.db() as db:
        assert db.execute("SELECT count(*) FROM ai_call_costs WHERE reason='max_output_tokens'").fetchone()[0]==1


def test_unrecoverable_incomplete_response_is_not_replayed(client,tmp_path,monkeypatch):
    rid,_,_=draft(client,tmp_path);jid=queue(client,rid)
    original=httpx.AsyncClient;calls=[]
    def respond(request):
        calls.append(True)
        return httpx.Response(200,json={'status':'incomplete','incomplete_details':{'reason':'content_filter'},'output':[],
                                       'usage':{'input_tokens':100,'output_tokens':100}})
    monkeypatch.setattr(httpx,'AsyncClient',lambda **kwargs:original(**kwargs,transport=httpx.MockTransport(respond)))
    with pytest.raises(HTTPException) as error:client.portal.call(client.app.state.generation.run,jid)
    assert len(calls)==1 and 'content filtering' in error.value.detail


def test_invalid_short_reader_reference_is_corrected_before_caching(client,tmp_path,monkeypatch):
    rid,body,_=draft(client,tmp_path);jid=queue(client,rid,visuals=False)
    sent=transport(monkeypatch,client,body,images=False);factory=httpx.AsyncClient;attempts=[]
    def corrected(**kwargs):
        http=factory(**kwargs);handler=http._transport.handler
        def respond(request):
            payload=json.loads(request.content)
            if payload['model']==READER_MODEL and not attempts:
                attempts.append(True)
                return httpx.Response(200,json={'status':'completed','output':[{'type':'message','content':[{'type':'output_text','text':json.dumps({'notes':[{'text':'Source summary','segment_ids':['invented']}]})}]}],
                                               'usage':{'input_tokens':100,'output_tokens':80}})
            return handler(request)
        http._transport=httpx.MockTransport(respond);return http
    monkeypatch.setattr(httpx,'AsyncClient',corrected)
    client.portal.call(client.app.state.generation.run,jid)
    with client.app.state.store.db() as db:
        cached=json.loads(db.execute('SELECT notes FROM report_readings').fetchone()[0])
        expected={r[0] for r in db.execute('SELECT id FROM segments WHERE recording_id=?',(rid,))}
    assert set(cached['notes'][0]['segment_ids'])<=expected
    assert 'invented' not in json.dumps(cached)
    assert client.get(f'/api/recordings/{rid}/report-generation').json()['jobs'][0]['state']=='completed'


def test_reader_schema_constrains_transcript_and_consolidated_source_ids(client,tmp_path,monkeypatch):
    rid,body,_=draft(client,tmp_path);jid=queue(client,rid,visuals=False)
    sent=transport(monkeypatch,client,body,images=False)
    g=client.app.state.generation
    client.portal.call(g.run,jid)
    payload=next(p for p in sent if p['model']==READER_MODEL)
    allowed=payload['text']['format']['schema']['$defs']['ReadingNote']['properties']['segment_ids']['items']['enum']
    assert allowed==['p0']
    assert payload['text']['format']['schema']['$defs']['ReadingNote']['properties']['text']['pattern']==r'^[\s\S]{1,600}$'
    with g.store.db() as db:
        row=db.execute('SELECT * FROM report_generation WHERE id=?',(jid,)).fetchone()
        reference=json.loads(row['reference'])
    other=queue(client,rid,visuals=False)
    async def consolidate():
        async with httpx.AsyncClient() as http:
            return await g.read_batch(http,other,reference,GenerateReport(),[{'text':'Decision summary','segment_ids':['canonical-a','canonical-b']}],rid,consolidate=True)
    result=client.portal.call(consolidate)
    last=sent[-1]
    assert last['text']['format']['schema']['$defs']['ReadingNote']['properties']['segment_ids']['items']['enum']==['p0','p1']
    assert result[0].segment_ids==['canonical-a','canonical-b']


def test_reading_validation_reports_format_errors_without_recording_private_text(client,tmp_path,monkeypatch):
    rid,_,_=draft(client,tmp_path);jid=queue(client,rid)
    original=httpx.AsyncClient
    secret_text='synthetic transcript content must never enter the diagnostic trace'
    def respond(request):
        value={'notes':[{'text':secret_text*20,'segment_ids':['p0']}],secret_text:'unexpected field'}
        return httpx.Response(200,json={'status':'completed','output':[{'type':'message','content':[{'type':'output_text','text':json.dumps(value)}]}],
                                       'usage':{'input_tokens':100,'output_tokens':100}})
    monkeypatch.setattr(httpx,'AsyncClient',lambda **kwargs:original(**kwargs,transport=httpx.MockTransport(respond)))
    with pytest.raises(HTTPException) as error:client.portal.call(client.app.state.generation.run,jid)
    assert 'required format' in error.value.detail and 'string_too_long' in error.value.detail
    with client.app.state.store.db() as db:trace=db.execute('SELECT trace FROM report_generation WHERE id=?',(jid,)).fetchone()[0]
    assert secret_text not in trace and 'string_too_long' in trace


def test_writer_widget_schema_preserves_required_title_property():
    from argon_recordings.report_contract import Report
    schema=strict_schema(Report.model_json_schema())
    block=schema['$defs']['ReportBlock']
    assert 'title' in block['properties'] and 'title' in block['required']
    assert 'title' not in block  # Schema annotations are still removed.


def test_interruption_retains_phase_and_accurate_uncertain_warning(client,tmp_path,monkeypatch):
    import time
    rid,body,_=draft(client,tmp_path);jid=queue(client,rid)
    g=client.app.state.generation
    with g.store.db() as db:
        db.execute("UPDATE report_generation SET stage='Screenshot: worker offline' WHERE id=?",(jid,))
        g.interrupt(db,jid)
    with g.store.db() as db:
        row=db.execute('SELECT * FROM report_generation WHERE id=?',(jid,)).fetchone()
        assert row['state']=='failed' and row['stage']=='Interrupted'
        assert 'worker offline' in row['error'] and 'uncertain API' not in row['error']
    jid2=queue(client,rid)
    with g.store.db() as db:
        db.execute('INSERT INTO ai_call_costs VALUES(?,?,?,?,?,?,NULL,?)',('e'*32,jid2,g.period(),WRITER_MODEL,.02,'pending',time.time()))
        db.execute('UPDATE report_generation SET cost=.02 WHERE id=?',(jid2,))
        g.interrupt(db,jid2)
    with g.store.db() as db:
        row=db.execute('SELECT error,cost FROM report_generation WHERE id=?',(jid2,)).fetchone()
        assert 'uncertain API' in row['error'] and row['cost']==.02
        assert db.execute('SELECT status FROM ai_call_costs WHERE job_id=?',(jid2,)).fetchone()[0]=='uncertain'


def test_retry_uses_saved_parameters_and_preserves_failed_attempt(client,tmp_path):
    rid,body,_=draft(client,tmp_path)
    previous=save(client,rid,body)
    jid=queue(client,rid,kind='custom',instruction='Write a delivery guide.',focus='Mobile layouts.',
              language='es-PE',visuals=True,start=0,end=1,previous_report_id=previous['id'])
    store=client.app.state.store
    with store.db() as db:
        db.execute("UPDATE report_generation SET state='failed',stage='Interrupted',error='Interrupted while seeking',cost=.013,input_tokens=100,output_tokens=50,reserved=0 WHERE id=?",(jid,))
        original=dict(db.execute('SELECT * FROM report_generation WHERE id=?',(jid,)).fetchone())
        db.execute("INSERT INTO report_readings VALUES('retained',?,'[]',0)",(rid,))
    base=f'/api/recordings/{rid}/report-generation'
    response=client.post(f'{base}/{jid}/retry',json={'kind':'summary','language':'en'})
    assert response.status_code==202,response.text
    retry=response.json()
    assert retry['id']!=jid and retry['state']=='queued' and retry['estimated_cost_usd']==0
    with store.db() as db:
        new=dict(db.execute('SELECT * FROM report_generation WHERE id=?',(retry['id'],)).fetchone())
        assert new['request']==original['request']
        assert dict(db.execute('SELECT * FROM report_generation WHERE id=?',(jid,)).fetchone())==original
        assert db.execute("SELECT 1 FROM report_readings WHERE cache_key='retained'").fetchone()
    assert client.post(f'{base}/{jid}/retry').status_code==409
    assert len(client.get(base).json()['jobs'])==2
    assert client.post(f'/api/recordings/{"0"*32}/report-generation/{jid}/retry').status_code==404


@pytest.mark.parametrize('state',['queued','running','completed','cancelled'])
def test_retry_rejects_unfailed_attempts(client,tmp_path,state):
    rid,_,_=draft(client,tmp_path);jid=queue(client,rid)
    with client.app.state.store.db() as db:db.execute('UPDATE report_generation SET state=? WHERE id=?',(state,jid))
    response=client.post(f'/api/recordings/{rid}/report-generation/{jid}/retry')
    assert response.status_code==409
    assert len(client.get(f'/api/recordings/{rid}/report-generation').json()['jobs'])==1


def test_retry_rechecks_current_configuration_and_source(client,tmp_path):
    rid,_,_=draft(client,tmp_path);jid=queue(client,rid)
    g=client.app.state.generation
    with g.store.db() as db:db.execute("UPDATE report_generation SET state='failed',reserved=0 WHERE id=?",(jid,))
    endpoint=f'/api/recordings/{rid}/report-generation/{jid}/retry'
    g.key=''
    assert client.post(endpoint).status_code==503
    g.key='synthetic-test-only'
    with g.store.db() as db:db.execute('UPDATE recordings SET duration=.5 WHERE id=?',(rid,))
    assert client.post(endpoint).status_code==422
    with g.store.db() as db:db.execute("UPDATE report_generation SET request='{} invalid' WHERE id=?",(jid,))
    response=client.post(endpoint)
    assert response.status_code==422 and 'Saved settings' in response.json()['detail']


@pytest.mark.parametrize('requested,output', [(None, 'es'), ('auto', 'es'), ('en', 'en')])
def test_summary_follows_transcript_unless_overridden(client,tmp_path,monkeypatch,requested,output):
    rid,body,_=draft(client,tmp_path)
    with client.app.state.store.db() as db:
        db.execute("UPDATE recordings SET language='auto' WHERE id=?", (rid,))
        db.execute("UPDATE segments SET text='Vamos a enviar el informe el viernes.' WHERE recording_id=?", (rid,))
    body['report']['reference']['versions']=client.get(f'/api/recordings/{rid}/evidence').json()['versions']
    body['report']['language']=output
    body['report']['items'][0].update(owner=None,text='Enviar el informe.' if output=='es' else 'Send the report.')
    jid=queue(client,rid,**({'language':requested} if requested else {}))
    sent=transport(monkeypatch,client,body,images=False)
    client.portal.call(client.app.state.generation.run,jid)
    assert [p['model'] for p in sent]==[READER_MODEL,WRITER_MODEL]
    for payload in sent:
        assert json.loads(payload['input'][0]['content'])['language']==(requested or 'auto')
        assert ('predominant language' in payload['instructions']) == (output=='es')
    report=client.get(f'/api/recordings/{rid}/reports').json()['reports'][0]
    assert report['title']==('Resumen' if output=='es' else 'Summary')


def test_partial_apply_and_adjust_pending_proposal(client,tmp_path,monkeypatch):
    rid,body,_=draft(client,tmp_path)
    report=body['report']
    report.update(template_version='argon-summary-v3',
        blocks=[{'id':'tasks','kind':'actions','title':'Tasks','item_ids':['action','other']}])
    report['items'].append(dict(report['items'][0],id='other',text='Check the build.'))
    saved=save(client,rid,body)
    root=f'/api/recordings/{rid}/reports/{saved["id"]}'
    options=dict(kind='custom',instruction='Edit both tasks',update_existing=True,
                 previous_report_id=saved['id'],base_revision=saved['revision'])
    jid=queue(client,rid,**options)
    report['items'][0]['text']='Ship patch'
    report['items'][1]['text']='Verify build'
    report['items'][1]['citation_ids']=['speech']
    report['blocks'][0]['title']='Assignments'
    sent=transport(monkeypatch,client,body)
    client.portal.call(client.app.state.generation.run,jid)
    path=root+'/proposals/'+jid
    changes=client.get(path).json()['changes']
    assert {c['id'] for c in changes}=={'title:tasks','item:action','item:other','media:other'}
    selection={'expected_revision':saved['revision'],'change_ids':['item:action','title:tasks']}
    for bad in ([], ['bad'], ['item:action']*2):
        assert client.post(path+'/apply',json=dict(selection,change_ids=bad)).status_code in {409,422}
    applied=client.post(path+'/apply',json=selection)
    assert applied.is_success,applied.text
    detail=client.get(root).json()
    assert detail['content_version']==2
    assert [i['text'] for i in detail['report']['items']]==['Ship patch','Check the build.']
    assert detail['report']['blocks'][0]['title']=='Assignments'
    assert client.post(path+'/apply',json=selection).status_code==409
    remaining=client.get(path).json()
    assert remaining['state']=='pending'
    assert {c['id'] for c in remaining['changes']}=={'item:other','media:other'}
    options.update(instruction='Clarify build',base_revision=detail['revision'],prior_proposal_id=jid)
    assert client.post(f'/api/recordings/{rid}/report-generation/estimate',json=dict(options,prior_proposal_id='f'*32)).status_code==409
    adjusted=queue(client,rid,**options)
    report['items'][1]['text']='Verify the final build'
    client.portal.call(client.app.state.generation.run,adjusted)
    writer=[p for p in sent if p['model']==WRITER_MODEL][-1]
    content=writer['input'][0]['content']
    context=json.loads(content[0]['text'] if isinstance(content,list) else content)
    assert context['refining_proposal'] and context['previous_request']=='Edit both tasks'
    assert context['previous_report']['items'][1]['text']=='Verify build'
    assert client.get(path).json()['state']=='discarded'
    assert client.get(root).json()['content_version']==2
    new=root+'/proposals/'+adjusted
    result=client.post(new+'/apply',json=dict(expected_revision=detail['revision'],change_ids=['item:other']))
    assert result.is_success,result.text
    assert result.json()['report']['items'][1]['citation_ids']==['speech','screen']
    assert [c['id'] for c in client.get(new).json()['changes']]==['media:other']
    assert client.post(new+'/discard').is_success
    assert client.get(root).json()['report']['items'][1]['text']=='Verify the final build'
    assert client.get(root+'/versions/2').json()['report']['items'][1]['text']=='Check the build.'


def test_discard_during_adjustment_does_not_publish_replacement(client,tmp_path,monkeypatch):
    rid,body,_=draft(client,tmp_path)
    original=save(client,rid,body)
    opts=dict(previous_report_id=original['id'],update_existing=True,base_revision=original['revision'])
    jid=queue(client,rid,**opts)
    sent=transport(monkeypatch,client,body)
    client.portal.call(client.app.state.generation.run,jid)
    count=len(sent)
    path=f'/api/recordings/{rid}/reports/{original["id"]}/proposals'
    adjusted=queue(client,rid,**opts,prior_proposal_id=jid)
    assert client.post(path+'/'+jid+'/discard').is_success
    with pytest.raises(HTTPException) as error:
        client.portal.call(client.app.state.generation.run,adjusted)
    assert error.value.status_code==409 and len(sent)==count
    assert [p['state'] for p in client.get(path).json()['proposals']]==['discarded']


def test_partial_merge_preserves_aliased_sources_and_linked_sections(client,tmp_path):
    from argon_recordings.report_changes import apply_selection, changes, harmonize
    _, body, _ = draft(client,tmp_path)
    old=Report.model_validate(body['report'])
    old.template_version='argon-summary-v3'
    old.items.append(old.items[0].model_copy(update={'id':'b','text':'Another task'}))
    changed=old.model_copy(deep=True)
    changed.citations[0].evidence_id='different-source'
    changed.items[0].text='Change the first item'
    changed.items[1].text='Change the second item'
    result,complete=apply_selection(old,changed,['item:action'])
    assert not complete and result.items[1].text=='Another task'
    refs={c.id:c.evidence_id for c in result.citations}
    assert refs[result.items[0].owner.citation_ids[0]]=='different-source'
    assert refs[result.items[1].owner.citation_ids[0]]==old.citations[0].evidence_id
    assert [c.id for c in changes(result,harmonize(result,changed))]==['item:b']
    from argon_recordings.report_contract import ReportBlock
    old.blocks=[ReportBlock(id='one',kind='actions',title='One',item_ids=['action','b'])]
    changed.blocks=[ReportBlock(id='one',kind='actions',title='One',item_ids=['action']),
                    ReportBlock(id='two',kind='actions',title='Two',item_ids=['b'])]
    groups=changes(old,harmonize(old,changed))
    assert groups[0].block_ids==['one','two'] and groups[0].item_ids==['b']
    assert groups[1].id=='item:action'
    moved,_=apply_selection(old,changed,[groups[0].id])
    assert moved.blocks==changed.blocks and moved.items[0]==old.items[0]
