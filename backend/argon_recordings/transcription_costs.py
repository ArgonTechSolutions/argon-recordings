"""Coordinator accounting for each paid audio request, including uncertain calls."""
import math

from .ai_settings import controls
from .store import identity


class AudioAdmissionError(ValueError):
    """A fixed, user-visible reason why the coordinator did not send audio."""


LIVE_MODEL = 'gpt-live-transcribe'
LIVE_USD_PER_MINUTE = 0.017
FILE_MODEL = 'gpt-transcribe'
DIARIZED_MODEL = 'gpt-4o-transcribe-diarize'
USD_PER_MINUTE = 0.0045
DIARIZED_AUDIO = 6 / 1_000_000
DIARIZED_TEXT = 2.50 / 1_000_000
DIARIZED_OUTPUT = 10.00 / 1_000_000


def reserve_audio_call(db, generation, chunk_id, rid, model, seconds):
    """Run inside the same BEGIN IMMEDIATE used to claim this chunk."""
    requester = db.execute('SELECT transcription_requester FROM recordings WHERE id=?', (rid,)).fetchone()[0]
    return reserve_transcription(db, generation, chunk_id, rid, requester, model, seconds)


def reserve_transcription(db, generation, chunk_id, rid, requester, model, seconds):
    if not math.isfinite(seconds) or seconds <= 0:
        raise ValueError('Invalid audio duration')
    if model == FILE_MODEL:
        amount = math.ceil(seconds) * USD_PER_MINUTE / 60
    elif model == DIARIZED_MODEL:
        # Model limits per input window. Long audio can be chunked internally.
        windows = max(1, math.ceil(seconds / 30))
        amount = windows * (16_000 * DIARIZED_AUDIO + 2_000 * DIARIZED_OUTPUT)
    else:
        raise ValueError('Unsupported audio pricing model')
    return _reserve(db, generation, chunk_id, rid, requester, model, seconds, amount)


def reserve_live(db, generation, session, requester, seconds):
    # A live session has no saved recording. Use its unique ID for accounting only.
    return _reserve(db, generation, identity(), session, requester, LIVE_MODEL, seconds,
                    math.ceil(seconds) * LIVE_USD_PER_MINUTE / 60)


def _reserve(db, generation, chunk_id, rid, requester, model, seconds, amount):
    config = controls(db, generation.budget)
    if not config.enabled or not generation.key:
        raise AudioAdmissionError('OpenAI transcription is disabled or has no API key configured.')
    period = generation.period()
    if generation.user_limit_exceeded(db, requester, amount, period):
        raise AudioAdmissionError('Your monthly AI cap has insufficient balance for this transcription.')
    if config.monthly_hard_usd is not None and generation.month_cost(db, period) + amount > config.monthly_hard_usd:
        raise AudioAdmissionError('The monthly AI hard limit has insufficient balance for this transcription.')
    call_id = identity()
    db.execute("INSERT INTO audio_call_costs VALUES(?,?,?,?,?,?,?,?,'pending')",
               (call_id, chunk_id, rid, requester, period, model, seconds, amount))
    return call_id


def settle_audio_call(db, call_id, usage):
    row = db.execute("SELECT * FROM audio_call_costs WHERE id=? AND status='pending'", (call_id,)).fetchone()
    if row is None:
        return
    usage = usage if isinstance(usage, dict) else {}
    cost, status = row['cost'], 'estimated'
    if row['model'] == FILE_MODEL:
        seconds = usage.get('seconds') if usage.get('type') == 'duration' else None
        if type(seconds) in (float, int) and math.isfinite(seconds) and seconds > 0:
            cost, status = seconds * USD_PER_MINUTE / 60, 'measured'
        else:
            cost = row['seconds'] * USD_PER_MINUTE / 60
    elif usage.get('type') == 'tokens':
        inputs, outputs = usage.get('input_tokens'), usage.get('output_tokens')
        if type(inputs) is int and type(outputs) is int and inputs >= 0 and outputs >= 0:
            details = usage.get('input_token_details')
            details = details if isinstance(details, dict) else {}
            audio, text = details.get('audio_tokens'), details.get('text_tokens')
            if audio is None and type(text) is int:
                audio = inputs - text
            if text is None and type(audio) is int:
                text = inputs - audio
            if (type(audio) is int and type(text) is int and min(audio,text)>=0
                    and audio+text == inputs):
                cost = audio * DIARIZED_AUDIO + text * DIARIZED_TEXT + outputs * DIARIZED_OUTPUT
                status = 'measured'
            else:
                # No reliable split. Keep a conservative estimate, never claim actual billing.
                audio = text = None
                cost = inputs * DIARIZED_AUDIO + outputs * DIARIZED_OUTPUT
            db.execute('INSERT INTO audio_token_usage VALUES(?,?,?,?,?)',
                       (call_id, inputs, audio, text, outputs))
    db.execute('UPDATE audio_call_costs SET cost=?,status=? WHERE id=?', (cost, status, call_id))


def release_audio_call(db, call_id):
    db.execute("UPDATE audio_call_costs SET cost=0,status='rejected' WHERE id=? AND status='pending'", (call_id,))


def mark_audio_uncertain(db, call_id):
    db.execute("UPDATE audio_call_costs SET status='uncertain' WHERE id=? AND status='pending'", (call_id,))
