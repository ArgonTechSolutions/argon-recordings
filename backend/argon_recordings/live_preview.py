"""Short-lived local captions. Never create a recording, bill a provider or persist a job."""
import asyncio
import base64
from concurrent.futures import Future
from dataclasses import dataclass, field
import secrets
import threading

from fastapi import Depends, HTTPException, Request
from pydantic import Field

from .contracts import Strict

MAX_BYTES = 16000 * 2 * 10  # 10 seconds of mono PCM16 at 16 kHz


class LiveText(Strict):
    text: str = Field(max_length=4000)


class LiveResult(LiveText):
    failed: bool = False


class ClaimOptions(Strict):
    live_preview: bool = False


@dataclass
class Pending:
    user: str
    pcm: bytes
    worker: str | None = None
    result: Future = field(default_factory=Future)


async def read_pcm(request, min_bytes, max_bytes):
    if request.headers.get('content-type') != 'application/octet-stream':
        raise HTTPException(415, 'Expected raw PCM audio')
    pcm = bytearray()
    async for part in request.stream():
        if len(pcm) + len(part) > max_bytes:
            raise HTTPException(413, 'Live audio too long')
        pcm.extend(part)
    if len(pcm) < min_bytes or len(pcm) % 2:
        raise HTTPException(422, 'Invalid PCM length')
    return bytes(pcm)


def install(app, store, worker_auth):
    pending: dict[str, Pending] = {}
    lock = threading.Lock()

    @app.post('/api/projects/{pid}/live-transcript', response_model=LiveText,
              openapi_extra={'requestBody': {'required': True, 'content': {
                  'application/octet-stream': {'schema': {'type': 'string', 'format': 'binary'},
                                               'description': 'Mono PCM16LE, 16000 Hz, up to 10 seconds'}}}})
    async def preview(pid: str, request: Request):
        if not store().project(pid):
            raise HTTPException(404, 'Project not found')
        user = request.state.account['id'] if app.state.accounts.enabled else 'local'
        pcm = await read_pcm(request, 3200, MAX_BYTES)
        key = secrets.token_hex(16)
        task = Pending(user, bytes(pcm))
        with lock:
            if len(pending) >= 8 or any(item.user == user for item in pending.values()):
                raise HTTPException(429, 'Live transcription busy')
            pending[key] = task
        try:
            result = await asyncio.wait_for(asyncio.wrap_future(task.result), timeout=55)
            if result.failed:
                raise HTTPException(503, 'Live transcription unavailable')
            return LiveText(text=result.text)
        except asyncio.TimeoutError:
            raise HTTPException(504, 'Local transcription worker busy')
        finally:
            with lock:
                pending.pop(key, None)

    def claim(worker):
        with lock:
            for key, task in pending.items():
                if task.worker is None and not task.result.done():
                    task.worker = worker or 'legacy'
                    return {'kind':'live_preview', 'id':key, 'pcm':base64.b64encode(task.pcm).decode('ascii')}

    @app.post('/api/worker/live-transcript/{key}', dependencies=[Depends(worker_auth)])
    def complete(key: str, body: LiveResult, request: Request):
        with lock:
            task = pending.get(key)
            if not task or task.worker != (request.state.worker_id or 'legacy') or task.result.done():
                raise HTTPException(409, 'Live preview expired or assigned elsewhere')
            task.result.set_result(body)
        return {'ok': True}

    return claim
