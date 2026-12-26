"""Synthetic inference validates durable distributed protocol, not model accuracy."""
import hashlib
import io
import json
import subprocess
import time
import wave
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import patch

import httpx
from test_workflow import forward_to_api
import pytest
from fastapi.testclient import TestClient

from argon_recordings.api import Settings, create_app
from argon_recordings.chunk_audio import plan, reconcile
from argon_recordings.contracts import Segment
from argon_recordings.worker import _check_chunk_completion, crop_audio, run_once
from test_workflow import project, upload

TOKENS = {'one':'synthetic-one','two':'synthetic-two'}


@pytest.mark.parametrize('dedicated', [False, True])
def test_openai_transcription_uses_coordinator_key_and_publishes_diarization(tmp_path, monkeypatch, dedicated):
    monkeypatch.setenv('OPENAI_API_KEY','synthetic-transcription-key')
    tokens = {**TOKENS, 'prepare':'synthetic-preparer'} if dedicated else TOKENS
    app = create_app(Settings(tmp_path/'data',worker_tokens=tokens,worker_limit=2,reserve=0))
    calls=[]

    class Response:
        is_error=False
        status_code=200
        def __init__(self, payload): self.payload=payload
        def json(self): return self.payload

    def openai_post(url, *, headers, data, files, timeout, trust_env, follow_redirects):
        assert url == 'https://api.openai.com/v1/audio/transcriptions'
        assert headers['Authorization'] == 'Bearer synthetic-transcription-key'
        assert timeout.read == 300
        assert trust_env is False and follow_redirects is False
        calls.append((dict(data),files['file'][0],files['file'][2],files['file'][1].read()))
        return Response({'segments':[{'start':0,'end':0,'text':''},{'start':.25,'end':1.5,'text':'API transcript','speaker':'speaker_0'}]})

    monkeypatch.setattr('argon_recordings.chunk_tasks.httpx.post',openai_post)
    with TestClient(app) as client:
        pid=project(client)
        response=client.post(f'/api/projects/{pid}/recordings',json={
            'title':'API capture','filename':'capture.wav','language':'es' if dedicated else 'en',
            'transcription_provider':'openai','diarize':True,
        })
        assert response.status_code==201,response.text
        rid=response.json()['id']
        assert response.json()['transcription_provider']=='openai'
        assert response.json()['diarize'] is True
        assert client.get('/api/health').json()['transcription_api_available'] is True
        assert client.put(f'/api/recordings/{rid}/source',content=pcm(240)).status_code==200
        assert app.state.store.claim('legacy',legacy=True) is None
        def forward(request):
            response=forward_to_api(client, request)
            assert response.status_code < 400,response.text
            return response
        headers = {'Authorization':'Bearer synthetic-preparer'} if dedicated else auth('one')
        if dedicated:
            assert client.post('/api/worker/inference/claim',headers=headers,json={}).status_code==403
            assert app.state.store.claim('one') is None
        with httpx.Client(base_url='http://testserver',headers=headers,transport=httpx.MockTransport(forward)) as transport:
            assert run_once(transport,None,tmp_path,preparation_only=dedicated)
            if dedicated:
                assert not run_once(transport,None,tmp_path,preparation_only=True)
                health=client.get('/api/health').json()
                assert health['preparation_online'] and health['workers_online']==0
        recording=client.get(f'/api/recordings/{rid}').json()
        assert recording['status']=='ready'
        assert recording['has_video'] is False
        assert len(calls)==1
        with app.state.store.db() as db:
            assert db.execute('SELECT openai_audio_mode FROM preparations WHERE job_id=(SELECT id FROM jobs WHERE recording_id=?)',(rid,)).fetchone()[0]=='full'
            chunks=db.execute('SELECT state,start,end FROM chunks WHERE job_id=(SELECT id FROM jobs WHERE recording_id=?) ORDER BY ordinal',(rid,)).fetchall()
            assert len(chunks)==2 and all(row['state']=='completed' for row in chunks)
            assert max(row['end'] for row in chunks)==240
        assert calls[0][0]=={'model':'gpt-4o-transcribe-diarize','response_format':'diarized_json','chunking_strategy':'auto','language':'es' if dedicated else 'en'}
        assert calls[0][1:3]==('audio.mp3','audio/mpeg')
        mp3=tmp_path/'captured.mp3'; mp3.write_bytes(calls[0][3])
        probe=subprocess.run(['ffprobe','-v','error','-show_entries','format=duration','-of','json',str(mp3)],
                             check=True,capture_output=True,text=True)
        assert abs(float(json.loads(probe.stdout)['format']['duration'])-240)<.2
        transcript=client.get(f'/api/recordings/{rid}/transcript').json()
        assert transcript['segments'][0]['text']=='API transcript'
        speakers=client.get(f'/api/recordings/{rid}/speakers').json()
        assert speakers['model']=='openai:gpt-4o-transcribe-diarize'
        assert speakers['turns']==[{'start':.25,'end':1.5,'speaker':'speaker-0'}]


@pytest.mark.parametrize("local_failure",[False,True])
def test_openai_full_audio_retry_reuses_persisted_mode(tmp_path, monkeypatch, local_failure):
    from argon_recordings import chunk_tasks
    original = chunk_tasks.api_passages
    if local_failure:
        def fail(*args):
            raise ValueError("interrupted validation")
        monkeypatch.setattr(chunk_tasks,"api_passages",fail)
    monkeypatch.setenv('OPENAI_API_KEY','synthetic-transcription-key')
    app=create_app(Settings(tmp_path/'data',worker_tokens=TOKENS,reserve=0))
    requests=[]
    class Response:
        def __init__(self,error=False):
            self.is_error=error
            self.status_code=500 if error else 200
        def json(self): return {'segments':[{'start':.1,'end':.3,'text':'retry evidence','speaker':'speaker_0'}]}
    def openai_post(url, *, headers, data, files, timeout, trust_env, follow_redirects):
        requests.append(files['file'][1].read())
        return Response(error=not local_failure and len(requests)==1)
    monkeypatch.setattr('argon_recordings.chunk_tasks.httpx.post',openai_post)
    with TestClient(app) as client:
        pid=project(client)
        recording=client.post(f'/api/projects/{pid}/recordings',json={
            'title':'Retry API diarization','filename':'capture.wav','language':'en',
            'transcription_provider':'openai','diarize':True,
        }).json()
        rid=recording['id']
        assert client.put(f'/api/recordings/{rid}/source',content=pcm(3)).status_code==200
        def forward(request):
            return forward_to_api(client, request)
        with httpx.Client(base_url='http://testserver',headers=auth('one'),transport=httpx.MockTransport(forward)) as transport:
            assert run_once(transport,None,tmp_path)
        assert client.get(f'/api/recordings/{rid}').json()['status']=='failed'
        with app.state.store.db() as db:
            mode=db.execute('SELECT openai_audio_mode FROM preparations WHERE job_id=(SELECT id FROM jobs WHERE recording_id=?)',(rid,)).fetchone()[0]
        assert mode=='full'
        monkeypatch.setattr(chunk_tasks,"api_passages",original)
        retried=client.post(f'/api/recordings/{rid}/retry',params={'confirm_openai_charges':'true'})
        assert retried.status_code==200,retried.text
        assert client.get(f'/api/recordings/{rid}').json()['status']=='ready'
        if local_failure:
            assert len(requests)==1
            with app.state.store.db() as db:
                assert db.execute('SELECT count(*) FROM audio_call_costs').fetchone()[0]==1
                assert '_openai_response' not in db.execute('SELECT result FROM chunks').fetchone()[0]
        else:
            assert len(requests)==2 and requests[0]==requests[1]
        with app.state.store.db() as db:
            assert db.execute('SELECT openai_audio_mode FROM preparations WHERE job_id=(SELECT id FROM jobs WHERE recording_id=?)',(rid,)).fetchone()[0]=='full'


def test_openai_transcription_requires_configured_key(tmp_path, monkeypatch):
    monkeypatch.delenv('OPENAI_API_KEY',raising=False)
    app=create_app(Settings(tmp_path,worker_tokens=TOKENS,reserve=0))
    with TestClient(app) as client:
        pid=project(client)
        response=client.post(f'/api/projects/{pid}/recordings',json={
            'title':'API capture','filename':'capture.webm','transcription_provider':'openai',
        })
        assert response.status_code==409
        assert client.get(f'/api/projects/{pid}/recordings').json()==[]
        assert client.get('/api/health').json()['transcription_api_available'] is False


def test_openai_plain_transcription_sends_language_and_publishes_clip_text(tmp_path, monkeypatch):
    monkeypatch.setenv('OPENAI_API_KEY','synthetic-transcription-key')
    app=create_app(Settings(tmp_path/'data',worker_tokens=TOKENS,reserve=0,chunk_seconds=600))
    requests=[]
    class Response:
        is_error=False
        status_code=200
        def json(self): return {'text':'The complete unaligned transcript'}
    def openai_post(url, *, headers, data, files, timeout, trust_env, follow_redirects):
        requests.append((dict(data),files['file'][0],files['file'][2],files['file'][1].read()))
        return Response()
    monkeypatch.setattr('argon_recordings.chunk_tasks.httpx.post',openai_post)
    with TestClient(app) as client:
        pid=project(client)
        recording=client.post(f'/api/projects/{pid}/recordings',json={
            'title':'Plain API transcript','filename':'capture.wav','language':'es','transcription_provider':'openai',
        }).json()
        rid=recording['id']
        assert client.put(f'/api/recordings/{rid}/source',content=pcm(201)).status_code==200
        def forward(request):
            response=forward_to_api(client, request)
            assert response.status_code < 400,response.text
            return response
        with httpx.Client(base_url='http://testserver',headers=auth('one'),transport=httpx.MockTransport(forward)) as transport:
            assert run_once(transport,None,tmp_path)
        assert client.get(f'/api/recordings/{rid}').json()['status']=='ready'
        assert len(requests)==2
        for call in requests:
            assert call[:3]==({'model':'gpt-transcribe','response_format':'json','languages[]':'es'},'audio.wav','audio/wav')
        transcript=client.get(f'/api/recordings/{rid}/transcript').json()['segments']
        assert [segment['text'] for segment in transcript] == ['The complete unaligned transcript'] * 2
        assert [(segment['start'], segment['end']) for segment in transcript] == [(0,180),(180,201)]


def test_openai_diarization_clip_ids_do_not_collide_above_32_speakers(tmp_path, monkeypatch):
    monkeypatch.setenv('OPENAI_API_KEY','synthetic-transcription-key')
    app=create_app(Settings(tmp_path/'data',worker_tokens=TOKENS,worker_limit=2,reserve=0,
                            chunk_seconds=30,overlap_seconds=2))
    calls=[]
    class Response:
        is_error=False
        status_code=200
        def json(self):
            segments=[{'start':index*.05,'end':index*.05+.03,'text':f'turn {index}',
                       'speaker':f'speaker_{index}'} for index in range(40)]
            return {'segments':segments}
    def openai_post(url, *, headers, data, files, timeout, trust_env, follow_redirects):
        calls.append(files['file'][0])
        return Response()
    monkeypatch.setattr('argon_recordings.chunk_tasks.httpx.post',openai_post)
    monkeypatch.setattr('argon_recordings.chunk_tasks.build_diarization_mp3',lambda *args: None)
    with TestClient(app) as client:
        pid=project(client)
        recording=client.post(f'/api/projects/{pid}/recordings',json={
            'title':'Long API diarization','filename':'capture.webm','language':'en',
            'transcription_provider':'openai','diarize':True,
        }).json()
        rid=recording['id']
        assert client.put(f'/api/recordings/{rid}/source',content=b'synthetic source').status_code==200
        def fake_extract(source,output):
            audio=output/'audio.wav'; audio.write_bytes(pcm(70))
            return 70,audio,[{'name':'audio.wav','kind':'audio','time':None}],False,True
        def forward(request):
            return forward_to_api(client, request)
        with httpx.Client(base_url='http://testserver',headers=auth('one'),transport=httpx.MockTransport(forward)) as transport:
            with patch('argon_recordings.worker.extract',fake_extract):
                assert run_once(transport,None,tmp_path)
        speaker_snapshot=client.get(f'/api/recordings/{rid}/speakers').json()
        ids={turn['speaker'] for turn in speaker_snapshot['turns']}
        assert len(calls)==3
        assert len(ids)==120
        assert speaker_snapshot['model']=='openai:gpt-4o-transcribe-diarize:per-clip-identities'
        with app.state.store.db() as db:
            assert db.execute('SELECT openai_audio_mode FROM preparations WHERE job_id=(SELECT id FROM jobs WHERE recording_id=?)',(rid,)).fetchone()[0]=='clips'


def auth(worker, lease=None):
    value = {'Authorization':'Bearer '+TOKENS[worker]}
    if lease:
        value['X-Lease-Id'] = lease
    return value


def pcm(duration):
    output = io.BytesIO()
    with wave.open(output,'wb') as audio:
        audio.setnchannels(1); audio.setsampwidth(2); audio.setframerate(16000)
        audio.writeframes(b'\0\0'*round(16000*duration))
    return output.getvalue()


def word(start,end,text):
    return dict(start=start,end=end,word=text,probability=.9)


def result(start,end,text):
    return {'segments':[dict(start=start,end=end,text=text,words=[word(start,end,text)])]}


@pytest.fixture
def prepared(tmp_path):
    app = create_app(Settings(tmp_path/'data',worker_tokens=TOKENS,worker_limit=2,reserve=0))
    with TestClient(app) as client:
        rid = upload(client,project(client))
        job = client.post('/api/worker/tasks/claim',headers=auth('one')).json()
        audio = tmp_path/'audio.wav'; audio.write_bytes(pcm(370))
        _, chunks = plan(audio)
        headers = auth('one',job['lease_id']); jid = job['job_id']
        assert client.put(f'/api/worker/jobs/{jid}/artifacts/audio.wav',headers=headers,content=audio.read_bytes()).status_code == 200
        manifest = []
        for index,item in enumerate(chunks):
            path = tmp_path/f'{index}.wav'; crop_audio(audio,path,item['start'],item['end']); payload=path.read_bytes()
            assert client.put(f'/api/worker/jobs/{jid}/chunks/{index}',headers=headers,content=payload).status_code == 200
            manifest.append({**item,'bytes':len(payload),'sha256':hashlib.sha256(payload).hexdigest()})
        body = {'duration':370,'artifacts':[{'name':'audio.wav','kind':'audio'}],'chunks':manifest}
        response = client.post(f'/api/worker/jobs/{jid}/prepare',headers=headers,json=body)
        assert response.status_code == 200,response.text
        assert client.post(f'/api/worker/jobs/{jid}/prepare',headers=headers,json=body).status_code == 200
        yield client,rid,jid,headers,body


def claim(client,worker):
    response=client.post('/api/worker/tasks/claim',headers=auth(worker))
    assert response.status_code==200,response.text
    return response.json()


def test_worker_persists_safe_chunk_rejection_and_preserves_completed_work(prepared, tmp_path):
    client, rid, jid, _, _ = prepared
    first = claim(client, 'one')
    assert client.post(f"/api/worker/chunks/{first['id']}/complete",
                       headers=auth('one', first['lease_id']), json=result(0, 1, 'valid')).status_code == 200

    class OverlappingWords:
        def transcribe(self, audio, language, advance):
            return [Segment(start=0, end=2, text='private transcript',
                            words=[word(0, 1, 'private'), word(.5, 1.5, 'transcript')])]

    def forward(request):
        return forward_to_api(client, request)

    message = 'Chunk result rejected (HTTP 422): Word timeline overlaps excessively or is unordered'
    with httpx.Client(base_url='http://testserver', headers=auth('one'),
                      transport=httpx.MockTransport(forward)) as transport:
        for _ in range(3):
            with pytest.raises(RuntimeError, match='Word timeline overlaps excessively or is unordered'):
                run_once(transport, OverlappingWords(), tmp_path)
    with client.app.state.store.db() as db:
        assert db.execute('SELECT state FROM chunks WHERE id=?', (first['id'],)).fetchone()['state'] == 'completed'
        failed = db.execute("SELECT error,attempts FROM chunks WHERE job_id=? AND state='failed'", (jid,)).fetchone()
        assert failed['error'] == message and failed['attempts'] == 3
    recording = client.get(f'/api/recordings/{rid}').json()
    assert recording['status'] == 'failed' and recording['error'] == message


def test_local_diarization_queue_full_does_not_rollback_ready_transcript(prepared):
    client,rid,jid,_,_=prepared
    with client.app.state.store.db() as db:
        db.execute('UPDATE recordings SET diarize=1 WHERE id=?',(rid,))
        for index in range(32):
            db.execute('INSERT INTO diarization_jobs(id,recording_id,reference,options,cache_key,state,created,model) VALUES(?,?,?,?,?,?,?,?)',
                       (f'queued-{index}',rid,'{}','{}',f'queue-cache-{index}','queued',time.time(),'synthetic'))
        pending=db.execute("SELECT id FROM chunks WHERE job_id=? AND state='queued' ORDER BY ordinal",(jid,)).fetchall()
    for _ in pending:
        task=claim(client,'one')
        response=client.post(f"/api/worker/chunks/{task['id']}/complete",
                             headers=auth('one',task['lease_id']),json=result(0,1,'valid local transcript'))
        assert response.status_code==200,response.text
    assert client.get(f'/api/recordings/{rid}').json()['status']=='ready'
    assert client.get(f'/api/recordings/{rid}/transcript').json()['segments']
    with client.app.state.store.db() as db:
        failed=db.execute("SELECT state,error FROM diarization_jobs WHERE recording_id=? AND error='Speaker task queue is full'",(rid,)).fetchone()
        assert failed and failed['state']=='failed'


@pytest.mark.parametrize('body, expected', [
    ({'detail': 'Chunk timestamps must be local and ordered'}, 'Chunk timestamps must be local and ordered'),
    ({'detail': [{'input': 'private transcript', 'msg': 'private credential'}]}, 'Transcript schema validation failed'),
    ({'detail': 'private credential'}, 'Unrecognized validation response'),
    (['private transcript'], 'Unrecognized validation response'),
    ('not JSON: private credential', 'Unrecognized validation response'),
])
def test_chunk_rejection_does_not_reflect_arbitrary_response(body, expected):
    kwargs = {'content': body} if isinstance(body, str) else {'json': body}
    response = httpx.Response(422, request=httpx.Request('POST', 'http://testserver/complete'), **kwargs)
    with pytest.raises(RuntimeError) as error:
        _check_chunk_completion(response)
    assert str(error.value) == 'Chunk result rejected (HTTP 422): ' + expected


def test_chunk_completion_keeps_other_http_errors_and_success():
    request = httpx.Request('POST', 'http://testserver/complete')
    _check_chunk_completion(httpx.Response(200, request=request))
    with pytest.raises(httpx.HTTPStatusError):
        _check_chunk_completion(httpx.Response(409, request=request))


def test_parallel_capacity_fencing_atomic_publication(prepared):
    client,rid,jid,headers,body=prepared
    first=claim(client,'one'); second=claim(client,'two')
    assert first['id'] != second['id']
    assert claim(client,'one') is None
    assert client.post('/api/worker/corrections/claim',headers=auth('two')).json() is None
    assert client.get(f"/api/worker/chunks/{first['id']}/audio",headers=auth('two',first['lease_id'])).status_code==403
    assert client.get(f'/api/recordings/{rid}/media/audio.wav').status_code==404
    assert client.get(f'/api/recordings/{rid}/transcript').json()['segments']==[]
    assert client.put(f'/api/worker/jobs/{jid}/chunks/0',headers=headers,content=b'replace').status_code==409
    for worker,job in [('one',first),('two',second)]:
        url=f"/api/worker/chunks/{job['id']}/complete"
        # Word at the center of the owned core, expressed in local crop time.
        start=(job['core_start']+job['core_end'])/2-job['start']
        payload=result(start,start+.2,' hola')
        assert client.post(url,headers=auth(worker,job['lease_id']),json=payload).status_code==200
        assert client.post(url,headers=auth(worker,job['lease_id']),json=payload).status_code==200
        assert client.post(url,headers=auth(worker,job['lease_id']),json=result(start,start+.2,' changed')).status_code==409
    while job:=claim(client,'one'):
        start=(job['core_start']+job['core_end'])/2-job['start']
        assert client.post(f"/api/worker/chunks/{job['id']}/complete",headers=auth('one',job['lease_id']),json=result(start,start+.2,' hola')).status_code==200
    recording=client.get(f'/api/recordings/{rid}').json()
    assert recording['status']=='ready' and recording['job']['progress']==1
    segments=client.get(f'/api/recordings/{rid}/transcript').json()['segments']
    assert len(segments)==5
    assert [s['start'] for s in segments]==sorted(s['start'] for s in segments)
    assert client.get(f'/api/recordings/{rid}/media/audio.wav').status_code==200
    with client.app.state.store.db() as db:
        assert db.execute('SELECT count(*) FROM artifacts WHERE recording_id=?',(rid,)).fetchone()[0]==1


def test_expiry_reclaims_only_lost_chunk(prepared):
    client,rid,jid,headers,body=prepared
    old=claim(client,'one')
    with client.app.state.store.db() as db:
        db.execute('UPDATE chunks SET lease_until=? WHERE id=?',(time.time()-1,old['id']))
    new=claim(client,'two')
    assert new['id']==old['id'] and new['lease_id']!=old['lease_id']
    url=f"/api/worker/chunks/{old['id']}"
    assert client.get(url+'/audio',headers=auth('one',old['lease_id'])).status_code in (403,409)
    assert client.post(url+'/complete',headers=auth('one',old['lease_id']),json=result(0,1,'stale')).status_code in (403,409)
    assert client.get(url+'/audio',headers=auth('two',new['lease_id'])).status_code==200
    # Independent Store reopening keeps preparation and result/lease identity.
    from argon_recordings.store import Store
    reopened=Store(client.app.state.store.root)
    with reopened.db() as db:
        assert db.execute('SELECT lease_id FROM chunks WHERE id=?',(old['id'],)).fetchone()[0]==new['lease_id']


def test_overlap_preserves_intentional_repeat_and_removes_shifted_duplicate():
    rows=[dict(start=0,end=182,core_start=0,core_end=180,boundary=False,segments=result(177.7,178.1,' yes')['segments']),
          dict(start=178,end=360,core_start=180,core_end=360,boundary=False,segments=result(182.1,182.3,' yes')['segments']),
          dict(start=168,end=192,core_start=178,core_end=182,boundary=True,segments=[dict(start=177.8,end=182.2,text='yes yes yes',words=[word(177.8,178.3,' yes'),word(180,180.4,' yes'),word(181.7,182.2,' yes')])])]
    segments=reconcile(rows)
    words=[w for s in segments for w in s.words]
    assert len(words)==4  # only overlapping 177.8 duplicate removed; repeats remain
    assert len([w for w in words if w.start>=180])==3


def test_empty_boundary_cannot_drop_original_words():
    rows=[dict(start=0,end=182,core_start=0,core_end=180,boundary=False,segments=result(179,179.3,' keep')['segments']),
          dict(start=168,end=192,core_start=178,core_end=182,boundary=True,segments=[])]
    assert [w.word for s in reconcile(rows) for w in s.words] == [' keep']


def test_pause_aware_cut_near_quiet_window(tmp_path):
    path=tmp_path/'tone.wav'
    with wave.open(str(path),'wb') as audio:
        audio.setnchannels(1);audio.setsampwidth(2);audio.setframerate(16000)
        audio.writeframes(b'\x10\x10'*16000*178+b'\0\0'*16000+b'\x10\x10'*16000*191)
    duration,chunks=plan(path)
    assert duration==370 and 178<=chunks[0]['core_end']<179
    assert chunks[0]['end']==chunks[0]['core_end']+2
    assert chunks[-1]['boundary'] and chunks[3]['end']-chunks[3]['start']==24


def test_concurrent_claims_one_per_identity_and_global_limit(prepared):
    client,*_=prepared
    with ThreadPoolExecutor(max_workers=4) as pool:
        values=list(pool.map(lambda worker:(worker,claim(client,worker)),['one','one','two','two']))
    winners=[(worker,job) for worker,job in values if job]
    assert len(winners)==2 and {worker for worker,_ in winners}=={'one','two'}
    assert len({job['id'] for _,job in winners})==2


def test_preparation_rejects_audio_mismatch_and_coverage_gaps(prepared):
    client,rid,jid,headers,body=prepared
    other=upload(client,project(client,'Other'))
    job=client.app.state.store.claim('one'); jid=job['job_id']; headers=auth('one',job['lease_id'])
    payload=pcm(30)
    assert client.put(f'/api/worker/jobs/{jid}/artifacts/audio.wav',headers=headers,content=payload).status_code==200
    mutated=payload[:-2]+b'\x01\x01'
    assert client.put(f'/api/worker/jobs/{jid}/chunks/0',headers=headers,content=mutated).status_code==200
    chunk=dict(start=0,end=30,core_start=0,core_end=30,boundary=False,bytes=len(mutated),sha256=hashlib.sha256(mutated).hexdigest())
    manifest=dict(duration=30,artifacts=[dict(name='audio.wav',kind='audio')],chunks=[chunk])
    response=client.post(f'/api/worker/jobs/{jid}/prepare',headers=headers,json=manifest)
    assert response.status_code==422 and 'retained source' in response.text
    assert client.put(f'/api/worker/jobs/{jid}/chunks/0',headers=headers,content=payload).status_code==200
    chunk['sha256']=hashlib.sha256(payload).hexdigest();chunk['core_start']=1
    assert client.post(f'/api/worker/jobs/{jid}/prepare',headers=headers,json=manifest).status_code==422
    chunk['core_start']=0
    tiny={**manifest,'chunks':[{**chunk,'core_end':15},{**chunk,'core_start':15}]}
    response=client.post(f'/api/worker/jobs/{jid}/prepare',headers=headers,json=tiny)
    assert response.status_code==422 and 'pause window' in response.text
    assert client.post(f'/api/worker/jobs/{jid}/prepare',headers=headers,json=manifest).status_code==200
    with client.app.state.store.db() as db:
        assert db.execute('SELECT count(*) FROM chunks WHERE job_id=?',(jid,)).fetchone()[0]==1


@pytest.mark.parametrize('legacy_failure', [False, True])
def test_boundary_omission_preserves_cores_and_recovers_saved_results(prepared, legacy_failure):
    from contextlib import nullcontext
    from unittest.mock import patch
    client,rid,jid,headers,body=prepared
    failure = patch('argon_recordings.chunk_tasks.reconcile', side_effect=ValueError('Boundary retry left an uncovered original word')) if legacy_failure else nullcontext()
    with failure:
        while job:=claim(client,'one'):
            payload=result(179,179.3,' keep') if not job['boundary'] and job['ordinal']==0 else {'segments':[]}
            response=client.post(f"/api/worker/chunks/{job['id']}/complete",headers=auth('one',job['lease_id']),json=payload)
            assert response.status_code==200,response.text
    if legacy_failure:
        assert client.get(f'/api/recordings/{rid}').json()['status']=='failed'
        with client.app.state.store.db() as db:
            before=[tuple(r) for r in db.execute('SELECT id,attempts,result_sha FROM chunks WHERE job_id=? ORDER BY ordinal',(jid,))]
        response=client.post(f'/api/recordings/{rid}/retry')
        assert response.status_code==200,response.text
        with client.app.state.store.db() as db:
            after=[tuple(r) for r in db.execute('SELECT id,attempts,result_sha FROM chunks WHERE job_id=? ORDER BY ordinal',(jid,))]
        assert before==after  # No new inference or result mutation needed.
        assert client.post(f'/api/recordings/{rid}/retry').status_code==409
    assert client.get(f'/api/recordings/{rid}').json()['status']=='ready'
    transcript=client.get(f'/api/recordings/{rid}/transcript').json()
    assert [w['word'] for s in transcript['segments'] for w in s['words']]==[' keep']
    assert claim(client,'one') is None


def test_shifted_boundary_falls_back_only_for_affected_cut():
    rows=[dict(start=0,end=182,core_start=0,core_end=180,boundary=False,segments=result(179,179.3,' keep')['segments']),
          dict(start=178,end=362,core_start=180,core_end=360,boundary=False,segments=result(359,359.3,' core')['segments']),
          dict(start=168,end=192,core_start=178,core_end=182,boundary=True,segments=result(181,181.3,' shifted')['segments']),
          dict(start=348,end=372,core_start=358,core_end=362,boundary=True,segments=result(359,359.3,' improved')['segments'])]
    assert [w.word for s in reconcile(rows) for w in s.words]==[' keep',' improved']


@pytest.mark.parametrize('words',[
    [word(0,600,' same')]*1000,
    [word(0,1,' same')]*1000,
    [word(0,0,' same')]*1000,
    [word(0,1,' same'),word(.1,.5,' again')],
])
def test_reconciliation_rejects_amplifying_word_timelines(words):
    row=dict(start=0,end=600,core_start=0,core_end=600,boundary=False,
             segments=[dict(start=0,end=600,text='same',words=words)])
    with pytest.raises(ValueError):
        reconcile([row])


def test_reconciliation_allows_small_neighbor_word_overlap():
    words=[word(0,.3,' yes'),word(.2,.5,' yes'),word(.5,.7,' again')]
    row=dict(start=0,end=1,core_start=0,core_end=1,boundary=False,
             segments=[dict(start=0,end=1,text='yes yes again',words=words)])
    assert len(reconcile([row])[0].words)==3


def test_api_rejects_amplifying_result_without_accepting_lease(prepared):
    client,*_=prepared
    job=claim(client,'one')
    payload={'segments':[dict(start=0,end=180,text='same',words=[word(0,180,' same')]*1000)]}
    response=client.post(f"/api/worker/chunks/{job['id']}/complete",headers=auth('one',job['lease_id']),json=payload)
    assert response.status_code==422
    with client.app.state.store.db() as db:
        row=db.execute('SELECT state,result FROM chunks WHERE id=?',(job['id'],)).fetchone()
        assert row['state']=='running' and row['result'] is None


def test_child_heartbeat_refreshes_truthful_aggregate_coverage(prepared):
    client,rid,jid,*_=prepared
    job=claim(client,'one')
    with client.app.state.store.db() as db:
        db.execute('UPDATE job_progress SET updated=0 WHERE job_id=?',(jid,))
    response=client.post(f"/api/worker/chunks/{job['id']}/heartbeat",headers=auth('one',job['lease_id']),json={'progress':.5,'stage':'Transcribing chunk'})
    assert response.status_code==200
    recording=client.get(f'/api/recordings/{rid}').json()
    assert recording['job']['updated_at']>0
    progress=recording['job']['transcription']
    assert progress['audio_processed_seconds']==0 and progress['audio_total_seconds']==370
    assert progress['eta_seconds'] is None
    payload=result(1,1.2,' done')
    assert client.post(f"/api/worker/chunks/{job['id']}/complete",headers=auth('one',job['lease_id']),json=payload).status_code==200
    progress=client.get(f'/api/recordings/{rid}').json()['job']['transcription']
    assert progress['audio_processed_seconds']==180 and progress['passages']==1


def test_preparation_is_independent_from_an_active_inference_lease(tmp_path):
    app = create_app(Settings(tmp_path/'data', worker_tokens={**TOKENS, 'prepare':'synthetic-preparer'}, reserve=0))
    with TestClient(app) as client:
        pid = project(client)
        first = upload(client,pid,pcm(2))
        headers = {'Authorization':'Bearer synthetic-preparer'}
        with httpx.Client(base_url='http://testserver',headers=headers,
                         transport=httpx.MockTransport(lambda req: forward_to_api(client,req))) as transport:
            assert run_once(transport,None,tmp_path,preparation_only=True)
            assert not run_once(transport,None,tmp_path,preparation_only=True)
        assert client.get('/api/recordings/'+first).json()['job']['state']=='prepared'
        claim = '/api/worker/tasks/claim'
        chunk = client.post(claim,headers=auth('one')).json()
        assert chunk['kind']=='chunk'
        second = upload(client,pid,pcm(1))
        job = client.post(claim,headers=headers).json()
        assert job['kind']=='prepare' and job['recording']['id']==second
        assert client.post(claim,headers=headers).json() is None
        assert client.get('/api/worker/jobs/'+job['job_id']+'/source',headers=auth('one',job['lease_id'])).status_code==404


def test_preparation_preserves_disk_reserve(tmp_path):
    app = create_app(Settings(tmp_path/'data',worker_tokens={'prepare':'synthetic-preparer'},reserve=0))
    with TestClient(app) as client:
        rid = upload(client,project(client),pcm(1))
        with httpx.Client(base_url='http://testserver',headers={'Authorization':'Bearer synthetic-preparer'},
                         transport=httpx.MockTransport(lambda req: forward_to_api(client,req))) as transport:
            with patch('argon_recordings.worker.shutil.disk_usage') as usage:
                usage.return_value.free = 1024**3
                with pytest.raises(RuntimeError,match='Insufficient workspace'):
                    run_once(transport,None,tmp_path,preparation_only=True)
        assert (app.state.store.root/'sources'/rid).is_file()
        assert client.get('/api/recordings/'+rid).json()['status']=='failed'


def test_long_openai_turn_preserves_text_and_bounded_seek_points():
    from argon_recordings.chunk_tasks import api_passages
    text = 'una palabra ' * 1000
    parts = list(api_passages(10, 120, text))
    assert ''.join(p['text'] for p in parts) == text
    assert parts[0]['start']==10 and parts[-1]['end']==120
    assert all(0<p['end']-p['start']<=15 for p in parts)
    assert all(a['end']==b['start'] for a,b in zip(parts, parts[1:]))
