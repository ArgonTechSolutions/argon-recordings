import json

from test_workflow import client
from test_accounts import team
from test_diarization import setup, worker_claim, result, AUTH


def test_manual_speakers_work_without_diarization_and_undo_without_changing_text(client):
    rid, _ = setup(client)
    base = f'/api/recordings/{rid}'
    transcript = client.get(base+'/transcript').json()
    stale = mutation(client,rid)
    added = client.post(base+'/speakers',json={**stale,'label':'  Alice  '})
    assert added.status_code == 201, added.text
    sid = added.json()['id']
    assert added.json()['label'] == 'Alice'
    assert client.post(base+'/speakers',json={**stale,'label':'Stale'}).status_code == 409
    assert client.post(base+'/speaker-overrides',json={**mutation(client,rid),'override':{
        'interval':{'start':0,'end':1},'speaker':sid}}).status_code == 200
    state = client.get(base+'/speakers').json()
    assert state['model'] is None and state['turns'] == []
    assert state['passages'][0]['speaker_ids'] == [sid]
    # A second store handle sees the same committed manual identities/ranges.
    from argon_recordings.store import Store
    with Store(client.app.state.store.root).db() as db:
        assert db.execute('SELECT label FROM speaker_identities WHERE recording_id=? AND id=?',(rid,sid)).fetchone()[0] == 'Alice'
    assert client.get(base+'/transcript').json() == transcript
    assert client.post(base+'/speakers/undo',json=mutation(client,rid)).status_code == 200
    assert client.get(base+'/speakers').json()['passages'][0]['speaker_ids'] == []
    assert client.post(base+'/speakers/undo',json=mutation(client,rid)).status_code == 200
    assert client.get(base+'/speakers').json()['speakers'] == []
    assert client.get(base+'/transcript').json() == transcript


def test_manual_speaker_create_validates_name_and_source(client):
    rid, _ = setup(client)
    base = f'/api/recordings/{rid}/speakers'
    for label in ('', '   ', 'x'*81):
        assert client.post(base,json={**mutation(client,rid),'label':label}).status_code == 422
    assert client.post(base,json={**mutation(client,rid),'expected_source_sha256':'f'*64,'label':'Alice'}).status_code == 409
    assert client.get(base).json()['speakers'] == []


def test_manual_speaker_creation_respects_current_project_role(team):
    from test_accounts import login, invited
    app, owner, manager, uid = team
    headers = login(owner)
    pid = owner.post('/api/projects',headers=headers,json={'name':'Manual speakers'}).json()['id']
    rid = owner.post(f'/api/projects/{pid}/recordings',headers=headers,json={'title':'Demo','filename':'demo.mp4'}).json()['id']
    with manager.store.db() as db:
        db.execute("UPDATE recordings SET sha256=?,duration=1,status='ready' WHERE id=?",('a'*64,rid))
    guest, gh = invited(app,manager,uid,'speaker-editor@example.com')
    try:
        path = f'/api/recordings/{rid}/speakers'
        owner.put(f'/api/projects/{pid}/members',headers=headers,json={'email':'speaker-editor@example.com','role':'editor'})
        body = {**mutation(guest,rid),'label':'Alice'}
        assert guest.post(path,headers=gh,json=body).status_code == 201
        owner.put(f'/api/projects/{pid}/members',headers=headers,json={'email':'speaker-editor@example.com','role':'viewer'})
        assert guest.post(path,headers=gh,json={**mutation(guest,rid),'label':'Bob'}).status_code == 403
        assert len(guest.get(path).json()['speakers']) == 1
    finally:
        guest.close()


def reviewed(client):
    rid, _ = setup(client)
    with client.app.state.store.db() as db:
        db.execute('UPDATE segments SET words=? WHERE recording_id=?', (json.dumps([
            {'start': 0, 'end': .25, 'word': 'hello', 'probability': .9},
            {'start': .75, 'end': 1, 'word': 'world', 'probability': .9},
        ]),rid))
    snap = client.get(f'/api/recordings/{rid}/evidence').json()
    ref = {'recording_id': rid, 'source_sha256': snap['source_sha256'], 'versions': snap['versions'], 'interval': {'start': 0,'end': 1}}
    payload = result(); payload['turns'] = [{'start': 0,'end': .5,'speaker': 'speaker-7'}, {'start': .5,'end': 1,'speaker': 'speaker-8'}]
    publish(client,rid,ref,payload)
    return rid, ref


def publish(client,rid,ref,payload,options=None):
    body = {'reference': ref, **({'options': options} if options else {})}
    job = client.post(f'/api/recordings/{rid}/diarization',json=body)
    assert job.status_code == 200,job.text
    task = worker_claim(client)
    response = client.post(f'/api/worker/diarization/{task["id"]}/complete',headers={**AUTH,'X-Lease-Id':task['lease_id']},json=payload)
    assert response.status_code == 200,response.text


def mutation(client,rid):
    state = client.get(f'/api/recordings/{rid}/evidence').json()
    return {'expected_revision':state['versions']['speakers'],'expected_source_sha256':state['source_sha256']}


def test_name_and_range_edits_preserve_words_and_survive_cluster_swaps(client):
    rid,ref = reviewed(client)
    before = client.get(f'/api/recordings/{rid}/transcript').json()
    base = f'/api/recordings/{rid}'
    state = client.get(base+'/speakers').json()
    first, second = state['turns'][0]['speaker'],state['turns'][1]['speaker']
    assert state['passages'][0]['words'][0]['speaker_ids'] == [first]
    assert state['passages'][0]['words'][1]['speaker_ids'] == [second]
    stale = mutation(client,rid)
    assert client.put(base+f'/speakers/{first}',json={**stale,'label':'Alice'}).status_code == 200
    assert client.get(base).json()['evidence_versions']['speakers'] == stale['expected_revision']+1
    assert client.put(base+f'/speakers/{first}',json={**stale,'label':'Outdated'}).status_code == 409
    assigned = client.post(base+'/speaker-overrides',json={**mutation(client,rid),'override':{'interval':{'start':.6,'end':1},'speaker':first}})
    assert assigned.status_code == 200,assigned.text
    # Different run/options and arbitrary cluster numbers must not rename people.
    payload = result();payload['turns'] = [{'start':0,'end':.5,'speaker':'speaker-22'},{'start':.5,'end':1,'speaker':'speaker-21'}]
    publish(client,rid,ref,payload,{'min_speakers':2,'max_speakers':2})
    after = client.get(base+'/speakers').json()
    assert after['turns'][0]['speaker'] == first
    assert next(s['label'] for s in after['speakers'] if s['id']==first) == 'Alice'
    assert after['passages'][0]['words'][1]['speaker_ids'] == [first]
    assert after['passages'][0]['words'][1]['origin'] == 'manual'
    assert client.get(base+'/transcript').json() == before
    assert client.post(base+'/speakers/undo',json=mutation(client,rid)).status_code == 200
    assert client.get(base+'/speakers').json()['passages'][0]['words'][1]['speaker_ids'] == [second]


def test_unknown_override_reset_and_undo(client):
    rid,_ = reviewed(client);base=f'/api/recordings/{rid}'
    override=client.post(base+'/speaker-overrides',json={**mutation(client,rid),'override':{'interval':{'start':0,'end':1},'speaker':None}}).json()
    state=client.get(base+'/speakers').json()
    assert state['passages'][0]['speaker_ids']==[]
    assert all(w['origin']=='manual' for w in state['passages'][0]['words'])
    assert client.post(base+f'/speaker-overrides/{override["id"]}/reset',json=mutation(client,rid)).status_code==200
    assert client.get(base+'/speakers').json()['passages'][0]['speaker_ids']
    assert client.post(base+'/speakers/undo',json=mutation(client,rid)).status_code==200
    assert client.get(base+'/speakers').json()['passages'][0]['speaker_ids']==[]


def test_overlap_and_unknown_are_not_forced_to_one_speaker(client):
    rid,ref=reviewed(client);base=f'/api/recordings/{rid}'
    payload=result();payload['turns']=[{'start':0,'end':.3,'speaker':'speaker-0'}, {'start':0,'end':.3,'speaker':'speaker-1'}]
    publish(client,rid,ref,payload,{'min_speakers':2,'max_speakers':3})
    words=client.get(base+'/speakers').json()['passages'][0]['words']
    assert len(words[0]['speaker_ids'])==2
    assert words[1]['speaker_ids']==[] and words[1]['origin']=='unknown'


def test_paginated_speakers_reject_stale_revision(client):
    rid,_=reviewed(client);base=f'/api/recordings/{rid}'
    page=client.get(base+'/speakers?limit=1').json()
    assert len(page['turns'])==1 and page['next_turn_offset']==1
    expected=page['revision'];sid=page['speakers'][0]['id']
    client.put(base+f'/speakers/{sid}',json={**mutation(client,rid),'label':'Named'})
    assert client.get(base+f'/speakers?turn_offset=1&expected_revision={expected}').status_code==409


def test_invalid_ranges_and_wrong_speaker_do_not_modify_history(client):
    rid,_=reviewed(client);base=f'/api/recordings/{rid}'
    for interval in [{'start':0,'end':2},{'start':0,'end':0}]:
        assert client.post(base+'/speaker-overrides',json={**mutation(client,rid),'override':{'interval':interval,'speaker':None}}).status_code==422
    assert client.put(base+'/speakers/speaker-999',json={**mutation(client,rid),'label':'Other'}).status_code==404


def test_partial_unknown_override_visible_without_word_timestamps(client):
    rid,_=reviewed(client);base=f'/api/recordings/{rid}'
    with client.app.state.store.db() as db:
        db.execute("UPDATE segments SET words='[]' WHERE recording_id=?",(rid,))
    # Transcript edit makes raw inference stale, but human source-time overrides remain.
    response=client.post(base+'/speaker-overrides',json={**mutation(client,rid),'override':{'interval':{'start':.1,'end':.2},'speaker':'speaker-0'}})
    assert response.status_code==200
    state=client.get(base+'/speakers').json()
    assert state['stale']
    assert state['passages'][0]['speaker_ids']==['speaker-0']
    assert state['passages'][0]['has_unknown']


def test_merged_cluster_does_not_silently_inherit_a_persons_name(client):
    rid,ref=reviewed(client);base=f'/api/recordings/{rid}'
    first=client.get(base+'/speakers').json()['turns'][0]['speaker']
    client.put(base+f'/speakers/{first}',json={**mutation(client,rid),'label':'Alice'})
    payload=result();payload['turns']=[{'start':0,'end':1,'speaker':'speaker-0'}]
    publish(client,rid,ref,payload,{'min_speakers':1,'max_speakers':1})
    state=client.get(base+'/speakers').json()
    new_id=state['turns'][0]['speaker']
    assert new_id!=first
    assert next(n['label'] for n in state['speakers'] if n['id']==new_id).startswith('Speaker ')


def test_merge_preserves_assignments_and_supports_chained_undo(client):
    from argon_recordings.evidence import snapshot
    from argon_recordings.reports import speaker_snapshot
    from argon_recordings.timeline import TimelineRange

    rid, _ = reviewed(client)
    base = f'/api/recordings/{rid}'
    def speakers():
        return client.get(base+'/speakers').json()
    def merge(source, destination, expected=None):
        return client.post(base+'/speakers/merge', json={
            **(expected or mutation(client,rid)), 'source': source, 'destination': destination})

    first, second = [t['speaker'] for t in speakers()['turns']]
    for sid in (first, second):
        assert client.put(base+'/speakers/'+sid, json={**mutation(client,rid),'label':'Alex'}).is_success
    third = client.post(base+'/speakers',json={**mutation(client,rid),'label':'Third'}).json()['id']
    override = {'interval':{'start':.75,'end':1},'speaker':first}
    assert client.post(base+'/speaker-overrides',json={**mutation(client,rid),'override':override}).is_success
    before = speakers()
    stale = mutation(client,rid)
    assert merge(first, first).status_code == 409
    assert merge(first, 'speaker-999').status_code == 409
    assert merge(first, second).is_success
    assert merge(second, third, stale).status_code == 409
    assert merge(second, first).status_code == 409
    assert client.post(base+'/speaker-overrides',json={**mutation(client,rid),'override':override}).status_code == 404
    assert merge(second, third).is_success
    merged = speakers()
    assert [s['id'] for s in merged['speakers']] == [third]
    assert [t['speaker'] for t in merged['turns']] == [third,third]
    assert merged['overrides'][0]['speaker'] == third
    assert merged['passages'][0]['speaker_ids'] == [third]
    store = client.app.state.store
    with store.db() as db:
        evidence = speaker_snapshot(db,rid,snapshot(db,store,rid),TimelineRange(start=0,end=1))
        assert [s['id'] for s in evidence['speakers']] == [third]
        assert evidence['overrides'][0]['speaker'] == third
    for expected in (second, first):
        assert client.post(base+'/speakers/undo', json=mutation(client,rid)).is_success
        assert speakers()['turns'][0]['speaker'] == expected
    restored = speakers()
    for key in ('speakers','turns','overrides','passages'):
        assert restored[key] == before[key]


def test_word_correction_keeps_current_speaker_timing_names_and_overrides(client):
    rid, _ = setup(client)
    base = f'/api/recordings/{rid}'
    with client.app.state.store.db() as db:
        db.execute('UPDATE segments SET text=?,words=? WHERE recording_id=?', ('Hola mundo',json.dumps([
            {'start': 0, 'end': .25, 'word': 'Hola'},
            {'start': .75, 'end': 1, 'word': ' mundo'},
        ]),rid))
    state = client.get(base+'/evidence').json()
    ref = {'recording_id':rid, 'source_sha256':state['source_sha256'], 'versions':state['versions'],
           'interval':{'start':0,'end':1}}
    publish(client,rid,ref,result())
    assert client.put(base+'/speakers/speaker-0',json={**mutation(client,rid),'label':'Ana'}).is_success
    second = client.post(base+'/speakers',json={**mutation(client,rid),'label':'Luis'}).json()['id']
    assert client.post(base+'/speaker-overrides',json={**mutation(client,rid),'override':{
        'interval':{'start':.6,'end':1},'speaker':second}}).is_success
    before = client.get(base+'/speakers').json()
    sid = before['passages'][0]['segment_id']

    def correct(phrase, replacement):
        assert client.post(base+'/corrections',json={'segment_id':sid,'segment_ids':[sid],
            'phrase':phrase,'hint':replacement}).is_success
        task = client.post('/api/worker/corrections/claim',headers=AUTH).json()
        path = '/corrections/'+task['id']
        assert client.post('/api/worker'+path+'/complete',headers={**AUTH,'X-Lease-Id':task['lease_id']},
            json={'segments':[{'start':0,'end':1,'text':'Hola '+replacement}]}).is_success
        assert client.post(base+path+'/accept').is_success

    correct('mundo','amigos')
    before['passages'][0]['words'][1]['word'] = ' amigos'
    before['transcript_revision'] += 1
    assert client.get(base+'/speakers').json() == before
    assert len(client.get(base+'/diarization').json()) == 1
    # A separate, unverified transcript change must not be legitimized by a later correction.
    with client.app.state.store.db() as db:
        db.execute('UPDATE segments SET text=? WHERE id=?', ('Hola colegas',sid))
    correct('colegas','vecinos')
    assert client.get(base+'/speakers').json()['stale']


def test_retranscription_keeps_named_speakers_and_overrides(client):
    rid, body = setup(client)
    base = f'/api/recordings/{rid}'
    publish(client,rid,body['reference'],result())
    assert client.put(base+'/speakers/speaker-0',json={**mutation(client,rid),'label':'Ana'}).is_success
    other = client.post(base+'/speakers',json={**mutation(client,rid),'label':'Luis'}).json()['id']
    assert client.post(base+'/speaker-overrides',json={**mutation(client,rid),'override':{
        'interval':{'start':.6,'end':1},'speaker':other}}).is_success
    before = client.get(base+'/speakers').json()
    batch = client.post(base+'/retranscriptions',json={'language':'es'}).json()
    task = client.post('/api/worker/corrections/claim',headers=AUTH).json()
    assert client.post('/api/worker/corrections/'+task['id']+'/complete',
        headers={**AUTH,'X-Lease-Id':task['lease_id']},
        json={'segments':[{'start':0,'end':1,'text':'Ya estamos listos.'}]}).is_success
    assert client.post(base+'/retranscriptions/'+batch['batch_id']+'/review',
                       json={'accept':[task['id']]}).is_success
    after = client.get(base+'/speakers').json()
    assert not after['stale']
    for key in ('speakers','turns','overrides'):
        assert after[key] == before[key]
    assert after['passages'][0]['segment_id'] == before['passages'][0]['segment_id']
    assert after['passages'][0]['speaker_ids'] == before['passages'][0]['speaker_ids']
