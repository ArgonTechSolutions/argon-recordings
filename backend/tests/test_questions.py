import json

import httpx
from fastapi.testclient import TestClient

from argon_recordings.api import Settings, create_app
from test_accounts import login, team
from test_workflow import client, upload, completion, claim
from test_search_corrections import ready

QUESTION = {'provider':'openai', 'question':'¿Está listo PostgreSQL?'}


def provider(monkeypatch, handler):
    original = httpx.AsyncClient
    monkeypatch.setattr(httpx, 'AsyncClient', lambda **kw: original(**kw, transport=httpx.MockTransport(handler)))


def response(ids):
    text = json.dumps({'answer':'Sí.', 'sources':ids})
    return httpx.Response(200, json={'status':'completed','usage':{'input_tokens':100,'output_tokens':30},
        'output':[{'type':'message','content':[{'type':'output_text','text':text}]}]})


def test_question_uses_only_selected_recording_and_real_citations(client, monkeypatch):
    pid, rid, _ = ready(client)
    upload(client, pid)
    task = claim(client)
    headers, body = completion(client, task)
    body['segments'][0]['text'] = 'PostgreSQL private unrelated information'
    assert client.post(f'/api/worker/jobs/{task["job_id"]}/complete', headers=headers,json=body).is_success
    path = f'/api/recordings/{rid}/questions'
    g = client.app.state.generation
    g.key = 'test-only'
    calls = []
    def respond(request):
        assert request.headers['authorization'] == 'Bearer test-only'
        payload = json.loads(request.content)
        assert not payload['store']
        assert 'unrelated' not in str(payload)
        assert len(json.loads(payload['input'][0]['content'])['excerpts']) == 1
        calls.append(request)
        return response([1,1] if len(calls) == 1 else [9])
    provider(monkeypatch, respond)
    assert client.get(path).json() == {'openai':True,'local':False}
    assert client.post(path, json=dict(QUESTION,provider='local')).status_code == 503
    assert client.post(path, json=dict(QUESTION,question='ausente')).json() == {'answer':'','sources':[]}
    assert client.post(path, json=QUESTION).json() == {'answer':'Sí.', 'sources':[
        {'start':0,'text':'PostgreSQL deployment is ready.','speakers':[]}]}
    assert client.post(path, json=QUESTION).status_code == 502
    with g.store.db() as db:
        assert g.month_cost(db) > 0
        assert db.execute('SELECT count(*) FROM report_generation').fetchone()[0] == 0
        db.execute('INSERT INTO ai_settings VALUES(1,?)', (json.dumps({'monthly_hard_usd':.000001}),))
    assert client.post(path, json=QUESTION).status_code == 429
    assert len(calls) == 2


def test_local_question_is_opt_in_and_never_sends_openai_key(tmp_path, monkeypatch):
    monkeypatch.setenv('RECORDINGS_LOCAL_LLM_URL','http://model:8000/v1/chat/completions')
    monkeypatch.setenv('RECORDINGS_LOCAL_LLM_MODEL','test-model')
    with TestClient(create_app(Settings(tmp_path, worker_token='synthetic-test-only', reserve=0))) as c:
        _, rid, _ = ready(c)
        c.app.state.generation.key = 'never-forward'
        path = f'/api/recordings/{rid}/questions'
        assert c.get(path).json()['local']
        def local(request):
            assert request.url.host == 'model'
            assert 'authorization' not in request.headers
            assert json.loads(request.content)['model'] == 'test-model'
            return httpx.Response(200,json={'choices':[{'message':{'content':'{"answer":"Sí","sources":[1]}'}}]})
        provider(monkeypatch, local)
        assert c.post(path, json=dict(QUESTION,provider='local')).json()['answer'] == 'Sí'
        with c.app.state.store.db() as db:
            assert c.app.state.generation.month_cost(db) == 0


def test_concurrent_correction_discards_answer(client, monkeypatch):
    _, rid, _ = ready(client)
    g = client.app.state.generation
    g.key = 'test-only'
    def respond(request):
        with g.store.db() as db:
            db.execute("UPDATE segments SET text='changed' WHERE recording_id=?",(rid,))
        return response([1])
    provider(monkeypatch, respond)
    assert client.post(f'/api/recordings/{rid}/questions',json=QUESTION).status_code == 409


def test_account_question_reserves_and_enforces_user_cap(team, monkeypatch):
    app, owner, manager, uid = team
    headers = login(owner)
    pid = owner.post('/api/projects', headers=headers, json={'name':'Team'}).json()['id']
    rid = owner.post(f'/api/projects/{pid}/recordings', headers=headers,
                     json={'title':'Voice', 'filename':'test.wav'}).json()['id']
    path = f'/api/recordings/{rid}/questions'
    app.state.generation.key = 'test-only'
    with manager.store.db() as db:
        db.execute("UPDATE recordings SET sha256=?,duration=1,status='ready' WHERE id=?", ('a'*64,rid))
        db.execute("INSERT INTO segments VALUES('s',?,0,1,'PostgreSQL','[]')", (rid,))
        db.execute("INSERT INTO segment_search VALUES('PostgreSQL','s',?)", (rid,))
        db.execute('INSERT INTO ai_user_caps VALUES(?,0)', (uid,))
    assert owner.post(path, headers=headers, json=QUESTION).status_code == 429
    with manager.store.db() as db:
        db.execute('UPDATE ai_user_caps SET cap=1 WHERE user_id=?', (uid,))
    def respond(request):
        from argon_recordings.ai_settings import monthly_usage
        with manager.store.db() as db:
            assert monthly_usage(app.state.generation, db, uid).pending_usd > 0
        return response([1])
    provider(monkeypatch, respond)
    assert owner.post(path, headers=headers, json=QUESTION).status_code == 200
    usage = owner.get('/api/account/usage').json()
    assert usage['usage_usd'] > 0 and usage['pending_usd'] == 0
