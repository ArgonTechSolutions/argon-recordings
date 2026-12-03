# Meeting invitations and the Google Meet pilot

## Record a meeting on Essentials Starter

Open **Upload recording → Recording source → Invite to Google Meet** in the destination project. With a connected participant, paste the Meet link and select **Invite participant**. Admit **Argon Recordings** to the meeting. The participant announces the recording and captures the audio. Argon shows admission and recording status, imports the finished MP3 and queues it for the selected transcription engine. **Stop participant** asks it to leave. **Retry audio import** retrieves the existing recording if transfer failed. A participant can be refused admission or encounter an organization’s meeting restrictions.

**Record a Meet tab** works independently from the participant service. In a browser that supports sharing tab audio, select the Meet tab, enable tab audio and include your microphone to capture your voice. Stop the recording, review it and upload it to the project.

Google lists the Meet Media API developer preview for shutdown on 15 January 2027. The participant pilot uses the regular meeting client through Attendee. Google can change that client and its admission rules. The capture adapter isolates those changes from Argon’s projects, transcriptions and reports. The REST artifact preview below remains available to organizers who already have a native recording. [Google Meet release notes](https://developers.google.com/workspace/meet/release-notes) · [Meet artifacts](https://developers.google.com/workspace/meet/api/guides/artifacts) · [Attendee project](https://github.com/attendee-labs/attendee)

## Connect the optional participant

Configure an existing Attendee instance and its media storage on the Argon coordinator or local installation. The provider handles the visible meeting client. Its transcription is disabled for each invitation. The local coordinator owns project authorization, transcription settings, the upload limit, participant state and audio import. The implementation targets the public contract at revision `7da95241a93aa5c4100a22ac96a58ca69a2acfbe`. [Provider API contract](https://github.com/attendee-labs/attendee/blob/7da95241a93aa5c4100a22ac96a58ca69a2acfbe/docs/openapi.yml)

```toml
[meeting_bot]
provider = "attendee-google-meet"
origin = "https://recorder.example.org"
media_origin = "https://recordings-storage.example.org"
key_file = "/private/attendee-api-key"
```

Use the exact HTTPS origin that serves the signed recording download. The API token uses a private regular file, mounted read-only on the coordinator. The download uses the signed URL and accepts only the configured storage origin. The participant can be replaced by implementing the meeting adapter’s join, lookup, status, stop and audio operations. Argon uses a durable invitation ID to reconcile a lost response before importing the audio into the original project.

For organizations that require signed-in guests, configure the participant’s Google identity in Attendee and set `use_login = true` under `[meeting_bot]`. The adapter then asks Attendee to sign in when required. The meeting host controls admission. [Attendee bot settings](https://docs.attendee.dev/api-reference/tag/bots/post/api/v1/bots)

### Invitations by email

Connect a dedicated Google calendar to Attendee, then set these four optional fields under the same `[meeting_bot]` section. A project owner enables **Join accepted calendar invitations** in the Meet panel. [Attendee calendar integration](https://docs.attendee.dev/guides/calendarintegration)

```toml
calendar_id = "cal_example"
project_id = "11111111111111111111111111111111"
invite_address = "recordings@example.org"
organizer = "host@example.org"
```

The organizer invites that address to a timed Meet event and the calendar identity accepts. Around the start time, the coordinator verifies the configured calendar, organizer, accepted attendee entry and Meet conference link. It rechecks that occurrence before joining, while present and before importing the audio. Withdrawal of the invitation or loss of access stops the participant and cancels import. Calendar captures use self-hosted transcription. The polling interval for new invitations is 30 seconds and the late-join window is five minutes. After a longer outage, a project editor can invite the participant by link. Each recurring occurrence has its own identity. Turning off calendar invitations also stops active calendar participants.

## Preview a native Google recording

Use the Calendar event ID of a single occurrence on the invited account’s primary calendar. Supply that account’s short-lived OAuth access token through the process environment as `MEETING_PREVIEW_ACCESS_TOKEN`. The preview needs Calendar event read access and `meetings.space.readonly`. It reads invitation and recording metadata. It does not download media, change the RSVP or start a paid job. [Calendar events](https://developers.google.com/workspace/calendar/api/v3/reference/events/get) · [Meet conference records](https://developers.google.com/workspace/meet/api/reference/rest/v2/conferenceRecords/list)

```sh
PYTHONPATH=backend python scripts/preview_meeting_invitation.py google-meet EVENT_INSTANCE_ID
```

The installer also packages the preview command. Set `INSTALL_IMAGE` to the image name in `.recordings/installation.json` to run the preview with the packaged Python dependencies.

```sh
docker run --rm -e MEETING_PREVIEW_ACCESS_TOKEN --entrypoint python "$INSTALL_IMAGE" scripts/preview_meeting_invitation.py google-meet EVENT_INSTANCE_ID
```

The adapter checks the invited account’s own attendee entry and the event’s actual Meet conference metadata. It resolves the meeting code against the scheduled interval, including meetings that start early, and follows the matched conference resource. A recurring series needs an occurrence ID. Two overlapping conferences require explicit selection. A code alone is insufficient to identify the recording. [Meet space identifiers](https://developers.google.com/workspace/meet/api/reference/rest/v2/spaces/get)

| Preview state | Meaning |
| --- | --- |
| `cancelled`, `not_invited`, `unsupported` | The event is cancelled, lacks an active invitation for this account, or has no supported timed Meet occurrence. |
| `awaiting_conference` | No matching conference is visible in the authorized account’s results. |
| `needs_selection` | Multiple conference records overlap. Resolve the occurrence before importing. |
| `awaiting_recording` | The matching conference has no generated recording visible yet. The organizer may have left recording off. |
| `media_available` | The response lists generated recording resource IDs and Drive file IDs. `pending_files` counts other recording sessions still awaiting a file. |

One call can produce several MP4 files if recording stops and restarts. Meet metadata can outlast a deleted Drive file. A download needs a separate Drive permission check. [Recording resource](https://developers.google.com/workspace/meet/api/reference/rest/v2/conferenceRecords.recordings) · [Drive download requirements](https://developers.google.com/workspace/drive/api/guides/manage-downloads)

The native preview reads Google recording metadata. The live participant uses the registry in `meeting_bots.py` and the coordinator in `meeting_captures.py`. A controlled Essentials Starter meeting with a connected participant, an admitted guest and a completed audio import is the final live acceptance check.
