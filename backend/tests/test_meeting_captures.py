import asyncio
import time
from datetime import UTC, datetime, timedelta

import pytest
from fastapi.testclient import TestClient

from argon_recordings.api import Settings, create_app
from argon_recordings.meeting_bots import accepted_meet
from argon_recordings.meeting_captures import MeetingCaptures
from argon_recordings.meeting_config import configuration
from test_workflow import AUTH, project
from meeting_fixture import Recorder


MEET = 'https://meet.google.com/abc-defg-hij'
FORM = {'meeting_url':MEET, 'request_key':'a'*32, 'title':'Design review', 'diarize':True}


@pytest.fixture
def pilot(tmp_path, monkeypatch):
    # Drive each coordinator tick deterministically while exercising the real HTTP actions and SQLite.
    monkeypatch.setattr(MeetingCaptures, 'start',lambda self: None)
    recorder = Recorder(tmp_path)
    settings = Settings(tmp_path/'data', worker_token='synthetic-test-only', reserve=0)
    settings.meeting_bot = recorder.adapter
    with TestClient(create_app(settings)) as client:
        pid = project(client)
        svc = client.app.state.meeting_captures
        yield client,svc,recorder,pid,f'/api/projects/{pid}/meeting-captures'


def tick(svc,pid,cid):
    asyncio.run(svc.step(svc.row(pid,cid)))


def test_invite_ambiguous_dispatch_and_recovery_to_worker(pilot):
    client,svc,remote,pid,path = pilot
    assert client.get(path).json()['enabled']
    r = client.post(path,json=FORM)
    assert r.status_code == 202, r.text
    cid = r.json()['id']
    assert client.post(path,json=FORM).json()['id'] == cid
    assert client.post(path,json={**FORM,'title':'Oops'}).status_code == 409
    remote.lose_reply=True
    tick(svc,pid,cid)
    assert svc.row(pid,cid)['phase'] == 'dispatching'
    reopened = MeetingCaptures(client.app,svc.settings)
    tick(reopened,pid,cid)
    assert remote.created['recording_settings'] == {'format':'mp3'}
    assert remote.created['transcription_settings'] == {'enabled':False}
    assert remote.created['bot_name'] == 'Argon Recordings' and remote.created['bot_chat_message']['to'] == 'everyone'
    assert client.get(path).json()['captures'][0]['provider_state'] == 'waiting_room'
    remote.state,remote.recording = 'ended','complete'
    tick(reopened,pid,cid)
    remote.bad_media=True
    tick(reopened,pid,cid)
    assert svc.row(pid,cid)['phase'] == 'import_failed'
    assert client.get(f'/api/recordings/{cid}').status_code == 404
    assert client.post(path+f'/{cid}/retry-import').status_code == 200
    remote.bad_media=False
    tick(reopened,pid,cid)
    assert remote.calls.count(('POST','/api/v1/bots')) == 1
    assert remote.calls.count(('GET','/fixture.mp3')) == 1
    assert client.get(path).json()['captures'][0]['recording_id'] == cid
    recording = client.get(f'/api/recordings/{cid}').json()
    assert recording['title'] == 'Design review' and recording['diarize'] and recording['status'] == 'queued'
    assert (svc.store.root/'sources'/cid).read_bytes() == remote.content
    job = client.post('/api/worker/tasks/claim',headers=AUTH).json()
    assert job['kind'] == 'prepare' and job['recording']['id'] == cid
    assert client.post(path+f'/{cid}/retry-import').status_code == 409


def calendar_event():
    now = datetime.now(UTC)
    return {'id':'evt_occurrence','calendar_id':'cal_fixture','start_time':(now-timedelta(seconds=20)).isoformat(),
            'end_time':(now+timedelta(minutes=20)).isoformat(),'meeting_url':MEET,'raw':{'hangoutLink':MEET,
            'organizer':{'email':'host@example.org'},'attendees':[{'self':True,'email':'argon@example.org','responseStatus':'accepted'}]}}


def test_accepted_calendar_invite_is_rechecked_and_deduplicated(pilot):
    client,svc,remote,pid,path = pilot
    svc.calendar={'project_id':pid,'calendar_id':'cal_fixture','invite_address':'argon@example.org','organizer':'host@example.org'}
    event=calendar_event()
    remote.event_list=[event]
    asyncio.run(svc.calendar_sync())
    assert client.get(path).json()['captures'] == []
    assert client.put(path+'/calendar',json={'enabled':True}).json()['calendar_enabled']
    asyncio.run(svc.calendar_sync())
    asyncio.run(svc.calendar_sync())
    rows=client.get(path).json()['captures']
    assert len(rows)==1
    event['raw']['attendees'][0]['responseStatus']='declined'
    tick(svc,pid,rows[0]['id'])
    assert not remote.created
    assert client.get(path).json()['captures'][0]['phase']=='cancelled'
    later=calendar_event()
    later['id']='evt_other_occurrence'
    remote.event_list=[later]
    asyncio.run(svc.calendar_sync())
    cid=client.get(path).json()['captures'][0]['id']
    tick(svc,pid,cid)
    assert remote.created['meeting_url']==MEET and remote.created['deduplication_key']==cid
    assert client.post(path+f'/{cid}/stop').json()['stop_requested']
    tick(svc,pid,cid)
    tick(svc,pid,cid)
    assert svc.row(pid,cid)['phase']=='cancelled'
    assert ('POST','/api/v1/bots/bot_fixture/leave') in remote.calls


def test_calendar_rejects_untrusted_or_nonconference_event():
    event=calendar_event()
    assert accepted_meet(event,'argon@example.org','different@example.org') is None
    event['raw'].pop('hangoutLink')
    assert accepted_meet(event,'argon@example.org','host@example.org') is None


def test_revocation_during_long_meeting_stops_and_suppresses_import(pilot,monkeypatch):
    client,svc,remote,pid,path=pilot
    svc.calendar={'project_id':pid,'calendar_id':'cal_fixture','invite_address':'argon@example.org','organizer':'host@example.org'}
    event=calendar_event()
    remote.event_list=[event]
    client.put(path+'/calendar',json={'enabled':True})
    asyncio.run(svc.calendar_sync())
    cid=client.get(path).json()['captures'][0]['id']
    tick(svc,pid,cid)
    class Later(datetime):
        @classmethod
        def now(cls,tz=None):
            return datetime.now(tz)+timedelta(minutes=40)
    monkeypatch.setattr('argon_recordings.meeting_captures.datetime',Later)
    remote.state,remote.recording='joined_recording','in_progress'
    tick(svc,pid,cid)
    assert svc.row(pid,cid)['phase']=='active' and not svc.row(pid,cid)['stop_sent']
    event['is_deleted']=True
    tick(svc,pid,cid)
    assert svc.row(pid,cid)['revoked'] and svc.row(pid,cid)['stop_sent']
    remote.state,remote.recording='ended','complete'
    tick(svc,pid,cid)
    assert svc.row(pid,cid)['phase']=='cancelled'
    assert not svc.store.recording(cid) and ('GET','/fixture.mp3') not in remote.calls


def test_project_scope_and_size_limit(pilot):
    client,svc,remote,pid,path=pilot
    assert client.post(path,json={**FORM,'meeting_url':'https://example.org/abc-defg-hij'}).status_code==422
    cid=client.post(path,json=FORM).json()['id']
    other=f'/api/projects/{project(client,"Another")}/meeting-captures'
    assert client.get(other).json()['captures']==[]
    assert client.post(other+f'/{cid}/stop').status_code==404
    remote.state,remote.recording='ended','complete'
    tick(svc,pid,cid)
    svc.settings.max_upload=12
    tick(svc,pid,cid)
    assert client.get(path).json()['captures'][0]['error']=='File exceeds size limit'
    assert not (svc.store.root/'sources'/cid).exists()
    assert not list((svc.store.root/'staging').glob('meeting-*'))


def test_recorder_denied_permission_discards_partial_audio(pilot):
    client,svc,remote,pid,path=pilot
    cid=client.post(path,json=FORM).json()['id']
    remote.state,remote.recording='joined_recording_permission_denied','paused'
    tick(svc,pid,cid)
    assert remote.calls.count(('POST','/api/v1/bots/bot_fixture/leave')) == 1
    remote.state,remote.recording='ended','complete'
    tick(svc,pid,cid)
    assert svc.row(pid,cid)['phase']=='cancelled' and not svc.store.recording(cid)
    assert svc.row(pid,cid)['error']=='The host did not allow recording.'


def test_live_dispatcher_wakes_and_imports_without_browser_open(tmp_path):
    remote = Recorder(tmp_path)
    remote.state, remote.recording = 'ended','complete'
    settings = Settings(tmp_path/'data', reserve=0)
    settings.meeting_bot = remote.adapter
    with TestClient(create_app(settings)) as client:
        pid = project(client)
        path = f'/api/projects/{pid}/meeting-captures'
        cid = client.post(path,json=FORM).json()['id']
        deadline = time.monotonic()+10
        while not client.app.state.store.recording(cid) and time.monotonic()<deadline:
            time.sleep(.05)
        assert client.get(path).json()['captures'][0]['recording_id'] == cid
        assert remote.calls.count(('POST','/api/v1/bots')) == 1


def test_viewer_and_revoked_editor_cannot_import(tmp_path,monkeypatch):
    from test_accounts import PASSWORD, invited, login
    monkeypatch.setattr(MeetingCaptures,'start',lambda self:None)
    remote = Recorder(tmp_path)
    settings = Settings(tmp_path/'data',reserve=0,auth_mode='accounts')
    settings.meeting_bot = remote.adapter
    with TestClient(create_app(settings),base_url='http://localhost:8787') as owner:
        app = owner.app
        uid = app.state.accounts.bootstrap('owner@example.com','Owner',PASSWORD)
        headers = login(owner)
        pid = owner.post('/api/projects',json={'name':'Meet'},headers=headers).json()['id']
        path = f'/api/projects/{pid}/meeting-captures'
        guest,guest_headers = invited(app,app.state.accounts,uid,'guest@example.com')
        try:
            assert guest.get(path).status_code == 404
            members=f'/api/projects/{pid}/members'
            def set_role(role):
                assert owner.put(members,json={'email':'guest@example.com','role':role},headers=headers).status_code==200
            set_role('viewer')
            assert guest.post(path,json=FORM,headers=guest_headers).status_code==403
            set_role('editor')
            cid=guest.post(path,json=FORM,headers=guest_headers).json()['id']
            remote.state,remote.recording='ended','complete'
            svc=app.state.meeting_captures
            svc.calendar={'project_id':pid,'calendar_id':'cal_fixture','invite_address':'a@example.com','organizer':'o@example.com'}
            assert guest.put(path+'/calendar',json={'enabled':True},headers=guest_headers).status_code==403
            tick(svc,pid,cid)
            set_role('viewer')
            tick(svc,pid,cid)
            assert svc.row(pid,cid)['phase']=='cancelled'
            assert not app.state.store.recording(cid)
            assert ('GET','/fixture.mp3') not in remote.calls
        finally:
            guest.close()


def test_recorder_config_and_disabled_state(tmp_path):
    from scripts.worker_stack import api_args, worker_args
    import recordings
    key=tmp_path/'fixture'
    key.write_text('synthetic')
    key.chmod(0o600)
    options={'origin':'https://recorder.test','media_origin':'https://storage.test','key_file':'fixture'}
    with pytest.raises(ValueError): configuration(options,tmp_path,'worker')
    with pytest.raises(ValueError): configuration({**options,'calendar_id':'cal_fixture'},tmp_path,'local')
    with pytest.raises(ValueError): configuration({**options,'use_login':'yes'},tmp_path,'local')
    assert configuration({**options,'use_login':True},tmp_path,'local')['use_login']=='true'
    config_path=tmp_path/'recordings.toml'
    config_path.write_text('[meeting_bot]\n'+'\n'.join(f'{k}="{v}"' for k,v in options.items()))
    config=recordings.load_config(config_path)
    api=api_args(config,{'image':'synthetic'})
    assert f'type=bind,src={key},dst=/run/meeting-bot/key,readonly' in api
    assert not any('meeting-bot' in s or 'MEETING_' in s for s in worker_args(config,{'image':'synthetic'},1))
    with TestClient(create_app(Settings(tmp_path/'offline',reserve=0))) as client:
        path=f'/api/projects/{project(client)}/meeting-captures'
        assert not client.get(path).json()['enabled']
        assert client.post(path,json=FORM).status_code==409
