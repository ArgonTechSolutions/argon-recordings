import asyncio
import base64
from concurrent.futures import ThreadPoolExecutor
import json
import time
from types import SimpleNamespace
from uuid import uuid4
import wave

import pytest

from test_accounts import login, team
from test_workflow import AUTH, client, project, run_once
from argon_recordings import realtime

PCM = {'content-type': 'application/octet-stream'}


def test_local_preview_uses_opted_in_worker_without_saving(client, tmp_path):
    pid = project(client)
    path = f'/api/projects/{pid}/live-transcript'
    assert client.post(path, headers=PCM, content=b'x'*320001).status_code == 413
    assert client.post(path, headers=PCM, content=b'x'*3199).status_code == 422
    audio = b'\x01\x00' * 16000

    def transcribe(file):
        with wave.open(str(file)) as wav:
            assert wav.getframerate() == 16000
            assert wav.readframes(16000) == audio
        return 'Hola'

    client.headers.update(AUTH)
    with ThreadPoolExecutor(1) as pool:
        result = pool.submit(client.post, path, headers=PCM, content=audio)
        time.sleep(0.1)
        assert client.post('/api/worker/tasks/claim').json() is None
        for _ in range(10):
            if run_once(client, SimpleNamespace(preview=transcribe), tmp_path):
                break
            time.sleep(.05)
        assert result.result().json() == {'text': 'Hola'}
    assert client.get(f'/api/projects/{pid}/recordings').json() == []


class Socket:
    def __init__(self):
        self.events = asyncio.Queue()
        self.closed = False

    async def send(self, raw):
        body = json.loads(raw)
        if body['type'] == 'session.update':
            assert body['session']['audio']['input']['transcription']['model'] == 'gpt-live-transcribe'
            self.events.put_nowait({'type':'session.updated'})
        elif body['type'] == 'input_audio_buffer.append':
            assert len(base64.b64decode(body['audio'])) == 48000
            self.events.put_nowait({'type':'conversation.item.input_audio_transcription.delta','delta':'Hol'})
        else:
            assert body['type'] == 'input_audio_buffer.commit'
            self.events.put_nowait({'type':'conversation.item.input_audio_transcription.completed','transcript':'Hola'})

    async def recv(self):
        return json.dumps(await self.events.get())

    async def close(self):
        self.closed = True


def test_realtime_access_order_budget_and_close(client, monkeypatch):
    path = f'/api/projects/{project(client)}/realtime/{uuid4()}'
    sockets = []

    async def connect(url, **kwargs):
        assert url == 'wss://api.openai.com/v1/realtime?intent=transcription'
        assert kwargs['additional_headers']['Authorization'] == 'Bearer synthetic'
        sockets.append(Socket())
        return sockets[-1]

    monkeypatch.setattr(realtime, 'connect', connect)
    g = client.app.state.generation
    def send(seq):
        return client.post(path + f'?sequence={seq}', headers=PCM, content=bytes(48000))

    g.key = ''
    assert send(0).status_code == 403
    g.key = 'synthetic'
    assert send(1).status_code == 409
    assert not sockets
    assert send(0).json() == {'text':'Hol', 'final':False}
    assert send(0).status_code == 409
    assert send(1).json() == {'text':'HolHol', 'final':False}
    assert client.post(path+'?sequence=2&finish=true', headers=PCM, content=b'').json() == {'text':'Hola','final':True}
    assert len(sockets) == 1 and sockets[0].closed
    with g.store.db() as db:
        assert g.month_cost(db, g.period()) == pytest.approx(.017 * 2 / 60)
        db.execute('INSERT INTO ai_settings VALUES(1,?)', (json.dumps({'monthly_hard_usd':.0006}),))
    assert send(0).status_code == 403
    assert len(sockets) == 1


def test_preview_requires_editor_csrf_and_realtime_budget(team, monkeypatch):
    app, owner, manager, uid = team
    headers = login(owner)
    pid = owner.post('/api/projects', json={'name':'Live'}, headers=headers).json()['id']
    local = f'/api/projects/{pid}/live-transcript'
    cloud = f'/api/projects/{pid}/realtime/{uuid4()}?sequence=0'
    app.state.generation.key = 'synthetic'
    monkeypatch.setattr(realtime, 'connect', lambda *a, **kw: pytest.fail('Unexpected provider call'))
    with manager.store.db() as db:
        db.execute('INSERT INTO ai_user_caps VALUES(?,0)', (uid,))
    assert owner.post(cloud, headers={**headers, **PCM}, content=bytes(48000)).status_code == 403
    with manager.store.db() as db:
        assert db.execute('SELECT count(*) FROM audio_call_costs').fetchone()[0] == 0
        db.execute("UPDATE memberships SET role='viewer' WHERE project_id=?", (pid,))
    for path in [local, cloud]:
        assert owner.post(path, headers=PCM, content=bytes(48000)).status_code == 403
        assert owner.post(path, headers={**headers, **PCM}, content=bytes(48000)).status_code == 403


def test_realtime_disconnect_after_send_is_uncertain_and_never_retried(client, monkeypatch):
    path = f'/api/projects/{project(client)}/realtime/{uuid4()}?sequence=0'
    client.app.state.generation.key = 'synthetic'
    attempts = []

    class Disconnect(Socket):
        async def send(self, raw):
            if json.loads(raw)['type'] == 'input_audio_buffer.append':
                attempts.append(True)
                raise ConnectionError('private upstream detail')
            await super().send(raw)

    async def connect(*args, **kwargs):
        return Disconnect()

    monkeypatch.setattr(realtime, 'connect', connect)
    response = client.post(path, headers=PCM, content=bytes(48000))
    assert response.status_code == 502
    assert 'private' not in response.text and len(attempts) == 1
    with client.app.state.store.db() as db:
        assert db.execute('SELECT status FROM audio_call_costs').fetchone()[0] == 'uncertain'
