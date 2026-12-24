"""Durable preparation/child leases. No transcript is public before reconciliation."""
import hashlib
import json
import logging
import math
import shutil
import subprocess
import threading
import time
import wave
from pathlib import Path

from fastapi import BackgroundTasks, Depends, Header, HTTPException, Request
from fastapi.responses import FileResponse
from pydantic import Field
import httpx

from .contracts import ArtifactInput, Completion, Failure, Heartbeat, Segment, Strict
from .store import identity, lease_row
from .live_preview import ClaimOptions, install as install_live_preview
from .chunk_audio import reconcile, validate_words


class ChunkInput(Strict):
    start: float = Field(ge=0)
    end: float = Field(gt=0)
    core_start: float = Field(ge=0)
    core_end: float = Field(gt=0)
    boundary: bool = False
    sha256: str = Field(pattern=r'^[a-f0-9]{64}$')
    bytes: int = Field(gt=44, le=64*1024**2)


class Prepared(Strict):
    duration: float = Field(gt=0, le=(4*1024**3-1024**2)/32000)
    artifacts: list[ArtifactInput] = Field(max_length=257)
    chunks: list[ChunkInput] = Field(max_length=4096)
    has_video: bool | None = None
    has_audio: bool | None = None


class ChunkResult(Strict):
    segments: list[Segment] = Field(max_length=4000)


OPENAI_FILE_LIMIT = 25_000_000
OPENAI_FULL_AUDIO_MAX_SECONDS = 6000


def build_diarization_mp3(wav_path, output_path, duration):
    """Make a bounded full-file upload from the already validated retained WAV."""
    if duration > OPENAI_FULL_AUDIO_MAX_SECONDS:
        return None
    ffmpeg = shutil.which('ffmpeg')
    ffprobe = shutil.which('ffprobe')
    if not ffmpeg or not ffprobe:
        return None
    wav_path, output_path = Path(wav_path), Path(output_path)
    temporary = output_path.with_suffix(output_path.suffix + '.part')
    temporary.unlink(missing_ok=True)
    output_path.unlink(missing_ok=True)
    try:
        with wave.open(str(wav_path)) as wav:
            if ((wav.getnchannels(), wav.getsampwidth(), wav.getframerate()) != (1, 2, 16000) or
                    abs(wav.getnframes() / 16000 - duration) > .001):
                return None
        frames_written, feed_error = 0, []
        process = subprocess.Popen([ffmpeg, '-nostdin', '-hide_banner', '-loglevel', 'error', '-threads', '2',
                                    '-f', 's16le', '-ar', '16000', '-ac', '1', '-i', 'pipe:0',
                                    '-map', '0:a:0', '-vn', '-codec:a', 'libmp3lame', '-b:a', '32k',
                                    '-f', 'mp3', '-y', str(temporary)], stdin=subprocess.PIPE,
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        def feed_pcm():
            nonlocal frames_written
            try:
                with wave.open(str(wav_path)) as wav:
                    remaining = wav.getnframes()
                    while remaining:
                        block = wav.readframes(min(8192, remaining))
                        if not block or len(block) % 2:
                            raise ValueError('Retained WAV ended before its declared duration')
                        process.stdin.write(block)
                        frames = len(block) // 2
                        frames_written += frames
                        remaining -= frames
                process.stdin.close()
            except (BrokenPipeError, OSError, ValueError) as exc:
                feed_error.append(exc)
                try:
                    process.stdin.close()
                except OSError:
                    pass
        feeder = threading.Thread(target=feed_pcm, daemon=True)
        feeder.start()
        try:
            return_code = process.wait(timeout=min(300, max(30, math.ceil(duration * .05))))
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()
            feeder.join(timeout=1)
            return None
        feeder.join(timeout=5)
        if feeder.is_alive():
            process.kill()
            process.wait()
            feeder.join(timeout=1)
            return None
        if return_code != 0 or feed_error or frames_written != round(duration * 16000):
            return None
        if not temporary.is_file() or not 0 < temporary.stat().st_size < OPENAI_FILE_LIMIT:
            return None
        probe = subprocess.run([ffprobe, '-v', 'error', '-show_entries', 'format=duration',
                                '-of', 'json', str(temporary)], check=True, stdin=subprocess.DEVNULL,
                               capture_output=True, text=True, timeout=15)
        actual = float(json.loads(probe.stdout)['format']['duration'])
        if not math.isfinite(actual) or abs(actual - duration) > max(1.0, duration * .0001):
            return None
        temporary.replace(output_path)
        return output_path
    except (OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError):
        return None
    finally:
        temporary.unlink(missing_ok=True)


def api_passages(start, end, text):
    # Speakers can talk longer than the segment contract allows. Preserve
    # every character and bound the estimated seek points to their turn.
    while text:
        cut = len(text)
        if cut > 8192 or (end-start > 15 and len(text) > 80):
            target = min(8192, max(1, round(len(text)*12/max(end-start, 12))))
            space = text.rfind(' ', target//2, target)
            cut = space+1 if space >= 0 else target
        stop = end if cut == len(text) else start + (end-start)*cut/len(text)
        yield Segment(start=start,end=stop,text=text[:cut],words=[]).model_dump()
        start, text = stop, text[cut:]


def run_openai_transcription(app, jid):
    store = app.state.store
    logger = logging.getLogger(__name__)
    with store.db() as db:
        db.execute('BEGIN IMMEDIATE')
        run = db.execute('SELECT * FROM api_transcription_runs WHERE job_id=?', (jid,)).fetchone()
        if not run or run['state'] != 'queued':
            return
        job = db.execute('SELECT j.*,r.id AS rid,r.project_id,r.transcription_provider,r.transcription_requester,r.diarize,r.language FROM jobs j JOIN recordings r ON r.id=j.recording_id WHERE j.id=?', (jid,)).fetchone()
        if not job or job['state'] != 'prepared' or job['transcription_provider'] != 'openai':
            db.execute("UPDATE api_transcription_runs SET state='failed',error='OpenAI transcription job is unavailable' WHERE job_id=?", (jid,))
            return
        db.execute("UPDATE api_transcription_runs SET state='running',error=NULL WHERE job_id=?", (jid,))
        prep = db.execute('SELECT * FROM preparations WHERE job_id=?', (jid,)).fetchone()
        chunks = db.execute('SELECT * FROM chunks WHERE job_id=? ORDER BY ordinal', (jid,)).fetchall()
        artifact_dir = store.root/'results'/jid/prep['lease_id']

    call_id = None
    try:
        full_audio_path = None
        speaker_sequence = 0
        for completed_chunk in chunks:
            if completed_chunk['state'] == 'completed' and completed_chunk['result']:
                try:
                    turns = json.loads(completed_chunk['result']).get('speaker_turns', [])
                    for turn in turns:
                        speaker = turn.get('speaker', '')
                        if isinstance(speaker, str) and speaker.startswith('speaker-') and speaker[8:].isdigit():
                            speaker_sequence = max(speaker_sequence, int(speaker[8:]) + 1)
                except (TypeError, ValueError):
                    pass
        if job['diarize'] and chunks and not any(chunk['state'] == 'completed' for chunk in chunks):
            mode = prep['openai_audio_mode']
            if mode != 'clips':
                full_audio_path = build_diarization_mp3(artifact_dir/'audio.wav',
                                                        artifact_dir/'openai-diarization.mp3', prep['duration'])
                if mode is None:
                    mode = 'full' if full_audio_path else 'clips'
                    with store.db() as db:
                        db.execute("UPDATE preparations SET openai_audio_mode=? WHERE job_id=? AND openai_audio_mode IS NULL",
                                   (mode,jid))
                elif mode == 'full' and not full_audio_path:
                    raise RuntimeError('Saved full-audio mode could not be reconstructed from retained WAV')
            if mode == 'full' and full_audio_path:
                first = chunks[0]
                chunks = [dict(first, start=0, end=prep['duration'], core_start=0,
                               core_end=prep['duration'], path=str(full_audio_path),
                               bytes=full_audio_path.stat().st_size,
                               sha256=hashlib.sha256(full_audio_path.read_bytes()).hexdigest())]
        for row in chunks:
            if row['boundary']:
                payload = json.dumps({'segments': [], 'speaker_turns': []})
                digest = hashlib.sha256(payload.encode()).hexdigest()
                with store.db() as db:
                    db.execute("UPDATE chunks SET state='completed',result=?,result_sha=?,error=NULL WHERE id=? AND state='queued'", (payload,digest,row['id']))
                continue
            if row['state'] == 'completed':
                continue
            path = full_audio_path if full_audio_path else artifact_dir/f"chunk-{row['ordinal']:04d}.wav"
            if not path.is_file() or path.stat().st_size != row['bytes'] or path.stat().st_size > OPENAI_FILE_LIMIT:
                raise RuntimeError('OpenAI audio chunk is missing or exceeds the 25 MiB API file limit')
            with store.db() as db:
                db.execute('BEGIN IMMEDIATE')
                current = db.execute('SELECT state FROM chunks WHERE id=?', (row['id'],)).fetchone()
                if not current or current['state'] != 'queued':
                    raise RuntimeError('OpenAI chunk state changed before processing')
                if app.state.accounts.enabled:
                    role = app.state.accounts.role(job['transcription_requester'], job['project_id'])
                    if role not in {'owner','editor'}:
                        raise HTTPException(403,'Access to this recording was removed before transcription')
                cached = json.loads(row['result']) if row['result'] else None
                if cached is None:
                    from .transcription_costs import reserve_audio_call
                    call_id = reserve_audio_call(db, app.state.generation, row['id'], job['rid'],
                                                 'gpt-4o-transcribe-diarize' if job['diarize'] else 'gpt-transcribe',
                                                 row['end']-row['start'])
                db.execute("UPDATE chunks SET state='running',worker='openai-api',attempts=attempts+1,lease_until=? WHERE id=?", (time.time()+360,row['id']))
                completed_seconds = db.execute("SELECT coalesce(sum(core_end-core_start),0) FROM chunks WHERE job_id=? AND state='completed' AND boundary=0",(jid,)).fetchone()[0]
                db.execute("UPDATE jobs SET stage=?,progress=? WHERE id=?", ('Transcribing with OpenAI',.1+.8*completed_seconds/prep['duration'],jid))
            if cached is not None:
                result = cached['_openai_response']
            else:
                with app.state.generation._key_lock:
                    api_key = app.state.generation.key
                if not api_key:
                    from .transcription_costs import release_audio_call
                    with store.db() as db:
                        release_audio_call(db,call_id)
                    call_id=None
                    from .transcription_costs import AudioAdmissionError
                    raise AudioAdmissionError('OpenAI transcription is disabled or has no API key configured.')
                model = 'gpt-4o-transcribe-diarize' if job['diarize'] else 'gpt-transcribe'
                fields = {'model': model}
                if job['diarize']:
                    fields.update(response_format='diarized_json',chunking_strategy='auto')
                    if job['language'] != 'auto':
                        fields['language'] = job['language']
                else:
                    fields['response_format'] = 'json'
                    if job['language'] != 'auto':
                        fields['languages[]'] = job['language']
                media_type = 'audio/mpeg' if full_audio_path else 'audio/wav'
                upload_name = 'audio.mp3' if full_audio_path else 'audio.wav'
                with path.open('rb') as audio:
                    response = httpx.post('https://api.openai.com/v1/audio/transcriptions',
                        headers={'Authorization':'Bearer '+api_key},
                        data=fields, files={'file':(upload_name,audio,media_type)},
                        timeout=httpx.Timeout(connect=10,read=300,write=60,pool=10),
                        trust_env=False,follow_redirects=False)
                if not 200 <= response.status_code < 300:
                    if 300 <= response.status_code < 400 or 400 <= response.status_code < 500 and response.status_code != 408:
                        from .transcription_costs import release_audio_call
                        with store.db() as db:
                            release_audio_call(db, call_id)
                        call_id = None
                    raise RuntimeError(f'OpenAI transcription failed (HTTP {response.status_code}); the request was not retried')
                result = response.json()
                from .transcription_costs import settle_audio_call
                with store.db() as db:
                    settle_audio_call(db, call_id, result.get('usage'))
                    # Persist the paid response before validating passages. Retry
                    # replaces this checkpoint with the normalized chunk result.
                    db.execute("UPDATE chunks SET result=? WHERE id=? AND state='running'",
                               (json.dumps({'_openai_response':result}),row['id']))
            call_id = None
            segment_values, speaker_turns = [], []
            if job['diarize']:
                labels = {}
                for item in result.get('segments', []):
                    start, end, text = item.get('start'), item.get('end'), item.get('text', '')
                    label = item.get('speaker')
                    if isinstance(text,str) and not text.strip():
                        continue
                    if (type(start) not in (int,float) or type(end) not in (int,float) or
                            not math.isfinite(start) or not math.isfinite(end) or start < 0 or end <= start or
                            end > row['end']-row['start']+.1 or not isinstance(text,str)):
                        raise RuntimeError('OpenAI returned an invalid diarized timeline')
                    end = min(end, row['end']-row['start'])
                    if start >= end:
                        raise RuntimeError('OpenAI returned an invalid diarized timeline')
                    segment_values.extend(api_passages(start,end,text))
                    if isinstance(label,str) and label:
                        if label not in labels:
                            labels[label] = f'speaker-{speaker_sequence}'
                            speaker_sequence += 1
                        speaker = labels[label]
                        speaker_turns.append({'start':start,'end':end,'speaker':speaker})
                if not segment_values and str(result.get('text') or '').strip():
                    raise RuntimeError('OpenAI returned text without a diarized timeline')
            else:
                text = result.get('text')
                if not isinstance(text,str):
                    raise RuntimeError('OpenAI returned an invalid transcription response')
                if text.strip():
                    segment_values.append(Segment(start=0,end=row['end']-row['start'],text=text.strip(),words=[]).model_dump())
            result_payload = {'segments':segment_values,'speaker_turns':speaker_turns}
            if full_audio_path:
                result_payload['_full_audio'] = True
            payload = json.dumps(result_payload,ensure_ascii=False)
            digest = hashlib.sha256(payload.encode()).hexdigest()
            with store.db() as db:
                if full_audio_path:
                    db.execute("UPDATE chunks SET start=0,end=?,core_start=0,core_end=?,path=?,bytes=?,sha256=?,state='completed',result=?,result_sha=?,lease_until=NULL,error=NULL WHERE id=? AND state='running'",
                               (prep['duration'],prep['duration'],str(full_audio_path),full_audio_path.stat().st_size,
                                hashlib.sha256(full_audio_path.read_bytes()).hexdigest(),payload,digest,row['id']))
                    empty = json.dumps({'segments': [], 'speaker_turns': []})
                    empty_sha = hashlib.sha256(empty.encode()).hexdigest()
                    db.execute("UPDATE chunks SET state='completed',result=?,result_sha=?,lease_until=NULL,error=NULL WHERE job_id=? AND id!=? AND state='queued'",
                               (empty,empty_sha,jid,row['id']))
                else:
                    db.execute("UPDATE chunks SET state='completed',result=?,result_sha=?,lease_until=NULL,error=NULL WHERE id=? AND state='running'", (payload,digest,row['id']))

        published = None
        with store.db() as db:
            db.execute('BEGIN IMMEDIATE')
            counts = db.execute("SELECT count(*),sum(state='completed') FROM chunks WHERE job_id=?", (jid,)).fetchone()
            if counts[0] != counts[1]:
                raise RuntimeError('OpenAI transcription finished without completing every chunk')
            published = app.state.finish_prepared(db,jid)
        if published and app.state.store and getattr(app.state.generation.settings.embeddings,'configured',False):
            try:
                app.state.generation.settings.embeddings.refresh(store,published)
            except Exception:
                logger.exception('Embedding refresh failed after OpenAI transcription publication')
    except Exception as exc:
        message = str(exc)
        if call_id:
            from .transcription_costs import mark_audio_uncertain
            with store.db() as db:
                mark_audio_uncertain(db, call_id)
        uncertain = 'may be uncertain' if isinstance(exc, (httpx.TimeoutException,httpx.NetworkError)) else None
        from .transcription_costs import AudioAdmissionError
        if isinstance(exc, HTTPException):
            safe_message = str(exc.detail)
        if isinstance(exc, AudioAdmissionError):
            safe_message = message[:240]
        elif not isinstance(exc, HTTPException) and uncertain:
            safe_message = 'OpenAI transcription did not return; usage may be uncertain and no automatic retry was made'
        elif not isinstance(exc, HTTPException) and message.startswith(('OpenAI audio chunk','OpenAI chunk','OpenAI returned','OpenAI transcription failed')):
            safe_message = message[:200]
        elif not isinstance(exc, HTTPException):
            safe_message = 'OpenAI transcription failed; no automatic retry was made'
        with store.db() as db:
            db.execute("UPDATE api_transcription_runs SET state='failed',error=? WHERE job_id=?", (safe_message,jid))
            db.execute("UPDATE jobs SET state='failed',stage='OpenAI transcription failed' WHERE id=?", (jid,))
            db.execute("UPDATE recordings SET status='failed',error=? WHERE id=(SELECT recording_id FROM jobs WHERE id=?)", (safe_message,jid))
        logger.warning('OpenAI transcription failed job=%s reason=%s type=%s line=%s', jid, safe_message,
                       type(exc).__name__, exc.__traceback__.tb_lineno)


def recover_openai_transcriptions(app):
    """Fail uncertain in-flight paid requests and resume only untouched queue rows."""
    with app.state.store.db() as db:
        db.execute('BEGIN IMMEDIATE')
        interrupted = db.execute("SELECT job_id FROM api_transcription_runs WHERE state='running'").fetchall()
        for row in interrupted:
            jid = row['job_id']
            message = 'OpenAI transcription was interrupted; usage may be uncertain and no automatic retry was made'
            from .transcription_costs import mark_audio_uncertain
            for call in db.execute("SELECT a.id FROM audio_call_costs a JOIN chunks c ON c.id=a.chunk_id WHERE c.job_id=? AND a.status='pending'", (jid,)):
                mark_audio_uncertain(db,call['id'])
            db.execute("UPDATE api_transcription_runs SET state='failed',error=? WHERE job_id=?", (message,jid))
            db.execute("UPDATE jobs SET state='failed',stage='OpenAI transcription interrupted' WHERE id=?", (jid,))
            db.execute("UPDATE recordings SET status='failed',error=? WHERE id=(SELECT recording_id FROM jobs WHERE id=?)", (message,jid))
        pending = [row['job_id'] for row in db.execute("SELECT a.job_id FROM api_transcription_runs a JOIN jobs j ON j.id=a.job_id WHERE a.state='queued' AND j.state='prepared'")]
    return pending


def install(app, store, worker_auth, receive, embeddings):
    logger = logging.getLogger(__name__)
    claim_preview = install_live_preview(app, store, worker_auth)

    def core_seconds(recording):
        seconds = getattr(store(), 'chunk_seconds', 180)
        # Plain GPT returns the whole clip as one untimed text passage.
        if recording['transcription_provider'] == 'openai' and not recording['diarize']:
            return min(seconds, 180)
        return seconds
    def resume_openai_jobs():
        for jid in recover_openai_transcriptions(app):
            threading.Thread(target=run_openai_transcription, args=(app,jid), daemon=True).start()
    app.state.resume_openai_transcriptions = resume_openai_jobs
    app.state.run_openai_transcription = run_openai_transcription
    def owner(request, row):
        worker = getattr(request.state, 'worker_id', None)
        if worker is not None and row['worker'] != worker:
            raise HTTPException(403, 'Task belongs to another worker')

    def parent(db, jid, token, request):
        row = lease_row(db, jid, token)
        if row is None:
            raise HTTPException(409, 'Preparation lease expired or superseded')
        owner(request, row)
        return row

    def child(db, cid, token, request, completed=False):
        row = db.execute('SELECT c.*,r.language,r.transcription_provider FROM chunks c JOIN jobs j ON j.id=c.job_id JOIN recordings r ON r.id=j.recording_id WHERE c.id=?', (cid,)).fetchone()
        if row is None or row['lease_id'] != token:
            raise HTTPException(409, 'Chunk lease expired or superseded')
        owner(request, row)
        if completed and row['state'] == 'completed':
            return row
        if row['state'] != 'running' or row['lease_until'] <= time.time():
            raise HTTPException(409, 'Chunk lease expired or superseded')
        return row

    def aggregate(db, jid):
        row = db.execute('SELECT p.duration,t.started FROM preparations p JOIN pipeline_progress t ON t.job_id=p.job_id WHERE p.job_id=?', (jid,)).fetchone()
        if row is None:
            return
        completed = db.execute("SELECT count(*) AS count,coalesce(sum(core_end-core_start),0) AS seconds FROM chunks WHERE job_id=? AND boundary=0 AND state='completed'", (jid,)).fetchone()
        now = time.time()
        payload = dict(audio_processed_seconds=min(row['duration'],completed['seconds']),audio_total_seconds=row['duration'],
                       passages=completed['count'],elapsed_seconds=max(0,now-row['started']),eta_seconds=None)
        db.execute('INSERT INTO job_progress VALUES(?,?,?) ON CONFLICT(job_id) DO UPDATE SET payload=excluded.payload,updated=excluded.updated',
                   (jid,json.dumps(payload),now))

    def chunk_stage(db, row, phase, progress=None):
        total = db.execute('SELECT count(*) FROM chunks WHERE job_id=?', (row['job_id'],)).fetchone()[0]
        stage = f"{phase} chunk {row['ordinal']+1}/{total} · attempt {row['attempts']}/3"
        if progress is not None:
            stage += f' · {int(progress*100)}%'
        db.execute('UPDATE jobs SET stage=? WHERE id=?', (stage,row['job_id']))

    @app.post('/api/worker/tasks/claim', dependencies=[Depends(worker_auth)])
    def claim(request: Request, options: ClaimOptions | None = None):
        worker = getattr(request.state, 'worker_id', None)
        if store().dedicated_preparation and worker == 'prepare':
            job = store().claim(worker)
            if not job:
                return None
            return {**job, 'kind': 'prepare', 'chunk_seconds': core_seconds(job['recording']),
                    'overlap_seconds': store().overlap_seconds}
        with store().db() as db:
            db.execute('BEGIN IMMEDIATE')
            if not store().capacity_available(db, worker):
                return None
            expired = db.execute("SELECT DISTINCT job_id FROM chunks WHERE state='running' AND lease_until<=? AND attempts>=3", (time.time(),)).fetchall()
            for row in expired:
                db.execute("UPDATE jobs SET state='failed',stage='Chunk retries exhausted' WHERE id=?", (row['job_id'],))
                db.execute("UPDATE recordings SET status='failed',error='Chunk lease retries exhausted' WHERE id=(SELECT recording_id FROM jobs WHERE id=?)", (row['job_id'],))
            row = db.execute("SELECT c.*,r.language,r.transcription_provider FROM chunks c JOIN jobs j ON j.id=c.job_id JOIN recordings r ON r.id=j.recording_id WHERE j.state='prepared' AND r.transcription_provider!='openai' AND (c.state='queued' OR (c.state='running' AND c.lease_until<=? AND c.attempts<3)) ORDER BY j.priority*300-j.created DESC,c.ordinal LIMIT 1", (time.time(),)).fetchone()
            if row:
                token = identity()
                db.execute("UPDATE chunks SET state='running',worker=?,lease_id=?,lease_until=?,attempts=attempts+1 WHERE id=?", (worker, token, time.time()+120, row['id']))
                chunk_stage(db, dict(row, attempts=row['attempts']+1), 'Starting')
                return {**dict(row), 'kind': 'chunk', 'lease_id': token, 'lease_seconds': 120, 'path': None, 'result': None}
        # Store.claim repeats the capacity check transactionally.
        job = store().claim(worker)
        if job:
            return {**job, 'kind': 'prepare', 'chunk_seconds': core_seconds(job['recording']), 'overlap_seconds': getattr(store(), 'overlap_seconds', 2)}
        if options and options.live_preview:
            return claim_preview(worker)
        return None

    @app.put('/api/worker/jobs/{jid}/chunks/{index}', dependencies=[Depends(worker_auth)])
    async def upload(jid: str, index: int, request: Request, x_lease_id: str = Header()):
        if not 0 <= index < 4096:
            raise HTTPException(422, 'Invalid chunk index')
        with store().db() as db:
            parent(db, jid, x_lease_id, request)
        directory = store().root / 'results' / jid / x_lease_id
        directory.mkdir(parents=True, exist_ok=True)
        temporary = directory / (identity()+'.part')
        try:
            await receive(request, temporary, 64*1024**2)
            with store().db() as db:
                db.execute('BEGIN IMMEDIATE')
                parent(db, jid, x_lease_id, request)
                temporary.replace(directory / f'chunk-{index:04d}.wav')
        finally:
            temporary.unlink(missing_ok=True)
        return {'index': index}

    @app.post('/api/worker/jobs/{jid}/prepare', dependencies=[Depends(worker_auth)])
    def prepare(jid: str, body: Prepared, request: Request, background_tasks: BackgroundTasks, x_lease_id: str = Header()):
        digest = hashlib.sha256(body.model_dump_json().encode()).hexdigest()
        with store().db() as db:
            db.execute('BEGIN IMMEDIATE')
            previous = db.execute('SELECT * FROM preparations WHERE job_id=?', (jid,)).fetchone()
            job = db.execute('SELECT j.*,r.transcription_provider,r.diarize FROM jobs j JOIN recordings r ON r.id=j.recording_id WHERE j.id=?', (jid,)).fetchone()
            transcription_provider = job['transcription_provider'] if job else None
            if previous and previous['lease_id'] == x_lease_id and previous['result_sha'] == digest:
                owner(request, job)
                return {'status': 'prepared'}
            parent(db, jid, x_lease_id, request)
            directory = store().root / 'results' / jid / x_lease_id
        has_audio = body.has_audio is not False
        if has_audio:
            try:
                Completion(duration=body.duration, segments=[], artifacts=body.artifacts)
            except ValueError as exc:
                raise HTTPException(422, 'Invalid preparation artifacts') from exc
        elif (body.has_video is not True or body.chunks or not body.artifacts or
              any(item.kind != 'frame' for item in body.artifacts)):
            raise HTTPException(422, 'Video-only preparation needs video frames and no audio chunks')
        files, records = {}, []
        def stamp(path):
            value = path.stat()
            return value.st_ino, value.st_size, value.st_mtime_ns
        for artifact in body.artifacts:
            path = directory / artifact.name
            if not path.is_file():
                raise HTTPException(409, 'Artifact upload incomplete')
            files[path] = stamp(path)
            with path.open('rb') as artifact_stream:
                signature = artifact_stream.read(12)
            if artifact.kind == 'audio' and not (signature[:4] == b'RIFF' and signature[8:12] == b'WAVE') or artifact.kind == 'frame' and signature[:3] != b'\xff\xd8\xff':
                raise HTTPException(422, 'Invalid artifact')
        if has_audio:
            try:
                with wave.open(str(directory/'audio.wav')) as audio:
                    frames = audio.getnframes()
                    retained_bytes = directory.joinpath('audio.wav').stat().st_size
                    pcm_bytes = frames * 2
                    if ((audio.getnchannels(),audio.getsampwidth(),audio.getframerate()) != (1,2,16000) or
                            abs(frames/16000-body.duration)>.001 or not 44+pcm_bytes <= retained_bytes <= 44+pcm_bytes+1024**2):
                        raise ValueError('Retained audio format or duration mismatch')
                    audio.setpos(frames-1)
                    if len(audio.readframes(1)) != 2:
                        raise ValueError('Retained audio is truncated')
            except (wave.Error, EOFError, ValueError) as exc:
                raise HTTPException(422, 'Invalid retained audio format or duration') from exc
        cores = [c for c in body.chunks if not c.boundary]
        if has_audio and transcription_provider == 'device' and body.chunks:
            raise HTTPException(422, 'Device transcripts do not accept server transcription chunks')
        if has_audio and transcription_provider != 'device' and (not cores or abs(cores[0].core_start) > .001 or abs(cores[-1].core_end-body.duration) > .001 or any(abs(a.core_end-b.core_start)>.001 for a,b in zip(cores,cores[1:]))):
            raise HTTPException(422, 'Chunk cores must cover the complete recording')
        if not has_audio and body.chunks:
            raise HTTPException(422, 'Video-only preparation cannot contain audio chunks')
        overlap = getattr(store(), 'overlap_seconds', 2)
        seconds = core_seconds(job)
        if any(c.core_end-c.core_start > seconds+5.001 for c in cores):
            raise HTTPException(422, 'Chunk core exceeds configured duration')
        if any(c.core_end-c.core_start < seconds-5.001 for c in cores[:-1]):
            raise HTTPException(422, 'Chunk cuts exceed configured pause window')
        cuts = [c.core_end for c in cores[:-1]]
        boundary = [c for c in body.chunks if c.boundary]
        if transcription_provider == 'openai':
            if boundary or any(abs(c.start-c.core_start)>.001 or abs(c.end-c.core_end)>.001 for c in cores):
                raise HTTPException(422, 'OpenAI chunk audio must contain only its owned core interval')
        elif transcription_provider not in {'openai', 'device'} and (len(boundary) != len(cuts) or any(abs(c.core_start-max(0,cut-overlap))>.001 or abs(c.core_end-min(body.duration,cut+overlap))>.001 for c,cut in zip(boundary,cuts))):
            raise HTTPException(422, 'Every cut requires a context retry')
        for index, chunk in enumerate(body.chunks):
            if not 0 <= chunk.start <= chunk.core_start < chunk.core_end <= chunk.end <= body.duration or chunk.end-chunk.start > 1900:
                raise HTTPException(422, 'Invalid chunk bounds')
            context = max(12, overlap*3) if chunk.boundary else overlap
            if transcription_provider != 'openai' and (abs(chunk.start-max(0,chunk.core_start-(context-overlap if chunk.boundary else context)))>.001 or abs(chunk.end-min(body.duration,chunk.core_end+(context-overlap if chunk.boundary else context)))>.001):
                raise HTTPException(422, 'Chunk context does not match configured overlap')
            path = directory / f'chunk-{index:04d}.wav'
            if not path.is_file() or path.stat().st_size != chunk.bytes:
                raise HTTPException(409, 'Chunk upload incomplete')
            if transcription_provider == 'openai' and chunk.bytes >= OPENAI_FILE_LIMIT:
                raise HTTPException(413, 'OpenAI audio chunk exceeds the 25 MB file limit')
            files[path] = stamp(path)
            hasher = hashlib.sha256()
            with path.open('rb') as stream:
                for block in iter(lambda: stream.read(1024**2), b''):
                    hasher.update(block)
            if hasher.hexdigest() != chunk.sha256:
                raise HTTPException(422, 'Chunk integrity mismatch')
            try:
                with wave.open(str(path)) as wav:
                    frames = wav.getnframes()
                    valid = ((wav.getnchannels(),wav.getsampwidth(),wav.getframerate()) == (1,2,16000) and
                             abs(frames/16000-(chunk.end-chunk.start)) < .001 and path.stat().st_size == 44+frames*2)
            except (wave.Error, EOFError):
                valid = False
            if not valid:
                raise HTTPException(422, 'Chunk WAV format or duration mismatch')
            with wave.open(str(directory/'audio.wav')) as original, wave.open(str(path)) as cropped:
                original.setpos(round(chunk.start*16000))
                remaining = cropped.getnframes()
                while remaining:
                    count = min(remaining,16000)
                    original_data, chunk_data = original.readframes(count), cropped.readframes(count)
                    if len(original_data) != count*2 or original_data != chunk_data:
                        raise HTTPException(422, 'Chunk does not match retained source audio')
                    remaining -= count
            records.append((identity(),jid,index,int(chunk.boundary),chunk.start,chunk.end,chunk.core_start,chunk.core_end,str(path),chunk.bytes,chunk.sha256))
        # Hashing/copy verification must not block unrelated worker heartbeats.
        # Uploads replace files under this same transaction fence, so inode/size/
        # mtime seals close the validation-to-publication race.
        with store().db() as db:
            db.execute('BEGIN IMMEDIATE')
            previous = db.execute('SELECT * FROM preparations WHERE job_id=?', (jid,)).fetchone()
            if previous and previous['lease_id'] == x_lease_id and previous['result_sha'] == digest:
                owner(request, db.execute('SELECT * FROM jobs WHERE id=?', (jid,)).fetchone())
                return {'status':'prepared'}
            job = parent(db, jid, x_lease_id, request)
            transcription_provider = db.execute('SELECT transcription_provider FROM recordings WHERE id=?',
                                                (job['recording_id'],)).fetchone()[0]
            if any(not path.is_file() or stamp(path) != expected for path,expected in files.items()):
                raise HTTPException(409, 'Prepared uploads changed during validation')
            db.executemany('INSERT INTO chunks(id,job_id,ordinal,boundary,start,end,core_start,core_end,path,bytes,sha256) VALUES(?,?,?,?,?,?,?,?,?,?,?)', records)
            db.execute('INSERT INTO preparations(job_id,lease_id,duration,artifacts,result_sha,has_video,has_audio) VALUES(?,?,?,?,?,?,?)',
                       (jid,x_lease_id,body.duration,json.dumps([a.model_dump() for a in body.artifacts]),digest,
                        None if body.has_video is None else int(body.has_video), int(has_audio)))
            db.execute("UPDATE jobs SET state='prepared',progress=.1,stage='Waiting for chunk workers',lease_until=NULL WHERE id=?", (jid,))
            db.execute('UPDATE recordings SET duration=?,has_video=?,has_audio=? WHERE id=?',
                       (body.duration, None if body.has_video is None else int(body.has_video),
                        int(has_audio), job['recording_id']))
            if has_audio:
                db.execute('INSERT INTO pipeline_progress VALUES(?,?)', (jid,time.time()))
                aggregate(db,jid)
            if has_audio and transcription_provider == 'openai':
                db.execute('INSERT OR IGNORE INTO api_transcription_runs(job_id,state,created) VALUES(? ,\'queued\',?)',
                           (jid,time.time()))
            if not has_audio or transcription_provider == 'device':
                app.state.finish_prepared(db,jid)
        if has_audio and transcription_provider == 'openai':
            background_tasks.add_task(run_openai_transcription, app, jid)
        return {'status': 'prepared'}

    @app.get('/api/worker/chunks/{cid}/audio', dependencies=[Depends(worker_auth)])
    def audio(cid: str, request: Request, x_lease_id: str = Header()):
        with store().db() as db:
            row = child(db,cid,x_lease_id,request)
        return FileResponse(row['path'], media_type='audio/wav')

    @app.post('/api/worker/chunks/{cid}/heartbeat', dependencies=[Depends(worker_auth)])
    def heartbeat(cid: str, body: Heartbeat, request: Request, x_lease_id: str = Header()):
        with store().db() as db:
            db.execute('BEGIN IMMEDIATE')
            row = child(db,cid,x_lease_id,request)
            db.execute('UPDATE chunks SET lease_until=? WHERE id=?', (time.time()+120,cid))
            phase = {'Downloading chunk audio':'Downloading audio for',
                     'Transcribing chunk':'Transcribing',
                     'Recovering chunk timestamps':'Recovering timestamps for'}.get(body.stage, 'Processing')
            chunk_stage(db, row, phase, body.progress)
            aggregate(db,row['job_id'])
        return {'lease_seconds': 120}

    @app.post('/api/worker/chunks/{cid}/fail', dependencies=[Depends(worker_auth)])
    def fail(cid: str, body: Failure, request: Request, x_lease_id: str = Header()):
        with store().db() as db:
            db.execute('BEGIN IMMEDIATE')
            row = child(db,cid,x_lease_id,request)
            db.execute("UPDATE chunks SET state=?,error=?,lease_until=NULL WHERE id=?", ('queued' if row['attempts']<3 else 'failed',body.message,cid))
            if row['attempts']<3:
                chunk_stage(db, dict(row, attempts=row['attempts']+1), 'Waiting to retry')
            if row['attempts']>=3:
                db.execute("UPDATE jobs SET state='failed',stage='Chunk failed' WHERE id=?", (row['job_id'],))
                db.execute("UPDATE recordings SET status='failed',error=? WHERE id=(SELECT recording_id FROM jobs WHERE id=?)", (body.message,row['job_id']))
        return {'status': 'failed'}

    def finish_prepared(db, jid):
        recording = db.execute('SELECT * FROM recordings WHERE id=(SELECT recording_id FROM jobs WHERE id=?)', (jid,)).fetchone()
        if recording['has_audio'] == 0 or recording['transcription_provider'] == 'device':
            preparation = db.execute('SELECT * FROM preparations WHERE job_id=?', (jid,)).fetchone()
            job = db.execute('SELECT * FROM jobs WHERE id=?', (jid,)).fetchone()
            artifacts = json.loads(preparation['artifacts'])
            if recording['transcription_provider'] == 'device':
                latest = db.execute('SELECT max(end) FROM segments WHERE recording_id=?', (job['recording_id'],)).fetchone()[0]
                if latest is not None and latest > preparation['duration'] + .1:
                    raise HTTPException(422, 'Device transcript exceeds recording duration')
                for segment in db.execute('SELECT id,text FROM segments WHERE recording_id=?', (job['recording_id'],)):
                    db.execute('INSERT INTO segment_search(text,segment_id,recording_id) VALUES(?,?,?)',
                               (segment['text'], segment['id'], job['recording_id']))
            directory = store().root/'results'/jid/preparation['lease_id']
            for artifact in artifacts:
                db.execute('INSERT INTO artifacts VALUES(?,?,?,?,?)',
                           (job['recording_id'],artifact['name'],artifact['time'],artifact['kind'],str(directory/artifact['name'])))
            digest = hashlib.sha256(json.dumps({'duration':preparation['duration'],'artifacts':artifacts},sort_keys=True).encode()).hexdigest()
            db.execute("UPDATE jobs SET state='completed',progress=1,stage='Ready',result_sha=? WHERE id=?", (digest,jid))
            db.execute("UPDATE recordings SET status='ready',error=NULL,duration=?,has_video=?,has_audio=? WHERE id=?",
                       (preparation['duration'], preparation['has_video'], int(recording['has_audio'] == 1), job['recording_id']))
            return job['recording_id']
        counts = db.execute("SELECT count(*),sum(state='completed') FROM chunks WHERE job_id=?", (jid,)).fetchone()
        if not counts[0] or counts[0] != counts[1]:
            return None
        rows = db.execute('SELECT * FROM chunks WHERE job_id=? ORDER BY ordinal', (jid,)).fetchall()
        values = []
        for item in rows:
            segments = json.loads(item['result'])['segments']
            for segment in segments:
                segment['start'] += item['start']; segment['end'] += item['start']
                for word in segment['words']:
                    word['start'] += item['start']; word['end'] += item['start']
            values.append({**dict(item),'segments':segments})
        speaker_turns = []
        if recording['transcription_provider'] == 'openai':
            segments = []
            for item in rows:
                if item['boundary']:
                    continue
                chunk = json.loads(item['result'])
                for value in chunk['segments']:
                    segment = Segment.model_validate(value)
                    midpoint = (segment.start+segment.end)/2 + item['start']
                    if item['core_start'] <= midpoint < item['core_end']:
                        segments.append(segment.model_copy(update={
                            'start':segment.start+item['start'], 'end':segment.end+item['start']}))
                for turn in chunk.get('speaker_turns', []):
                    midpoint = (turn['start']+turn['end'])/2 + item['start']
                    if item['core_start'] <= midpoint < item['core_end']:
                        speaker_turns.append({**turn,'start':turn['start']+item['start'],'end':turn['end']+item['start']})
            segments.sort(key=lambda segment: (segment.start, segment.end))
        else:
            segments = reconcile(values)
        preparation = db.execute('SELECT * FROM preparations WHERE job_id=?', (jid,)).fetchone()
        job = db.execute('SELECT * FROM jobs WHERE id=?', (jid,)).fetchone()
        published = job['recording_id']
        artifacts = json.loads(preparation['artifacts'])
        final = Completion(duration=preparation['duration'],segments=segments,artifacts=artifacts)
        for segment in final.segments:
            sid = identity()
            db.execute('INSERT INTO segments VALUES(?,?,?,?,?,?)', (sid,published,segment.start,segment.end,segment.text,json.dumps([w.model_dump() for w in segment.words])))
            db.execute('INSERT INTO segment_search VALUES(?,?,?)', (segment.text,sid,published))
        directory = store().root/'results'/jid/preparation['lease_id']
        for artifact in artifacts:
            db.execute('INSERT INTO artifacts VALUES(?,?,?,?,?)', (published,artifact['name'],artifact['time'],artifact['kind'],str(directory/artifact['name'])))
        db.execute("UPDATE jobs SET state='completed',progress=1,stage='Ready',result_sha=? WHERE id=?", (hashlib.sha256(final.model_dump_json().encode()).hexdigest(),jid))
        db.execute("UPDATE recordings SET status='ready',error=NULL,duration=?,has_video=? WHERE id=?",
                   (preparation['duration'], preparation['has_video'], published))
        if recording['has_audio'] and recording['diarize'] and recording['transcription_provider'] == 'local':
            try:
                app.state.schedule_local_diarization(db, published)
            except Exception:
                # Speaker enrichment is optional; never roll back a valid transcript.
                logger.exception('Automatic local diarization could not be queued recording=%s', published)
        if recording['diarize'] and recording['transcription_provider'] == 'openai':
            from .evidence import snapshot
            from .speaker_review import stable_turns
            from .timeline import SourceReference
            state = snapshot(db, store(), published)
            turns = stable_turns(db, published, speaker_turns)
            api_chunks = [item for item in rows if not item['boundary']]
            speaker_model = 'openai:gpt-4o-transcribe-diarize'
            used_full_audio = any(json.loads(item['result']).get('_full_audio') is True for item in api_chunks)
            if len(api_chunks) > 1 and not used_full_audio:
                speaker_model += ':per-clip-identities'
            reference = SourceReference(recording_id=published, source_sha256=state.source_sha256,
                                        interval={'start': 0, 'end': preparation['duration']}, versions=state.versions)
            speaker_job = identity()
            cache_key = hashlib.sha256(f'{jid}:{speaker_model}'.encode()).hexdigest()
            db.execute('INSERT INTO diarization_jobs(id,recording_id,reference,options,cache_key,state,created,model) VALUES(?,?,?,?,?,?,?,?)',
                       (speaker_job,published,reference.model_dump_json(),'{"min_speakers":1,"max_speakers":32}',cache_key,
                        'completed',time.time(),speaker_model))
            db.execute('INSERT INTO diarization_results VALUES(?,?,?,?,?,?) ON CONFLICT(recording_id) DO UPDATE SET job_id=excluded.job_id,source_sha256=excluded.source_sha256,transcript_version=excluded.transcript_version,model=excluded.model,turns=excluded.turns',
                       (published,speaker_job,state.source_sha256,state.versions.transcript,speaker_model,json.dumps(turns)))
            db.execute('UPDATE evidence_versions SET speakers=speakers+1 WHERE recording_id=?',(published,))
        db.execute("UPDATE api_transcription_runs SET state='completed',error=NULL WHERE job_id=? AND state='running'", (jid,))
        return published

    app.state.finish_prepared = finish_prepared

    @app.post('/api/worker/chunks/{cid}/complete', dependencies=[Depends(worker_auth)])
    def complete(cid: str, body: ChunkResult, request: Request, background_tasks: BackgroundTasks, x_lease_id: str = Header()):
        payload = body.model_dump_json()
        digest = hashlib.sha256(payload.encode()).hexdigest()
        published = None
        with store().db() as db:
            db.execute('BEGIN IMMEDIATE')
            row = child(db,cid,x_lease_id,request,completed=True)
            if row['state'] == 'completed':
                if row['result_sha'] != digest:
                    raise HTTPException(409, 'Completed chunk payload changed')
                return {'status': 'completed'}
            if any(s.end > row['end']-row['start']+.01 for s in body.segments) or any(b.start<a.start for a,b in zip(body.segments,body.segments[1:])):
                raise HTTPException(422, 'Chunk timestamps must be local and ordered')
            if any(w.end > row['end']-row['start']+.01 for s in body.segments for w in s.words) or any(b.start<a.start for s in body.segments for a,b in zip(s.words,s.words[1:])):
                raise HTTPException(422, 'Chunk word timestamps must be local and ordered')
            if any(s.text.strip() and not s.words for s in body.segments):
                raise HTTPException(422, 'Word timestamps required for safe reconciliation')
            try:
                validate_words([s.model_dump() for s in body.segments],0,row['end']-row['start'])
            except ValueError as exc:
                raise HTTPException(422,str(exc)) from exc
            db.execute("UPDATE chunks SET state='completed',result=?,result_sha=?,lease_until=NULL WHERE id=?", (payload,digest,cid))
            counts = db.execute("SELECT count(*) AS total,sum(state='completed') AS done FROM chunks WHERE job_id=?", (row['job_id'],)).fetchone()
            completed,total = counts['done'],counts['total']
            aggregate(db,row['job_id'])
            db.execute("UPDATE jobs SET progress=?,stage=? WHERE id=?", (.1+.85*completed/total,f'Chunks {completed}/{total}',row['job_id']))
            if completed == total:
                try:
                    published = finish_prepared(db, row['job_id'])
                except ValueError as exc:
                    db.execute("UPDATE jobs SET state='failed',stage='Boundary review required' WHERE id=?", (row['job_id'],))
                    db.execute("UPDATE recordings SET status='failed',error=? WHERE id=(SELECT recording_id FROM jobs WHERE id=?)", (str(exc),row['job_id']))
                    return {'status': 'boundary_review_required'}
        if published and embeddings.configured:
            background_tasks.add_task(embeddings.refresh,store(),published)
        return {'status': 'completed'}
