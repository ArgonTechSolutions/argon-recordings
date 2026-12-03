import httpx
import pytest

from argon_recordings.meeting_providers import PROVIDERS


EVENT = {
    'status': 'confirmed', 'attendees': [{'self': True, 'responseStatus': 'needsAction'}],
    'start': {'dateTime': '2026-08-12T08:00:00-05:00'}, 'end': {'dateTime': '2026-08-12T09:00:00-05:00'},
    'conferenceData': {'conferenceSolution': {'key': {'type': 'hangoutsMeet'}}, 'conferenceId': 'abc-defg-hij'},
}


def preview(respond):
    with httpx.Client(transport=httpx.MockTransport(respond)) as client:
        return PROVIDERS['google-meet'].preview(client, 'event_one_occurrence')


@pytest.mark.parametrize(('changes', 'state'), [
    ({'status': 'cancelled'}, 'cancelled'), ({'attendees': [{'self': True, 'responseStatus': 'declined'}]}, 'not_invited'),
    ({'attendees': [{'email': 'another@example.org'}]}, 'not_invited'), ({'recurrence': ['RRULE:FREQ=WEEKLY']}, 'unsupported'),
    ({'conferenceData': {}}, 'unsupported'),
])
def test_ineligible_invitation_only_reads_calendar(changes, state):
    def respond(request):
        assert request.url.host == 'www.googleapis.com'
        return httpx.Response(200, json={**EVENT, **changes})

    assert preview(respond).state == state


def test_calendar_occurrence_resolves_only_its_generated_meet_files():
    past = {'name': 'conferenceRecords/previous', 'startTime': '2026-08-05T13:00:00Z', 'endTime': '2026-08-05T14:00:00Z'}
    match = {'name': 'conferenceRecords/today', 'startTime': '2026-08-12T12:58:00Z', 'endTime': '2026-08-12T13:45:00Z'}
    ready = {'name': 'conferenceRecords/today/recordings/A', 'state': 'FILE_GENERATED', 'driveDestination': {'file': 'file-A'}}
    pending = {'name': 'conferenceRecords/today/recordings/B', 'state': 'ENDED'}
    def respond(request):
        assert request.method == 'GET'
        if request.url.host == 'www.googleapis.com':
            assert request.url.path.endswith('/primary/events/event_one_occurrence')
            return httpx.Response(200, json=EVENT)
        assert request.url.host == 'meet.googleapis.com'
        if request.url.path == '/v2/conferenceRecords':
            assert request.url.params['filter'] == 'space.meeting_code = "abc-defg-hij"'
            if 'pageToken' in request.url.params:
                return httpx.Response(200, json={'conferenceRecords': [match]})
            return httpx.Response(200, json={'conferenceRecords': [past], 'nextPageToken': 'next'})
        assert request.url.path == '/v2/conferenceRecords/today/recordings'
        return httpx.Response(200, json={'recordings': [ready, pending, ready]})

    result = preview(respond)
    assert result.state == 'media_available' and result.pending_files == 1
    assert [(a.artifact_id, a.file_id) for a in result.media] == [(ready['name'], 'file-A')]


@pytest.mark.parametrize(('count', 'state'), [(0, 'awaiting_conference'), (1, 'awaiting_recording'), (2, 'needs_selection')])
def test_waiting_or_ambiguous_occurrence_yields_no_media(count, state):
    def respond(request):
        if request.url.host == 'www.googleapis.com':
            return httpx.Response(200, json=EVENT)
        if request.url.path == '/v2/conferenceRecords':
            return httpx.Response(200, json={'conferenceRecords': [
                {'name': f'conferenceRecords/{i}', 'startTime': '2026-08-12T13:10:00Z', 'endTime': '2026-08-12T13:23:00Z'}
                for i in range(count)]})
        assert count == 1
        return httpx.Response(200, json={})

    result = preview(respond)
    assert result.state == state and not result.media
