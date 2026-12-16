"""One authenticated, sequential PCM stream per user. Keep provider credentials server-side."""
import asyncio
import base64
import json
from uuid import UUID

from fastapi import HTTPException, Request
from websockets.asyncio.client import connect

from .contracts import Strict
from .live_preview import read_pcm
from .store import identity
from .transcription_costs import (
    AudioAdmissionError, LIVE_MODEL, mark_audio_uncertain, release_audio_call, reserve_live,
    settle_audio_call,
)

URL = 'wss://api.openai.com/v1/realtime?intent=transcription'
CONFIG = {'type': 'session.update', 'session': {'type': 'transcription', 'audio': {'input': {
    'format': {'type': 'audio/pcm', 'rate': 24000},
    'transcription': {'model': LIVE_MODEL}, 'turn_detection': None}}}}


class Caption(Strict):
    text: str
    final: bool


class Stream:
    def __init__(self, pid, token):
        self.pid, self.token = pid, token
        self.id = identity()
        self.sequence = 0
        self.socket = self.expiry = None
        self.busy = False
        self.size = 0
        self.text = ''

    async def receive(self):
        event = json.loads(await self.socket.recv())
        if event['type'] in ('error', 'conversation.item.input_audio_transcription.failed'):
            raise ValueError('Transcription failed')
        return event

    async def start(self, key):
        self.socket = await connect(URL, additional_headers={'Authorization': 'Bearer ' + key},
                                    proxy=None, open_timeout=6, close_timeout=1)
        await self.socket.send(json.dumps(CONFIG))
        while (await self.receive())['type'] != 'session.updated':
            pass

    async def append(self, pcm, finish):
        if pcm:
            await self.socket.send(json.dumps({'type': 'input_audio_buffer.append',
                                               'audio': base64.b64encode(pcm).decode()}))
            self.size += len(pcm)
        if not self.size:
            return Caption(text='', final=True)
        commit = finish or self.size >= 12 * 48000
        if commit:
            await self.socket.send('{"type":"input_audio_buffer.commit"}')
        while True:
            try:
                event = await asyncio.wait_for(self.receive(), None if commit else 0.05)
            except asyncio.TimeoutError:
                if commit:
                    raise
                return Caption(text=self.text, final=False)
            if event['type'] == 'conversation.item.input_audio_transcription.delta':
                self.text += event['delta']
            elif event['type'] == 'conversation.item.input_audio_transcription.completed':
                self.size, self.text = 0, ''
                return Caption(text=event['transcript'], final=True)


def install(app, store):
    streams = {}

    async def close(user):
        stream = streams.pop(user)
        if stream.expiry:
            stream.expiry.cancel()
        if stream.socket:
            await stream.socket.close()

    async def shutdown():
        await asyncio.gather(*(close(user) for user in list(streams)))

    app.state.close_realtime = shutdown

    @app.post('/api/projects/{pid}/realtime/{token}', response_model=Caption,
              openapi_extra={'requestBody': {'content': {'application/octet-stream': {
                  'schema': {'type': 'string', 'format': 'binary'},
                  'description': 'Mono PCM16LE, 24000 Hz. One second per request except final packet.'}}}})
    async def realtime(pid: str, token: UUID, sequence: int, request: Request, finish: bool = False):
        if not store().project(pid):
            raise HTTPException(404, 'Project not found')
        user = request.state.account['id'] if app.state.accounts.enabled else None
        pcm = await read_pcm(request, 0 if finish else 48000, 48000)
        if len(pcm) < 4800:
            pcm = b''
        if user not in streams and sequence == 0 and pcm:
            if len(streams) >= 8:
                raise HTTPException(429, 'Realtime transcription busy')
            streams[user] = Stream(pid, token)
        stream = streams.get(user)
        if not stream or stream.busy or (stream.pid, stream.token, stream.sequence) != (pid, token, sequence):
            raise HTTPException(409, 'Invalid or expired live session')
        stream.busy = True
        if stream.expiry:
            stream.expiry.cancel()
        call = None
        sent = success = False
        try:
            generation = app.state.generation
            if pcm:
                with generation._key_lock, store().db() as db:
                    db.execute('BEGIN IMMEDIATE')
                    call = reserve_live(db, generation, stream.id, user, len(pcm) / 48000)
                    key = generation.key
            async with asyncio.timeout(15):
                if stream.socket is None:
                    await stream.start(key)
                sent = True
                result = await stream.append(pcm, finish)
            success = True
            stream.sequence += 1
            return result
        except AudioAdmissionError as exc:
            raise HTTPException(403, str(exc)) from None
        except Exception:
            raise HTTPException(502, 'OpenAI Realtime unavailable') from None
        finally:
            if finish or not success:
                await close(user)
            else:
                stream.busy = False
                stream.expiry = asyncio.get_running_loop().call_later(
                    20, lambda: asyncio.create_task(close(user)))
            if call:
                with store().db() as db:
                    if success:
                        settle_audio_call(db, call, None)
                    elif sent:
                        mark_audio_uncertain(db, call)
                    else:
                        release_audio_call(db, call)
