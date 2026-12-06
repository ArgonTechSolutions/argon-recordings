"""Offline participant transport used by API and bounded browser checks."""
import json
import subprocess

import httpx

from argon_recordings.api import Settings, create_app
from argon_recordings.meeting_bots import Attendee
from test_workflow import wav


class Recorder:
    def __init__(self, tmp_path):
        self.calls, self.created, self.event_list = [], {}, []
        self.lose_reply, self.bad_media = False, False
        self.state, self.recording = 'waiting_room', 'not_started'
        self.content = subprocess.run(['ffmpeg','-v','error','-i','pipe:0','-f','mp3','pipe:1'],
                                      input=wav(),capture_output=True,check=True).stdout
        key = tmp_path/'fixture-credential'
        key.write_text('synthetic')
        self.adapter = Attendee('https://recorder.test', key, 'https://storage.test',transport=httpx.MockTransport(self.handle))

    def result(self):
        return {'id':'bot_fixture','state':self.state,'recording_state':self.recording,
                'deduplication_key': self.created['deduplication_key']}

    def handle(self, request):
        path = request.url.path
        self.calls.append((request.method, path))
        if request.url.host == 'storage.test':
            assert 'authorization' not in request.headers
            return httpx.Response(200,content=self.content)
        assert request.url.host == 'recorder.test' and request.headers['authorization'] == 'Token synthetic'
        if path.endswith('calendar_events'):
            assert request.url.params['calendar_id'] == 'cal_fixture'
            return httpx.Response(200,json={'next':None,'results':self.event_list})
        if path.endswith('/bots') and request.method == 'POST':
            self.created = json.loads(request.content)
            if self.lose_reply:
                raise httpx.ReadTimeout('fixture',request=request)
            return httpx.Response(201,json=self.result())
        if path.endswith('/bots'):
            assert request.url.params['deduplication_key'] == self.created['deduplication_key']
            return httpx.Response(200,json={'next':None,'results':[self.result()]})
        if path.endswith('/recording'):
            host = 'outside.test' if self.bad_media else 'storage.test'
            return httpx.Response(200,json={'url':f'https://{host}/fixture.mp3?signature=synthetic'})
        if path.endswith('/leave'):
            self.state = 'ended'
            return httpx.Response(200,json={})
        assert path.endswith('/bots/bot_fixture')
        return httpx.Response(200,json=self.result())


def browser_app():
    settings = Settings(reserve=0)
    remote = Recorder(settings.data)
    remote.state, remote.recording = 'ended','complete'
    settings.meeting_bot = remote.adapter
    return create_app(settings)
