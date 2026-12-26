"""Report permissions, immutable snapshots and offline export integrity."""
import hashlib
import asyncio
import io
import json
from pathlib import PurePosixPath
import zipfile

import pytest

from test_workflow import client
from test_visual_jobs import setup
from test_accounts import team,login,invited


JPEG=b'\xff\xd8\xffdisposable-report-image'


def test_export_disconnect_releases_resources_even_when_send_fails():
    from argon_recordings.reports import ExportResponse
    from starlette.requests import ClientDisconnect
    released=[]
    async def exercise():
        async def chunks(): yield b'export chunk'
        async def receive(): return {'type':'http.disconnect'}
        async def send(message):
            if message['type']=='http.response.body': raise OSError('synthetic disconnect')
        response=ExportResponse(chunks(),cleanup=lambda:released.append(True))
        with pytest.raises(ClientDisconnect):
            await response({'type':'http','asgi':{'spec_version':'2.4'}},receive,send)
    asyncio.run(exercise())
    assert released==[True]


def draft(client,tmp_path):
    rid,_=setup(client)
    store=client.app.state.store
    image=tmp_path/'private-file.jpg';image.write_bytes(JPEG)
    with store.db() as db:
        db.execute("UPDATE artifacts SET path=? WHERE recording_id=? AND name='frame-0000.jpg'",(str(image),rid))
        sid=db.execute('SELECT id FROM segments WHERE recording_id=?',(rid,)).fetchone()[0]
        db.execute('UPDATE segments SET text=? WHERE id=?',('Alice: I will send the patch by Friday. <script>window.pwned=1</script>',sid))
    state=client.get(f'/api/recordings/{rid}/evidence').json()
    body={'expected_revision':0,'title':'../<img src="https://evil.invalid" onerror="window.pwned=1">',
          'generator':{'name':'Fixture <script>window.pwned=1</script>','version':'1.0','model':'fixture'},
          'report':{'template_version':'argon-summary-v1','reference':{
              'recording_id':rid,'source_sha256':state['source_sha256'],'interval':{'start':0,'end':1},'versions':state['versions']},
              'scope':{'start':0,'end':1},'language':'en','coverage':'complete','limitations':[],
              'citations':[{'id':'speech','kind':'transcript','evidence_id':sid,'interval':{'start':0,'end':1}},
                           {'id':'screen','kind':'image','evidence_id':'frame:frame-0000.jpg','interval':{'start':0,'end':0}}],
              'items':[{'id':'action','kind':'action','basis':'explicit','text':'Send patch. [unsafe](https://evil.invalid) ![x](file:///etc/passwd)',
                        'citation_ids':['speech','screen'],'owner':{'text':'Alice','quote':'Alice: I will send the patch by Friday.','citation_ids':['speech']}}]},
          'inspected_images':[{'id':'frame:frame-0000.jpg','sha256':hashlib.sha256(JPEG).hexdigest(),'inspected':True}]}
    return rid,body,image


def save(client,rid,body):
    response=client.post(f'/api/recordings/{rid}/reports',json=body)
    assert response.status_code==201,response.text
    return response.json()


def unpack(client,rid,report_id):
    response=client.get(f'/api/recordings/{rid}/reports/{report_id}/export.zip')
    assert response.status_code==200,response.text
    assert response.headers['cache-control']=='no-store'
    archive=zipfile.ZipFile(io.BytesIO(response.content))
    manifest=json.loads(archive.read('manifest.json'))
    for entry in manifest['files']:
        data=archive.read(entry['path'])
        assert len(data)==entry['bytes'] and hashlib.sha256(data).hexdigest()==entry['sha256']
    assert {e['path'] for e in manifest['files']}==set(archive.namelist())-{'manifest.json'}
    assert all(not PurePosixPath(n).is_absolute() and '..' not in PurePosixPath(n).parts for n in archive.namelist())
    return archive,manifest


def test_snapshot_and_portable_selected_bundle_without_review(client,tmp_path):
    rid,body,_=draft(client,tmp_path);saved=save(client,rid,body)
    assert saved['status']=='draft' and not saved['stale']
    root=f'/api/recordings/{rid}/reports'
    assert client.post(root,json=body).status_code==409
    assert client.get(root).json()['revision']==1
    assert client.post(root+'/'+saved['id']+'/review',json={'expected_revision':1}).status_code in (404,405)
    assert client.get(f'/api/projects/{client.app.state.store.recording(rid)["project_id"]}/recordings').json()[0]['report_revision']==1
    archive,manifest=unpack(client,rid,saved['id'])
    assert manifest['report']['status']=='draft' and manifest['reference']==body['report']['reference']
    assert manifest['generator']['version']=='1.0' and manifest['images'][0]['recipe_version']=='legacy-sparse-v1'
    assert manifest['coverage_is_importer_assertion'] and manifest['inspection_is_importer_assertion']
    assert archive.read('images/frame-0000.jpg')==JPEG
    assert len(json.loads(archive.read('transcript.json')))==1
    assert 'labels_are_user_assertions' in json.loads(archive.read('speakers.json'))
    assert not any(name.endswith(('.mp4','.wav','.sqlite')) for name in archive.namelist())
    html=archive.read('report.html').decode();transcript=archive.read('transcript.html').decode()
    assert 'checked by an editor' not in html.lower()
    assert b'Review status' not in archive.read('report.md')
    assert '<script>' not in html+transcript and '&lt;script&gt;' in transcript
    assert 'src="https://evil.invalid"' not in html and 'Content-Security-Policy' in html
    assert 'href="transcript.html#s0"' in html
    assert '[unsafe](https://evil.invalid)' not in archive.read('report.md').decode()
    assert str(tmp_path).encode() not in b''.join(archive.read(n) for n in archive.namelist())


def test_stale_report_keeps_snapshot_but_cannot_be_resaved(client,tmp_path):
    rid,body,_=draft(client,tmp_path);saved=save(client,rid,body)
    with client.app.state.store.db() as db: db.execute('UPDATE segments SET text=? WHERE recording_id=?',('Changed source transcript',rid))
    root=f'/api/recordings/{rid}/reports'
    assert client.get(root).json()['reports'][0]['stale']
    body['expected_revision']=1
    assert client.post(root,json=body).status_code==409
    archive,manifest=unpack(client,rid,saved['id'])
    assert manifest['report']['stale']
    assert manifest['checked_reference']['versions']['transcript']>manifest['reference']['versions']['transcript']
    assert b'Changed source transcript' not in archive.read('transcript.json')
    assert b'Alice' in archive.read('transcript.json')
    (client.app.state.store.root/'sources'/rid).unlink()
    unpack(client,rid,saved['id'])


def test_content_versions_manual_edits_and_comments_survive_reload(client,tmp_path):
    rid,body,_=draft(client,tmp_path);saved=save(client,rid,body);root=f'/api/recordings/{rid}/reports/{saved["id"]}'
    # Historical review metadata must not prevent opening or editing old reports.
    with client.app.state.store.db() as db:
        db.execute("UPDATE reports SET status='reviewed', reviewed=1 WHERE id=?",(saved['id'],))
    legacy=client.get(root).json()
    assert legacy['status']=='reviewed' and legacy['reviewed']==1
    archive,_=unpack(client,rid,saved['id'])
    assert b'Checked by an editor' not in archive.read('report.html')
    changed=json.loads(json.dumps(saved['report']))
    changed['items'][0]['text']='Send the patch by Friday and include a test.'
    response=client.put(root+'/content',json={'expected_revision':legacy['revision'],'report':changed})
    assert response.status_code==200,response.text
    edited=response.json()
    assert edited['id']==saved['id'] and edited['status']=='draft' and edited['content_version']==2
    assert edited['report']['items'][0]['text']==changed['items'][0]['text']
    assert client.get(root).json()['report']==changed
    versions=client.get(root+'/versions').json()['versions']
    assert [(v['version'],v['origin']) for v in versions]==[(2,'manual'),(1,'initial')]
    assert client.get(root+'/versions/1').json()['report']==saved['report']
    assert client.put(root+'/content',json={'expected_revision':legacy['revision'],'report':changed}).status_code==409
    comment=client.post(root+'/comments',json={'anchor_id':'action','text':'Please confirm the amount mentioned.','expected_revision':edited['revision']})
    assert comment.status_code==201,comment.text
    assert client.post(root+'/comments',json={'anchor_id':None,'text':'   ','expected_revision':edited['revision']}).status_code==422
    assert client.post(root+'/comments',json={'anchor_id':'missing','text':'Bad anchor','expected_revision':edited['revision']}).status_code==422
    assert client.post(root+'/comments',json={'anchor_id':None,'text':'Check the deadline.','expected_revision':edited['revision']}).status_code==201
    comments=client.get(root+'/comments').json()['comments']
    assert len(comments)==2 and comments[0]['text']=='Please confirm the amount mentioned.'
    resolved=client.patch(root+'/comments/'+comment.json()['id'],json={'resolved':True})
    assert resolved.status_code==200 and resolved.json()['resolved']
    assert client.get(root+'/comments').json()['comments'][0]['resolved']


def test_report_content_history_supports_more_than_forty_edits(client,tmp_path):
    rid,body,_=draft(client,tmp_path);saved=save(client,rid,body);root=f'/api/recordings/{rid}/reports/{saved["id"]}'
    current=saved
    for index in range(41):
        report=json.loads(json.dumps(current['report']))
        report['items'][0]['text']=f'Updated wording revision {index+1}.'
        response=client.put(root+'/content',json={'expected_revision':current['revision'],'report':report})
        assert response.status_code==200,response.text
        current=response.json()
    assert current['content_version']==42
    versions=client.get(root+'/versions').json()['versions']
    assert len(versions)==42 and versions[0]['origin']=='manual'
    assert client.get(root+'/versions/1').json()['report']==saved['report']


def test_media_integrity_missing_source_and_foreign_evidence(client,tmp_path):
    rid,body,image=draft(client,tmp_path)
    body['inspected_images'][0]['sha256']='0'*64
    assert client.post(f'/api/recordings/{rid}/reports',json=body).status_code==409
    body['inspected_images'][0]['sha256']=hashlib.sha256(JPEG).hexdigest()
    saved=save(client,rid,body)
    image.write_bytes(JPEG+b'changed')
    assert client.get(f'/api/recordings/{rid}/reports/{saved["id"]}/export.zip').status_code==409
    image.unlink()
    assert client.get(f'/api/recordings/{rid}/reports/{saved["id"]}/export.zip').status_code==410
    image.write_bytes(JPEG)
    body['expected_revision']=1
    body['report']['citations'][0]['evidence_id']='another-recording-segment'
    assert client.post(f'/api/recordings/{rid}/reports',json=body).status_code==422
    body['inspected_images'][0]['id']='frame:../../etc/passwd'
    assert client.post(f'/api/recordings/{rid}/reports',json=body).status_code==422


def test_snapshot_export_and_request_caps_release_resources(client,tmp_path,monkeypatch):
    import argon_recordings.reports as reports
    import argon_recordings.report_bundle as bundle
    rid,body,_=draft(client,tmp_path);root=f'/api/recordings/{rid}/reports'
    monkeypatch.setattr(reports,'MAX_SNAPSHOT_BYTES',16)
    assert client.post(root,json=body).status_code==422
    assert client.get(root).json()['revision']==0
    monkeypatch.undo();saved=save(client,rid,body)
    monkeypatch.setattr(bundle,'MAX_BUNDLE_BYTES',128)
    for _ in range(3):
        assert client.get(root+'/'+saved['id']+'/export.zip').status_code==422
    monkeypatch.undo();unpack(client,rid,saved['id'])
    assert client.post(root,content=b'x'*(1024**2+1),headers={'Content-Type':'application/json'}).status_code==413


def test_report_roles_revocation_and_explicit_review(team,tmp_path):
    app,owner,manager,uid=team;headers=login(owner)
    pid=owner.post('/api/projects',headers=headers,json={'name':'Report team'}).json()['id']
    rid=owner.post(f'/api/projects/{pid}/recordings',headers=headers,json={'title':'Private','filename':'private.mp4'}).json()['id']
    source=manager.store.root/'sources'/rid;source.write_bytes(b'source')
    with manager.store.db() as db:
        db.execute("UPDATE recordings SET sha256=?,bytes=6,duration=1,status='ready' WHERE id=?",(hashlib.sha256(b'source').hexdigest(),rid))
        db.execute('INSERT INTO segments VALUES(?,?,?,?,?,?)',('selected',rid,0,1,'A source statement','[]'))
    state=owner.get(f'/api/recordings/{rid}/evidence').json()
    body={'expected_revision':0,'title':'Review','generator':{'name':'Synthetic','version':'1'},'report':{
        'reference':{'recording_id':rid,'source_sha256':state['source_sha256'],'interval':{'start':0,'end':1},'versions':state['versions']},
        'scope':{'start':0,'end':1},'language':'en','coverage':'complete','citations':[{'id':'c','kind':'transcript','evidence_id':'selected','interval':{'start':0,'end':1}}],
        'items':[{'id':'item','kind':'summary','basis':'explicit','text':'A source statement','citation_ids':['c']}]}}
    root=f'/api/recordings/{rid}/reports'
    assert owner.post(root,json=body).status_code==403
    saved=owner.post(root,headers=headers,json=body);assert saved.status_code==201,saved.text
    viewer,vh=invited(app,manager,uid,'report-viewer@example.com')
    try:
        assert owner.put(f'/api/projects/{pid}/members',headers=headers,json={'email':'report-viewer@example.com','role':'viewer'}).status_code==200
        assert viewer.get(root).status_code==200
        assert viewer.post(root,headers=vh,json=body).status_code==403
        batch=root+'/name-updates/batch'
        assert viewer.post(batch,headers=vh,json=owner.get(batch).json()).status_code==403
        report_id=saved.json()['id'];path=root+'/'+report_id
        assert viewer.patch(path,headers=vh,json={'title':'Hijacked','expected_revision':1}).status_code==403
        assert viewer.post(path+'/archive',headers=vh,json={'archived':True,'expected_revision':1}).status_code==403
        assert viewer.request('DELETE',path,headers=vh,json={'confirm':'delete-permanently','expected_revision':1}).status_code==403
        assert owner.request('DELETE',path,json={'confirm':'delete-permanently','expected_revision':1}).status_code==403
        assert owner.patch(path,json={'title':'Missing CSRF','expected_revision':1}).status_code==403
        assert viewer.get(path+'/export.html').status_code==200
        assert viewer.get(path+'/export.zip').status_code==200
        assert owner.request('DELETE',f'/api/projects/{pid}/members',headers=headers,json={'email':'report-viewer@example.com'}).status_code==200
        assert viewer.get(path).status_code==404 and viewer.get(path+'/export.zip').status_code==404
    finally: viewer.close()


def test_rename_and_embedded_export_keep_evidence_and_check_state(client,tmp_path):
    rid,body,_=draft(client,tmp_path)
    body['report']['template_version']='argon-summary-v3'
    body['report']['blocks']=[{'id':'figure','kind':'figure','title':'Design changes','item_ids':['action']}]
    saved=save(client,rid,body);root=f'/api/recordings/{rid}/reports/{saved["id"]}'
    assert client.patch(root,json={'title':'New name','expected_revision':0}).status_code==409
    assert client.patch(root,json={'title':'   ','expected_revision':1}).status_code==422
    renamed=client.patch(root,json={'title':'  Project deliverables  ','expected_revision':1})
    assert renamed.status_code==200 and renamed.json()['title']=='Project deliverables'
    assert renamed.json()['status']=='draft'
    assert client.get(root).json()['report']==saved['report']
    page=client.get(root+'/export.html')
    assert page.status_code==200 and page.headers['content-type'].startswith('text/html')
    assert '.html' in page.headers['content-disposition']
    content=page.text
    assert 'data:image/jpeg;base64,' in content and 'src="images/' not in content
    assert '<script>' not in content and '&lt;script&gt;' in content
    assert 'href="#s0"' in content and 'id="s0"' in content
    assert content.index('<img src=') < content.index('Report provenance')
    assert '<h2>Design changes</h2>' in content


@pytest.mark.parametrize('blocks',[
    [{'id':'a','kind':'narrative','title':'Example','item_ids':['missing']}],
    [{'id':'a','kind':'actions','title':'Example','item_ids':['action']},
     {'id':'b','kind':'calendar','title':'Example','item_ids':['action']}],
])
def test_blocks_reject_unknown_or_repeated_items(client,tmp_path,blocks):
    rid,body,_=draft(client,tmp_path)
    body['report']['template_version']='argon-summary-v3';body['report']['blocks']=blocks
    assert client.post(f'/api/recordings/{rid}/reports',json=body).status_code==422


def test_schedule_requires_actions_and_figure_requires_inspected_image(client,tmp_path):
    rid,body,_=draft(client,tmp_path)
    body['report']['template_version']='argon-summary-v3'
    body['report']['blocks']=[{'id':'a','kind':'calendar','title':'Deliverables','item_ids':['action']}]
    body['report']['items'][0].update(kind='summary',owner=None)
    assert client.post(f'/api/recordings/{rid}/reports',json=body).status_code==422
    body['report']['blocks'][0]['kind']='figure'
    body['report']['items'][0]['citation_ids']=['speech']
    body['report']['citations']=body['report']['citations'][:1];body['inspected_images']=[]
    assert client.post(f'/api/recordings/{rid}/reports',json=body).status_code==422


def test_embedded_export_bounds_repeated_images_before_base64_allocation(client,tmp_path,monkeypatch):
    from argon_recordings import report_bundle
    rid,body,image=draft(client,tmp_path)
    data=JPEG+b'x'*10000;image.write_bytes(data)
    body['inspected_images'][0]['sha256']=hashlib.sha256(data).hexdigest()
    item=body['report']['items'][0]
    body['report']['items']=[{**item,'id':f'item-{i}'} for i in range(10)]
    saved=save(client,rid,body)
    monkeypatch.setattr(report_bundle,'MAX_BUNDLE_BYTES',35000)
    def forbidden_allocation(_): raise AssertionError('Expansion must be bounded before encoding')
    monkeypatch.setattr(report_bundle.base64,'b64encode',forbidden_allocation)
    response=client.get(f'/api/recordings/{rid}/reports/{saved["id"]}/export.html')
    assert response.status_code==422 and 'Embedded export exceeds' in response.text


def test_archive_restore_and_permanent_delete_preserve_source(client,tmp_path):
    rid,body,image=draft(client,tmp_path);saved=save(client,rid,body)
    root=f'/api/recordings/{rid}/reports';path=root+'/'+saved['id']
    assert client.post(path+'/archive',json={'archived':True,'expected_revision':0}).status_code==409
    archived=client.post(path+'/archive',json={'archived':True,'expected_revision':1})
    assert archived.status_code==200 and archived.json()['archived']
    assert client.get(root).json()['reports']==[]
    assert client.get(root+'?include_archived=true').json()['reports'][0]['archived']
    assert client.get(path).json()['report']==saved['report']
    assert client.post(path+'/archive',json={'archived':False,'expected_revision':2}).status_code==200
    assert not client.get(root).json()['reports'][0]['archived']
    assert client.request('DELETE',path,json={'confirm':'yes','expected_revision':3}).status_code==422
    assert client.request('DELETE',path,json={'confirm':'delete-permanently','expected_revision':2}).status_code==409
    assert client.request('DELETE',path,json={'confirm':'delete-permanently','expected_revision':3}).status_code==200
    assert client.get(path).status_code==404 and client.get(path+'/export.html').status_code==404
    assert client.get(root+'?include_archived=true').json()=={'revision':4,'reports':[],'archived_count':0}
    assert image.exists() and client.app.state.store.recording(rid) is not None


def test_adding_derived_media_does_not_stale_report(client,tmp_path):
    rid,body,_=draft(client,tmp_path);saved=save(client,rid,body)
    with client.app.state.store.db() as db:db.execute('UPDATE evidence_versions SET extraction=extraction+1 WHERE recording_id=?',(rid,))
    assert not client.get(f'/api/recordings/{rid}/reports/{saved["id"]}').json()['stale']
    archive,_=unpack(client,rid,saved['id'])
    assert archive.read('images/frame-0000.jpg')==JPEG


def test_grouped_report_embeds_images_outside_closed_evidence(client,tmp_path):
    from html.parser import HTMLParser
    rid,body,_=draft(client,tmp_path)
    body['report']['template_version']='argon-summary-v3'
    body['report']['blocks']=[{'id':'actions','kind':'actions','title':'Deliverables','item_ids':['action']}]
    saved=save(client,rid,body)
    page=client.get(f'/api/recordings/{rid}/reports/{saved["id"]}/export.html')
    class Inspect(HTMLParser):
        depth=0;images=0
        def handle_starttag(self,tag,attrs):
            if tag=='details':self.depth+=1
            if tag=='img':
                assert self.depth==0
                assert dict(attrs)['src'].startswith('data:image/jpeg;base64,')
                self.images+=1
        def handle_endtag(self,tag):
            if tag=='details':self.depth-=1
    parsed=Inspect();parsed.feed(page.text);assert parsed.images==1


def test_delete_blocks_active_refinement_and_keeps_usage_receipt(client,tmp_path):
    import time
    rid,body,_=draft(client,tmp_path);saved=save(client,rid,body)
    store=client.app.state.store;now=time.time();jid='f'*32
    with store.db() as db:
        db.execute("INSERT INTO report_generation(id,recording_id,request,reference,state,stage,created,updated,period,reserved,cost,report_id) VALUES(?,?,?,?,'queued','Waiting',?,?,'2026-11',0,0.01,?)",(jid,rid,json.dumps({'previous_report_id':saved['id']}),json.dumps(body['report']['reference']),now,now,saved['id']))
    path=f'/api/recordings/{rid}/reports/{saved["id"]}'
    payload={'confirm':'delete-permanently','expected_revision':1}
    assert client.request('DELETE',path,json=payload).status_code==409
    with store.db() as db:db.execute("UPDATE report_generation SET state='completed' WHERE id=?",(jid,))
    assert client.request('DELETE',path,json=payload).status_code==200
    with store.db() as db:
        row=db.execute('SELECT report_id,cost,state FROM report_generation WHERE id=?',(jid,)).fetchone()
        assert row['report_id'] is None and row['cost']==0.01 and row['state']=='completed'


def test_report_name_update_is_local_cited_versioned_and_race_safe(client,tmp_path):
    from test_speaker_review import mutation
    rid,body,_=draft(client,tmp_path)
    base=f'/api/recordings/{rid}'
    sid=client.post(base+'/speakers',json={**mutation(client,rid),'label':'Ana'}).json()['id']
    assert client.post(base+'/speaker-overrides',json={**mutation(client,rid),'override':{
        'interval':{'start':0,'end':1},'speaker':sid}}).is_success
    report=body['report']
    report['reference']['versions']=client.get(base+'/evidence').json()['versions']
    report['template_version']='argon-summary-v3'
    report['language']='es'
    report['items'][0]['text']='Ana habló con Mariana y Ana Lucía. «Ana» y "Ana" son citas. Hablante 1.'
    report['items'].append({'id':'visual','kind':'summary','text':'Ana en pantalla','basis':'explicit',
                            'citation_ids':['screen'],'visual_observation':True})
    report['blocks']=[{'id':'first','kind':'actions','title':'Tareas de Ana','item_ids':['action']},
                      {'id':'second','kind':'figure','title':'Imagen','item_ids':['visual']}]
    saved=save(client,rid,body)
    path=base+'/reports/'+saved['id']

    def rename(label):
        assert client.put(base+'/speakers/'+sid,json={**mutation(client,rid),'label':label}).is_success
        result=client.get(path).json()
        assert result['stale'] and result['report']==saved['report']
        return result['name_update']

    def apply(update):
        content={**saved['report'],'reference':update['reference']}
        # Keep the original heading and accept just the passage.
        content['items']=[{**content['items'][0],'text':update['edits'][0]['text']},content['items'][1]]
        return client.put(path+'/content',json={'expected_revision':saved['revision'],'report':content})

    previous=rename('Ana Luisa')
    update=rename('Ana Lucía')
    assert update['names']==[{'before':'Ana','after':'Ana Lucía'}]
    assert update['edits']==[
        {'kind':'passage','index':0,'text':'Ana Lucía habló con Mariana y Ana Lucía. «Ana» y "Ana" son citas. Ana Lucía.'},
        {'kind':'heading','index':0,'text':'Tareas de Ana Lucía'}]
    assert apply(previous).status_code==409
    assert client.get(path).json()['content_version']==1
    response=apply(update)
    assert response.status_code==200,response.text
    result=response.json()
    assert not result['stale'] and result['content_version']==2
    assert result['report']['items'][0]['owner']==saved['report']['items'][0]['owner']
    assert result['report']['items'][0]['text']==update['edits'][0]['text']
    assert result['report']['blocks']==saved['report']['blocks']
    assert result['report']['citations']==saved['report']['citations']
    assert client.get(path+'/versions/1').json()['report']==saved['report']
    assert client.get(path).json()['name_update'] is None
    assert apply(update).status_code==409
    archive,_=unpack(client,rid,saved['id'])
    assert json.loads(archive.read('speakers.json'))['speakers'][0]['label']=='Ana Lucía'
    with client.app.state.store.db() as db:
        assert db.execute('SELECT count(*) FROM report_generation WHERE recording_id=?',(rid,)).fetchone()[0]==0


def test_report_name_update_ignores_ambiguous_assignments_and_other_evidence_changes(client,tmp_path):
    from test_speaker_review import mutation
    rid,body,_=draft(client,tmp_path)
    base=f'/api/recordings/{rid}'
    first,second=[client.post(base+'/speakers',json={**mutation(client,rid),'label':label}).json()['id']
                  for label in ('Ana','Luis')]
    def assign(start,end,speaker):
        assert client.post(base+'/speaker-overrides',json={**mutation(client,rid),'override':{
            'interval':{'start':start,'end':end},'speaker':speaker}}).is_success
    assign(0,.5,first)
    assign(.5,1,second)
    body['report']['reference']['versions']=client.get(base+'/evidence').json()['versions']
    body['report']['items'][0]['text']='Ana y Luis hablaron.'
    saved=save(client,rid,body)
    path=base+'/reports/'+saved['id']
    assert client.put(base+'/speakers/'+first,json={**mutation(client,rid),'label':'María'}).is_success
    assert client.get(path).json()['name_update']['edits']==[]
    assign(0,1,first)
    assert client.get(path).json()['name_update'] is None
    assert client.post(base+'/speakers/undo',json=mutation(client,rid)).is_success
    assert client.get(path).json()['name_update'] is not None
    with client.app.state.store.db() as db:
        db.execute('UPDATE evidence_versions SET transcript=transcript+1 WHERE recording_id=?',(rid,))
    assert client.get(path).json()['name_update'] is None


def test_batch_name_update_is_optional_atomic_and_preserves_history(client,tmp_path):
    from test_speaker_review import mutation
    rid,body,_=draft(client,tmp_path)
    base=f'/api/recordings/{rid}'
    sid=client.post(base+'/speakers',json={**mutation(client,rid),'label':'Ana'}).json()['id']
    assert client.post(base+'/speaker-overrides',json={**mutation(client,rid),'override':{
        'interval':{'start':0,'end':1},'speaker':sid}}).is_success
    body['report']['reference']['versions']=client.get(base+'/evidence').json()['versions']
    body['report']['items'][0]['text']='Ana habló. «Ana»'
    ids=[]
    for rev in range(4):
        body['expected_revision']=rev
        ids.append(save(client,rid,body)['id'])
    reports=base+'/reports/'
    batch=reports+'name-updates/batch'
    assert client.post(reports+ids[2]+'/archive',json={'archived':True,'expected_revision':4}).is_success
    assert client.get(batch).json()['report_ids']==[]

    def rename(label):
        assert client.put(base+'/speakers/'+sid,json={**mutation(client,rid),'label':label}).is_success
        return client.get(batch).json()

    outdated=rename('Anita')
    preview=rename('Ana Lucía')
    assert client.post(batch,json=outdated).status_code==409
    assert preview['report_ids']==sorted([ids[0],ids[1],ids[3]])
    with client.app.state.store.db() as db:
        db.execute("""INSERT INTO report_generation(id,recording_id,request,reference,state,stage,created,updated,period,reserved,cost,report_id)
            VALUES('test',?,'{}',?,'completed','Proposal ready',1,1,'2026-11',0,0,?)""",
            (rid,json.dumps(body['report']['reference']),ids[3]))
        db.execute("""INSERT INTO report_proposals(job_id,report_id,base_revision,payload,generator,snapshot,inspected_images,instruction,state,created)
            SELECT 'test',id,revision,payload,generator,snapshot,'[]','Edit','pending',1 FROM reports WHERE id=?""",(ids[3],))
    assert client.post(batch,json=preview).status_code==409
    preview=client.get(batch).json()
    assert preview['skipped']==1 and preview['report_ids']==sorted(ids[:2])
    assert client.post(batch,json={**preview,'report_ids':ids[:1]}).status_code==409
    for report_id in ids:
        assert client.get(reports+report_id).json()['content_version']==1
    response=client.post(batch,json=preview)
    assert response.status_code==200,response.text
    assert client.post(batch,json=preview).status_code==409
    assert client.get(batch).json()['report_ids']==[]
    for report_id in ids[:2]:
        path=reports+report_id
        updated=client.get(path).json()
        assert updated['content_version']==2 and not updated['stale']
        assert updated['report']['items'][0]['text']=='Ana Lucía habló. «Ana»'
        assert client.get(path+'/versions/1').json()['report']['items'][0]['text']=='Ana habló. «Ana»'
    for report_id in ids[2:]:
        assert client.get(reports+report_id).json()['content_version']==1
    with client.app.state.store.db() as db:
        assert db.execute('SELECT count(*) FROM report_generation WHERE recording_id=?',(rid,)).fetchone()[0]==1
