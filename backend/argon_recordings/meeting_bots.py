"""Adapters for visible meeting participants. Media requests never carry bot credentials."""
import re
from contextlib import asynccontextmanager
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import AsyncIterator, Protocol
from urllib.parse import parse_qs, urlsplit

import httpx
from .meeting_config import https_origin


def google_meet_url(value):
    url = urlsplit(value)
    if (url.scheme != 'https' or url.netloc.lower() != 'meet.google.com'
            or not re.fullmatch(r'/[a-z]{3}-[a-z]{4}-[a-z]{3}/?', url.path)):
        raise ValueError('Enter a Google Meet link such as https://meet.google.com/abc-defg-hij')
    return 'https://meet.google.com' + url.path.rstrip('/')


class CaptureError(Exception):
    """Safe to display without exposing provider credentials or signed URLs."""


@dataclass(frozen=True)
class Participant:
    id: str
    state: str
    recording: str


class MeetingBot(Protocol):
    def canonical_url(self, value: str) -> str: ...
    def accepted_invitation(self, event: dict, address: str, organizer: str): ...
    def invitations(self, calendar_id: str, *, start: str | None = None, end: str | None = None,
                    event_id: str | None = None) -> AsyncIterator[dict]: ...
    async def join(self, url: str, key: str) -> Participant: ...
    async def find(self, key: str) -> Participant | None: ...
    async def status(self, bot_id: str) -> Participant: ...
    async def stop(self, participant: Participant) -> None: ...
    def audio(self, bot_id: str): ...


class Attendee:
    canonical_url = staticmethod(google_meet_url)

    @staticmethod
    def accepted_invitation(event, address, organizer):
        return accepted_meet(event, address, organizer)

    def __init__(self, origin, key_file, media_origin, *, transport=None, use_login=False):
        self.origin, self.media_origin = https_origin(origin), https_origin(media_origin)
        self.key_file = Path(key_file)
        self.transport = transport
        self.use_login = use_login

    def client(self):
        return httpx.AsyncClient(transport=self.transport, trust_env=False, follow_redirects=False, timeout=30)

    async def api(self, method, path, **kwargs):
        try:
            with self.key_file.open() as key_file:
                key = key_file.read(4097).strip()
        except OSError:
            raise CaptureError('The meeting recorder credential is unavailable.') from None
        if not key or len(key) > 4096 or any(c.isspace() for c in key):
            raise CaptureError('The meeting recorder credential is invalid.')
        async with self.client() as client:
            response = await client.request(method, self.origin + '/api/v1/' + path,
                                            headers={'Authorization': 'Token ' + key}, **kwargs)
        response.raise_for_status()
        return response.json() if response.content else {}

    @staticmethod
    def participant(body):
        bot_id = body.get('id', '')
        if not re.fullmatch(r'bot_[A-Za-z0-9_-]{1,128}', bot_id):
            raise CaptureError('The meeting recorder returned an invalid participant.')
        return Participant(bot_id, body['state'], body['recording_state'])

    async def join(self, url, key):
        body = {'meeting_url': google_meet_url(url), 'bot_name': 'Argon Recordings',
                'deduplication_key': key, 'recording_settings': {'format': 'mp3'},
                'google_meet_settings': {'ui_interaction_mode':'robotic'},
                'transcription_settings': {'enabled': False},
                'bot_chat_message': {'to': 'everyone', 'message': 'Argon Recordings is here to record meeting audio.'}}
        if self.use_login:
            body['google_meet_settings'].update(use_login=True,login_mode='only_if_required')
        return self.participant(await self.api('POST', 'bots', json=body))

    async def find(self, key):
        result = await self.api('GET', 'bots', params={'deduplication_key': key})
        matches = [item for item in result['results'] if item.get('deduplication_key') == key]
        if len(matches) > 1 or result.get('next'):
            raise CaptureError('The meeting recorder returned ambiguous participants.')
        return self.participant(matches[0]) if matches else None

    async def status(self, bot_id):
        participant = self.participant(await self.api('GET', f'bots/{bot_id}'))
        if participant.id != bot_id:
            raise CaptureError('The meeting recorder returned a different participant.')
        return participant

    async def stop(self, participant):
        if participant.state == 'scheduled':
            await self.api('DELETE', f'bots/{participant.id}')
        else:
            await self.api('POST', f'bots/{participant.id}/leave')

    @asynccontextmanager
    async def audio(self, bot_id):
        result = await self.api('GET', f'bots/{bot_id}/recording')
        url = urlsplit(result['url'])
        if url.fragment or https_origin(f'{url.scheme}://{url.netloc}') != self.media_origin:
            raise CaptureError('The meeting audio is outside the configured media storage origin.')
        # The signed storage URL provides its own authorization.
        async with self.client() as client:
            async with client.stream('GET', result['url'], headers={'Accept-Encoding': 'identity'}) as response:
                response.raise_for_status()
                yield response

    async def invitations(self, calendar_id, *, start=None, end=None, event_id=None):
        params = {'calendar_id': calendar_id}
        if event_id:
            params['event_id'] = event_id
        else:
            params.update(start_time_gte=start, start_time_lt=end)
        cursors = set()
        while True:
            body = await self.api('GET', 'calendar_events', params=params)
            for event in body['results']:
                if (event.get('calendar_id') == calendar_id and not event.get('is_deleted')
                        and (not event_id or event.get('id') == event_id)):
                    yield event
            next_page = body.get('next')
            if not next_page:
                return
            # Rebuild the known API URL. Never follow an arbitrary pagination URL with a token.
            cursor = parse_qs(urlsplit(next_page).query).get('cursor', [''])[0]
            if not cursor or cursor in cursors or len(cursors) >= 100:
                raise CaptureError('The meeting calendar returned invalid pagination.')
            cursors.add(cursor)
            params['cursor'] = cursor


def accepted_meet(event, address, organizer):
    """A dedicated calendar can dispatch only its own accepted Google invitations."""
    raw = event.get('raw')
    if not isinstance(raw,dict) or raw.get('status') == 'cancelled':
        return None
    host = raw.get('organizer') or {}
    if not isinstance(host,dict) or str(host.get('email','')).casefold() != organizer:
        return None
    if not any(isinstance(a,dict) and a.get('self') is True and str(a.get('email','')).casefold() == address
               and a.get('responseStatus') == 'accepted' for a in raw.get('attendees') or []):
        return None
    try:
        url = google_meet_url(event['meeting_url'])
        conference = raw.get('conferenceData') or {}
        official = [p.get('uri') for p in conference.get('entryPoints',[]) if isinstance(p,dict) and p.get('entryPointType') == 'video']
        if url not in official and url != raw.get('hangoutLink'):
            return None
        event_id = event['id']
        when = datetime.fromisoformat(event['start_time'].replace('Z', '+00:00'))
        end = datetime.fromisoformat(event['end_time'].replace('Z', '+00:00'))
        if when.tzinfo is None or end.tzinfo is None or end <= when or not re.fullmatch(r'evt_[A-Za-z0-9_-]{1,128}', event_id):
            return None
        return event_id, url, when
    except (KeyError, ValueError, TypeError, AttributeError):
        return None


LIVE_ADAPTERS = {'attendee-google-meet': Attendee}
