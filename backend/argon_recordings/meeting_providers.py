"""Read-only invitation discovery for the meeting provider pilot."""
import re
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Literal, Protocol

import httpx


@dataclass(frozen=True)
class MeetingMedia:
    artifact_id: str
    file_id: str
    mime_type: str


@dataclass(frozen=True)
class InvitationPreview:
    event_id: str
    state: Literal['cancelled', 'not_invited', 'unsupported', 'awaiting_conference',
                   'needs_selection', 'awaiting_recording', 'media_available']
    media: tuple[MeetingMedia, ...] = ()
    pending_files: int = 0


class MeetingProvider(Protocol):
    def preview(self, client: httpx.Client, event_id: str) -> InvitationPreview: ...


def timestamp(value: str) -> datetime:
    instant = datetime.fromisoformat(value.replace('Z', '+00:00'))
    if instant.utcoffset() is None:
        raise ValueError('The event needs timestamps with a UTC offset.')
    return instant


class GoogleMeet:
    calendar = 'https://www.googleapis.com/calendar/v3/calendars/primary/events'
    meet = 'https://meet.googleapis.com/v2'

    def pages(self, client, path, field, **params):
        seen = set()
        while True:
            response = client.get(f'{self.meet}/{path}', params=params)
            response.raise_for_status()
            page = response.json()
            yield from page.get(field, ())
            token = page.get('nextPageToken')
            if not token:
                return
            if token in seen:
                raise ValueError('Meet repeated a pagination token.')
            seen.add(token)
            params['pageToken'] = token

    def preview(self, client: httpx.Client, event_id: str) -> InvitationPreview:
        if not re.fullmatch(r'[A-Za-z0-9_-]{1,1024}', event_id):
            raise ValueError('Choose a Calendar event ID for a single occurrence.')
        response = client.get(f'{self.calendar}/{event_id}')
        response.raise_for_status()
        event = response.json()
        if event.get('status') == 'cancelled':
            return InvitationPreview(event_id, 'cancelled')
        if not any(a.get('self') and a.get('responseStatus') != 'declined' for a in event.get('attendees', ())):
            return InvitationPreview(event_id, 'not_invited')
        conference = event.get('conferenceData', {})
        code = conference.get('conferenceId', '')
        solution = conference.get('conferenceSolution', {}).get('key', {}).get('type')
        start = event.get('start', {}).get('dateTime')
        end = event.get('end', {}).get('dateTime')
        if (solution != 'hangoutsMeet' or not re.fullmatch(r'[a-z]{3}-[a-z]{4}-[a-z]{3}', code)
                or event.get('recurrence') or not start or not end):
            return InvitationPreview(event_id, 'unsupported')
        start_time, end_time = timestamp(start), timestamp(end)
        if start_time >= end_time:
            raise ValueError('Invalid scheduled interval.')
        # Calendar series can reuse a Meet code. Match a conference occurrence,
        # then follow its immutable resource name for all recording lookups.
        matches = set()
        now = datetime.now(timezone.utc)
        for record in self.pages(client, 'conferenceRecords', 'conferenceRecords',
                                 filter=f'space.meeting_code = "{code}"'):
            finish = record.get('endTime')
            observed_end = timestamp(finish) if finish else now
            if timestamp(record['startTime']) < end_time and observed_end > start_time:
                matches.add(record['name'])
                if len(matches) > 1:
                    return InvitationPreview(event_id, 'needs_selection')
        if not matches:
            return InvitationPreview(event_id, 'awaiting_conference')
        parent = matches.pop()
        if not re.fullmatch(r'conferenceRecords/[A-Za-z0-9_-]+', parent):
            raise ValueError('Invalid conference resource.')
        media = {}
        pending = 0
        for item in self.pages(client, f'{parent}/recordings', 'recordings'):
            resource = item.get('name', '')
            if not re.fullmatch(re.escape(parent) + r'/recordings/[A-Za-z0-9_-]+', resource):
                raise ValueError('Recording resource does not belong to the conference.')
            file_id = item.get('driveDestination', {}).get('file')
            if item.get('state') == 'FILE_GENERATED' and file_id:
                media[resource] = MeetingMedia(resource, file_id, 'video/mp4')
            else:
                pending += 1
        return InvitationPreview(event_id, 'media_available' if media else 'awaiting_recording',
                                 tuple(media.values()), pending)


PROVIDERS: dict[str, MeetingProvider] = {'google-meet': GoogleMeet()}
