import time
import httpx
from test_workflow import forward_to_api
import pytest
from argon_recordings.api import Settings, create_app
from argon_recordings.contracts import Segment
from argon_recordings.worker import run_once
from fastapi.testclient import TestClient
from test_workflow import AUTH, project, upload, claim, completion


def ready(c):
    pid = project(c)
    rid = upload(c, pid)
    job = claim(c)
    headers, body = completion(c, job)
    assert c.post(f'/api/worker/jobs/{job["job_id"]}/complete', headers=headers, json=body).status_code == 200
    sid = c.get(f'/api/recordings/{rid}/transcript').json()['segments'][0]['id']
    return pid, rid, sid


@pytest.fixture
def c(tmp_path):
    with TestClient(create_app(Settings(tmp_path, worker_token='synthetic-test-only', reserve=0))) as client:
        yield client


def queue(c, rid, sid):
    body = {'segment_id': sid, 'phrase': 'PostgreSQL', 'hint': 'Postgres', 'segment_ids': [sid]}
    r = c.post(f'/api/recordings/{rid}/corrections', json=body)
    assert r.status_code == 201, r.text
    return body


def test_candidates_scope_selection_and_review(c):
    pid, rid, sid = ready(c)
    _, other, other_sid = ready(c)
    body = {'segment_id': sid, 'phrase': 'PostgreSQL', 'hint': 'Postgres'}
    hits = c.post(f'/api/recordings/{rid}/correction-candidates', json=body).json()
    assert [h['id'] for h in hits] == [sid]
    assert c.post(f'/api/recordings/{rid}/corrections', json=dict(body, segment_ids=[other_sid])).status_code == 422
    queue(c, rid, sid)
    assert c.post(f'/api/recordings/{rid}/corrections', json=dict(body, segment_ids=[sid])).status_code == 409
    assert c.post('/api/worker/corrections/claim').status_code == 401
    job = c.post('/api/worker/corrections/claim', headers=AUTH).json()
    assert job['recording_id'] == rid
    upload(c, pid)
    assert claim(c) is None  # ASR and corrections share one heavy-work slot.
    h = dict(AUTH, **{'X-Lease-Id': job['lease_id']})
    url = f'/api/worker/corrections/{job["id"]}/complete'
    assert c.post(url, headers=h, json={'segments': [{'start': 0, 'end': 2, 'text': 'outside'}]}).status_code == 422
    proposal = {'segments': [{'start': 0, 'end': 1, 'text': 'Postgres deployment is ready.'}]}
    assert c.post(url, headers=h, json=proposal).status_code == 200
    assert 'PostgreSQL' in c.get(f'/api/recordings/{rid}/transcript').json()['segments'][0]['text']
    assert c.post(f'/api/recordings/{other}/corrections/{job["id"]}/accept').status_code == 409
    assert c.post(f'/api/recordings/{rid}/corrections/{job["id"]}/accept').status_code == 200
    hits = c.get('/api/search', params={'project_id': pid, 'q': 'Postgres', 'mode': 'keyword'}).json()
    assert len(hits) == 1
    assert c.get(f'/api/recordings/{rid}/corrections').json()[0]['original'].startswith('PostgreSQL')
    assert c.post(f'/api/recordings/{rid}/corrections/{job["id"]}/accept').status_code == 409


def test_expiry_dismissal_and_stale_revision(c):
    _, rid, sid = ready(c)
    queue(c, rid, sid)
    old = c.post('/api/worker/corrections/claim', headers=AUTH).json()
    with c.app.state.store.db() as db:
        db.execute('UPDATE corrections SET lease_until=? WHERE id=?', (time.time() - 1, old['id']))
    new = c.post('/api/worker/corrections/claim', headers=AUTH).json()
    url = f'/api/worker/corrections/{old["id"]}'
    h = dict(AUTH, **{'X-Lease-Id': old['lease_id']})
    assert c.get(url + '/audio', headers=h).status_code == 409
    assert c.post(url + '/complete', headers=h, json={'segments': [{'start': 0, 'end': 1, 'text': 'stale'}]}).status_code == 409
    h['X-Lease-Id'] = new['lease_id']
    assert c.post(url + '/complete', headers=h, json={'segments': [{'start': 0, 'end': 1, 'text': 'proposal'}]}).status_code == 200
    with c.app.state.store.db() as db:
        db.execute('UPDATE segments SET text=? WHERE id=?', ('A newer correction', sid))
    assert c.post(f'/api/recordings/{rid}/corrections/{old["id"]}/accept').status_code == 409
    assert c.post(f'/api/recordings/{rid}/corrections/{old["id"]}/dismiss').status_code == 200


def test_actual_retry_protocol_with_hint_and_crop(c, tmp_path):
    _, rid, sid = ready(c)
    with c.app.state.store.db() as db:
        db.execute('UPDATE segments SET start=.5 WHERE id=?', (sid,))
    queue(c, rid, sid)
    def forward(request):
        return forward_to_api(c, request)
    class Synthetic:
        def transcribe(self, audio, language, advance, hint=None):
            import wave
            with wave.open(str(audio)) as source:
                assert source.getnframes() == 8000
            assert hint == 'Postgres'
            assert language == 'es'
            advance(1)
            return [Segment(start=0, end=.5, text='Postgres')]
    with httpx.Client(base_url='http://testserver', headers=AUTH, transport=httpx.MockTransport(forward)) as transport:
        assert run_once(transport, Synthetic(), tmp_path)
    history = c.get(f'/api/recordings/{rid}/corrections').json()
    assert history[0]['state'] == 'proposed'
    assert history[0]['proposal'][0]['text'] == 'Postgres'
    assert history[0]['proposal'][0]['start'] == .5
    assert history[0]['proposal'][0]['end'] == 1


def test_hybrid_search_uses_semantics_and_remains_project_scoped(tmp_path):
    class SyntheticEmbeddings:
        configured = True
        def refresh(self, store, rid):
            pass
        def search(self, store, pid, q):
            with store.db() as db:
                return [dict(r) for r in db.execute('SELECT r.id AS recording_id,r.title,s.start,s.end,s.text FROM recordings r JOIN segments s ON s.recording_id=r.id WHERE r.project_id=?', (pid,))]
    with TestClient(create_app(Settings(tmp_path, worker_token='synthetic-test-only', reserve=0, embeddings=SyntheticEmbeddings()))) as c:
        pid, rid, _ = ready(c)
        other = project(c)
        assert c.get('/api/search', params={'project_id': pid, 'q': 'database release'}).json()[0]['recording_id'] == rid
        assert c.get('/api/search', params={'project_id': other, 'q': 'database release'}).json() == []
        assert c.get('/api/search', params={'project_id': pid, 'q': 'database release', 'mode': 'keyword'}).json() == []


def test_model_absence_is_explicit(c):
    pid = project(c)
    assert c.get('/api/search', params={'project_id': pid, 'q': 'algo', 'mode': 'semantic'}).status_code == 503
    assert c.get('/api/search', params={'project_id': pid, 'q': 'algo', 'mode': 'invalid'}).status_code == 422


def test_fuzzy_candidates_find_similar_misheard_words(c):
    _, rid, sid = ready(c)
    with c.app.state.store.db() as db:
        db.execute('UPDATE segments SET text=? WHERE id=?', ('Usamos postgre sequel para guardar los datos.', sid))
        db.execute('INSERT INTO segments VALUES(?,?,?,?,?,?)', ('similar', rid, .5, 1, 'El servidor de postgre sequal sigue activo.', '[]'))
        db.execute('INSERT INTO segments VALUES(?,?,?,?,?,?)', ('unrelated', rid, .5, 1, 'Mañana revisaremos las facturas pendientes.', '[]'))
    result = c.post(f'/api/recordings/{rid}/correction-candidates', json={'segment_id': sid, 'phrase': 'postgre sequel', 'hint': 'PostgreSQL'})
    assert result.status_code == 200
    assert {r['id'] for r in result.json()} == {sid, 'similar'}


def test_semantic_results_deduplicate_shared_jump_targets(c):
    import numpy as np
    from argon_recordings.embeddings import Embeddings
    pid, rid, _ = ready(c)
    class StoredOnly(Embeddings):
        def encode(self, texts, query=False):
            return [np.array([1, 0], dtype='<f4')]
    engine = StoredOnly('unused-explicit-test-profile')
    with c.app.state.store.db() as db:
        db.execute('INSERT INTO embedding_versions VALUES(?,?,?)', (rid, engine.model, 'test'))
        for text in ['best matching window', 'overlapping window at the same moment']:
            db.execute('INSERT INTO embeddings VALUES(?,?,?,?,?,?)', (rid, 0, 1, text, np.array([1, 0], dtype='<f4').tobytes(), engine.model))
    assert len(engine.search(c.app.state.store, pid, 'query')) == 1


def test_dismissing_running_retry_fences_publication(c):
    _, rid, sid = ready(c)
    queue(c, rid, sid)
    job = c.post('/api/worker/corrections/claim', headers=AUTH).json()
    assert c.post(f'/api/recordings/{rid}/corrections/{job["id"]}/dismiss').status_code == 200
    h = dict(AUTH, **{'X-Lease-Id': job['lease_id']})
    assert c.post(f'/api/worker/corrections/{job["id"]}/complete', headers=h, json={'segments': [{'start': 0, 'end': 1, 'text': 'cancelled'}]}).status_code == 409
    assert c.get(f'/api/recordings/{rid}/transcript').json()['segments'][0]['text'].startswith('PostgreSQL')


def test_retranscription_review_preserves_passages(c, tmp_path):
    _, rid, sid = ready(c)
    with c.app.state.store.db() as db:
        db.execute("UPDATE recordings SET language='auto',transcription_provider='openai',diarize=1 WHERE id=?", (rid,))
        db.execute("UPDATE segments SET end=.5 WHERE id=?", (sid,))
        db.execute("INSERT INTO segments VALUES(?,?,?,?,?,?)", ('second', rid, .5, 1, 'claims', '[]'))
    root = f'/api/recordings/{rid}'
    path = root + '/retranscriptions'
    before = c.get(root + '/transcript').json()['segments']
    response = c.post(path, json={'language': 'es'})
    assert response.status_code == 201, response.text
    assert response.json()['queued'] == 2
    review = path + '/' + response.json()['batch_id'] + '/review'
    assert c.post(path, json={'language': 'es'}).status_code == 409

    def forward(request):
        if request.url.path.endswith('/audio'):
            assert request.url.params.get('clip') == 'true'
        return forward_to_api(c, request)

    class Synthetic:
        def transcribe(self, audio, language, advance, hint=None):
            import wave
            with wave.open(str(audio)) as source:
                assert source.getnframes() == 8000
            assert language == 'es' and hint is None
            return [Segment(start=0, end=.5, text='reclamos')]

    with httpx.Client(base_url='http://testserver', headers=AUTH, transport=httpx.MockTransport(forward)) as transport:
        for _ in range(2):
            assert run_once(transport, Synthetic(), tmp_path)
    assert c.get(root + '/transcript').json()['segments'] == before
    rows = {r['segment_id']: r for r in c.get(root + '/corrections').json()}
    assert all(r['state'] == 'proposed' and r['requested_language'] == 'es' for r in rows.values()), rows
    selected = rows['second']['id']
    assert c.post(review, json={'accept': [selected, 'foreign']}).status_code == 409
    assert c.post(root + '/corrections/' + selected + '/accept').status_code == 409
    assert c.post(review, json={'accept': [selected]}).json() == {'accepted': 1}
    after = c.get(root + '/transcript').json()['segments']
    assert after[0] == before[0]
    assert after[1] == dict(before[1], text='reclamos')
    assert c.post(review, json={'accept': []}).status_code == 409


def test_retranscription_range_and_inflight_cancellation(c):
    _, rid, sid = ready(c)
    with c.app.state.store.db() as db:
        db.execute("UPDATE segments SET start=.5 WHERE id=?", (sid,))
        db.execute("INSERT INTO segments VALUES(?,?,?,?,?,?)", ('first', rid, 0, .5, 'Hello', '[]'))
    path = f'/api/recordings/{rid}/retranscriptions'
    for body in [{'language': 'unsupported'}, {'language': 'es', 'start': 3}, {'language': 'es', 'start': .5, 'end': .4}]:
        assert c.post(path, json=body).status_code == 422
    batch = c.post(path, json={'language': 'en', 'start': .5, 'end': .75}).json()
    assert batch['queued'] == 1
    job = c.post('/api/worker/corrections/claim', headers=AUTH).json()
    assert job['language'] == 'en' and job['segment_id'] == sid and job['end'] == 1
    review = path + '/' + batch['batch_id'] + '/review'
    assert c.post(review, json={'accept': [job['id']]}).status_code == 409
    assert c.post(review, json={'accept': []}).status_code == 200
    h = dict(AUTH, **{'X-Lease-Id': job['lease_id']})
    assert c.post(f'/api/worker/corrections/{job["id"]}/complete', headers=h,
                  json={'segments': [{'start': .5, 'end': 1, 'text': 'late'}]}).status_code == 409
    assert c.post(path, json={'language': 'es'}).status_code == 201


def test_retranscription_defaults_are_local_and_automatic(c):
    _, rid, _ = ready(c)
    root = f'/api/recordings/{rid}'
    assert c.post(root + '/retranscriptions', json={}).status_code == 201
    job = c.post('/api/worker/corrections/claim', headers=AUTH).json()
    assert job['language'] == 'auto' and job['provider'] == 'local'
    assert c.get(root).json()['language'] == 'es'


@pytest.mark.parametrize('language', ['auto', 'es'])
def test_cloud_retranscription_is_opt_in_and_sends_only_chosen_audio(c, monkeypatch, language):
    import io
    import wave
    _, rid, sid = ready(c)
    root = f'/api/recordings/{rid}'
    path = root + '/retranscriptions'
    body = {'provider': 'openai', 'language': language, 'start': .5}
    with c.app.state.store.db() as db:
        db.execute("UPDATE segments SET end=.5 WHERE id=?", (sid,))
        db.execute("INSERT INTO segments VALUES(?,?,?,?,?,?)", ('second', rid, .5, 1, 'claims', '[]'))
    assert c.post(path, json=body).status_code == 409
    body['confirm_openai_charges'] = True
    assert c.post(path, json=body).status_code == 409
    c.app.state.generation.key = 'test-only'
    calls = []

    def provider(url, *, headers, data, files, **options):
        with wave.open(io.BytesIO(files['file'][1].read())) as audio:
            calls.append((url, data, audio.getnframes()))
        assert c.post('/api/worker/corrections/claim', headers=AUTH).json() is None
        return httpx.Response(200, json={'text':'Reclamos.', 'usage':{'type':'duration','seconds':.5}})

    monkeypatch.setattr('argon_recordings.chunk_tasks.httpx.post', provider)
    batch = c.post(path, json=body).json()
    fields = {'model':'gpt-transcribe', 'response_format':'json'}
    if language == 'es':
        fields['languages[]'] = 'es'
    assert calls == [('https://api.openai.com/v1/audio/transcriptions', fields, 8000)]
    row, = c.get(root + '/corrections').json()
    assert row['state'] == 'proposed' and row['provider'] == 'openai'
    assert row['requested_language'] == language
    assert c.get(root + '/transcript').json()['segments'][1]['text'] == 'claims'
    assert c.post(path + '/' + batch['batch_id'] + '/review', json={'accept':[row['id']]}).is_success
    assert c.get(root + '/transcript').json()['segments'][1]['text'] == 'Reclamos.'
    with c.app.state.store.db() as db:
        assert db.execute("SELECT status FROM audio_call_costs WHERE chunk_id=?", (row['id'],)).fetchone()[0] == 'measured'


@pytest.mark.parametrize('outcome', ['cancel', 'network', 'rejected', 'budget'])
def test_paid_retranscription_stops_safely(c, monkeypatch, outcome):
    from test_ai_settings import config
    _, rid, sid = ready(c)
    root = f'/api/recordings/{rid}'
    generation = c.app.state.generation
    generation.key = 'test-only'
    if outcome == 'budget':
        config(generation, monthly_hard_usd=.00001)
    with c.app.state.store.db() as db:
        db.execute("UPDATE segments SET end=.5 WHERE id=?", (sid,))
        db.execute("INSERT INTO segments VALUES(?,?,?,?,?,?)", ('second', rid, .5, 1, 'claims', '[]'))
    calls = []

    def provider(*args, **kwargs):
        calls.append(1)
        if outcome == 'network':
            raise httpx.ReadTimeout('private details')
        if outcome == 'cancel':
            batch = c.get(root + '/corrections').json()[0]['batch_id']
            assert c.post(root + '/retranscriptions/' + batch + '/review', json={'accept':[]}).is_success
            return httpx.Response(200, json={'text':'Too late'})
        return httpx.Response(400)

    monkeypatch.setattr('argon_recordings.chunk_tasks.httpx.post', provider)
    assert c.post(root + '/retranscriptions', json={'provider':'openai','confirm_openai_charges':True}).is_success
    assert len(calls) == (0 if outcome == 'budget' else 1)
    history = c.get(root + '/corrections').json()
    assert {r['state'] for r in history} == {'dismissed' if outcome=='cancel' else 'failed'}
    assert 'private details' not in str(history)
    with c.app.state.store.db() as db:
        statuses = [r[0] for r in db.execute('SELECT status FROM audio_call_costs')]
        assert statuses == {'cancel':['estimated'],'network':['uncertain'],'rejected':['rejected'],'budget':[]}[outcome]
    assert c.post('/api/worker/corrections/claim', headers=AUTH).json() is None


def test_interrupted_cloud_batch_does_not_replay_or_claim_local_work(c):
    from argon_recordings.cloud_retranscription import recover_interrupted
    from argon_recordings.transcription_costs import FILE_MODEL, reserve_transcription
    _, rid, _ = ready(c)
    _, other, _ = ready(c)
    store = c.app.state.store
    generation = c.app.state.generation
    generation.key = 'test-only'
    for recording in (rid, other):
        assert c.post(f'/api/recordings/{recording}/retranscriptions', json={}).is_success
    with store.db() as db:
        db.execute("UPDATE corrections SET provider='openai',state='running' WHERE recording_id=?", (rid,))
        cid = db.execute('SELECT id FROM corrections WHERE recording_id=?', (rid,)).fetchone()[0]
        reserve_transcription(db, generation, cid, rid, None, FILE_MODEL, 1)
    recover_interrupted(store)
    with store.db() as db:
        assert db.execute('SELECT status FROM audio_call_costs').fetchone()[0] == 'uncertain'
        assert db.execute('SELECT state FROM corrections WHERE id=?', (cid,)).fetchone()[0] == 'failed'
    assert c.post('/api/worker/corrections/claim', headers=AUTH).json()['recording_id'] == other
