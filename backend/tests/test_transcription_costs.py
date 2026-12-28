from contextlib import closing

import pytest

from argon_recordings.ai_settings import monthly_usage
from argon_recordings.transcription_costs import (
    AudioAdmissionError, DIARIZED_MODEL, FILE_MODEL, mark_audio_uncertain, release_audio_call,
    reserve_audio_call, settle_audio_call,
)
from test_ai_settings import config
from test_accounts import invited, login, team
from test_workflow import client, project, upload


def test_cloud_retry_requires_an_editor_to_accept_the_charge(team):
    app, owner, manager, owner_id = team
    app.state.generation.key = 'test-only'
    headers = login(owner)
    pid = owner.post('/api/projects', json={'name':'Recording team'}, headers=headers).json()['id']
    response = owner.post(f'/api/projects/{pid}/recordings', headers=headers, json={
        'title': 'Meeting', 'filename': 'audio.wav', 'transcription_provider': 'openai',
    })
    assert response.status_code == 201
    rid = response.json()['id']
    assert owner.put(f'/api/recordings/{rid}/source', content=b'retained source', headers=headers).status_code == 200
    with app.state.store.db() as db:
        assert db.execute('SELECT transcription_requester FROM recordings WHERE id=?', (rid,)).fetchone()[0] == owner_id
        db.execute("UPDATE recordings SET status='failed' WHERE id=?", (rid,))
        db.execute("UPDATE jobs SET state='failed' WHERE recording_id=?", (rid,))
    guest, guest_headers = invited(app, manager, owner_id, 'guest@example.com')
    retry = f'/api/recordings/{rid}/retry'
    confirmation = {'confirm_openai_charges': True}
    with closing(guest):
        member = f'/api/projects/{pid}/members'
        assert owner.put(member, json={'email':'guest@example.com','role':'viewer'}, headers=headers).status_code == 200
        assert guest.post(retry, params=confirmation, headers=guest_headers).status_code == 403
        assert owner.put(member, json={'email':'guest@example.com','role':'editor'}, headers=headers).status_code == 200
        rejected = guest.post(retry, headers=guest_headers)
        assert rejected.status_code == 409 and 'charges' in rejected.json()['detail']
        assert guest.get(f'/api/recordings/{rid}').json()['status'] == 'failed'
        retried = guest.post(retry, params=confirmation, headers=guest_headers)
        assert retried.status_code == 200 and retried.json()['status'] == 'queued'
        assert guest.post(retry, params=confirmation, headers=guest_headers).status_code == 409
    with app.state.store.db() as db:
        requester = db.execute('SELECT u.email FROM recordings r JOIN users u ON u.id=r.transcription_requester WHERE r.id=?', (rid,)).fetchone()
        assert requester['email'] == 'guest@example.com'


def test_audio_admission_shares_caps_and_counts_each_attempt_once(client):
    generation = client.app.state.generation
    generation.key = 'test-only'
    rid = upload(client, project(client))
    with generation.store.db() as db:
        db.execute("UPDATE recordings SET transcription_requester='author' WHERE id=?", (rid,))
        db.execute("INSERT INTO ai_user_defaults VALUES(1,.005)")
    config(generation, monthly_hard_usd=.02)
    with generation.store.db() as db:
        db.execute('BEGIN IMMEDIATE')
        first = reserve_audio_call(db, generation, 'part', rid, FILE_MODEL, 60)
        assert monthly_usage(generation, db, 'author').pending_usd == pytest.approx(.0045)
        with pytest.raises(AudioAdmissionError, match='monthly AI cap'):
            reserve_audio_call(db, generation, 'other', rid, FILE_MODEL, 60)
        settle_audio_call(db, first, {'type':'duration', 'seconds':55})
        release_audio_call(db, first)
        assert generation.month_cost(db, requester='author') == pytest.approx(.004125)
        assert generation.month_cost(db, requester='other') == 0
        db.execute('DELETE FROM ai_user_defaults')
        with pytest.raises(AudioAdmissionError, match='monthly AI hard limit'):
            reserve_audio_call(db, generation, 'part', rid, DIARIZED_MODEL, 20)
    config(generation, enabled=False)
    with generation.store.db() as db:
        with pytest.raises(AudioAdmissionError, match='disabled'):
            reserve_audio_call(db, generation, 'part', rid, FILE_MODEL, 60)


def test_diarized_token_usage_uncertain_and_rejected_attempts(client):
    generation = client.app.state.generation
    generation.key = 'test-only'
    rid = upload(client, project(client))
    with generation.store.db() as db:
        db.execute('BEGIN IMMEDIATE')
        first = reserve_audio_call(db, generation, 'chunk', rid, DIARIZED_MODEL, 10)
        mark_audio_uncertain(db, first)
        uncertain = generation.month_cost(db)
        assert uncertain > 0
        rejected = reserve_audio_call(db, generation, 'chunk', rid, DIARIZED_MODEL, 10)
        release_audio_call(db, rejected)
        assert generation.month_cost(db) == uncertain
        paid = reserve_audio_call(db, generation, 'chunk', rid, DIARIZED_MODEL, 10)
        settle_audio_call(db, paid, {'type':'tokens','input_tokens':100,'output_tokens':20})
        assert generation.month_cost(db) == pytest.approx(uncertain + .0008)
        assert db.execute("SELECT status FROM audio_call_costs WHERE id=?", (paid,)).fetchone()[0]=='estimated'
        detailed = reserve_audio_call(db,generation,'another',rid,DIARIZED_MODEL,10)
        settle_audio_call(db,detailed,{'type':'tokens','input_tokens':100,'output_tokens':20,
                                      'input_token_details':{'audio_tokens':80,'text_tokens':20}})
        assert tuple(db.execute('SELECT * FROM audio_token_usage WHERE call_id=?',(detailed,)).fetchone())==(detailed,100,80,20,20)
        assert generation.month_cost(db)==pytest.approx(uncertain+.0008+.00073)


def test_cloud_retranscription_charges_editor_and_rechecks_access(team, monkeypatch):
    import httpx
    from test_workflow import wav
    app, owner, manager, owner_id = team
    app.state.generation.key = 'test-only'
    headers = login(owner)
    pid = owner.post('/api/projects', json={'name':'Team'}, headers=headers).json()['id']
    rid = owner.post(f'/api/projects/{pid}/recordings', headers=headers,
                     json={'title':'Meeting','filename':'a.wav'}).json()['id']
    base = f'/api/recordings/{rid}'
    assert owner.put(base+'/source', content=wav(), headers=headers).is_success
    worker = {'Authorization':'Bearer worker-only'}
    task = owner.post('/api/worker/claim', json={'worker':'test'},headers=worker).json()
    worker['X-Lease-Id'] = task['lease_id']
    job = '/api/worker/jobs/' + task['job_id']
    assert owner.put(job+'/artifacts/audio.wav', content=wav(), headers=worker).is_success
    assert owner.post(job+'/complete', headers=worker, json={'duration':1,
        'segments':[{'start':0,'end':.5,'text':'one'}, {'start':.5,'end':1,'text':'two'}],
        'artifacts':[{'name':'audio.wav','kind':'audio','time':None}]}).is_success
    guest, guest_headers = invited(app, manager, owner_id, 'editor@example.com')
    member = f'/api/projects/{pid}/members'
    def role(value):
        assert owner.put(member, headers=headers,json={'role':value,'email':'editor@example.com'}).is_success
    def provider(*args, **kwargs):
        role('viewer')
        return httpx.Response(200,json={'text':'Uno'})
    monkeypatch.setattr('argon_recordings.chunk_tasks.httpx.post',provider)
    with closing(guest):
        role('editor')
        assert guest.post(base+'/retranscriptions',headers=guest_headers,
                          json={'provider':'openai','confirm_openai_charges':True}).is_success
        history = owner.get(base+'/corrections').json()
        assert {row['state'] for row in history} == {'proposed','failed'}
        with app.state.store.db() as db:
            assert [r[0] for r in db.execute('SELECT email FROM users JOIN audio_call_costs a ON users.id=a.requester')] == ['editor@example.com']
