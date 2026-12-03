# Meeting invitations and the Google Meet pilot

The first pilot resolves a calendar invitation to recording files that a meeting organizer has generated in Meet. An operator can preview one occurrence today. Automatic calendar monitoring, project import and joining a call as a visible participant are separate implementation stages.

Google announced the shutdown of its real-time Meet Media API for 15 January 2027. The supported Meet REST API can discover recordings saved in the organizer’s Drive. Recording must be enabled for an eligible meeting and a file must be generated. An invitation alone guarantees neither a recording nor permission to download it. [Meet release notes](https://developers.google.com/workspace/meet/release-notes) · [Meet artifacts](https://developers.google.com/workspace/meet/api/guides/artifacts)

## Run the read-only pilot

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

## From preview to automatic import

1. Bind a provider connection and its invitation address to an Argon project through an authorized project owner. Use a dedicated Workspace identity for the pilot. Decide who may invite it and which organizer can supply a readable recording. The UI should show that project and the invitation address.
2. Observe changes on the connected calendar and persist the sync cursor after processing all returned pages. Process cancellations, declines, reschedules and recurrence exceptions. A notification schedules discovery. The service rereads the authorized event before considering any media. [Calendar incremental synchronization](https://developers.google.com/workspace/calendar/api/guides/sync)
3. Call the adapter through `MeetingProvider.preview`. The registry in `backend/argon_recordings/meeting_providers.py` maps provider names to adapters. An adapter owns provider URLs, scopes, occurrence matching and artifact discovery. It returns a common state and media references. Additional platforms can implement that interface with their own discovery rules.
4. Extend each adapter with a streaming media reader. In a coordinator-owned job, check project membership and Drive download access, then feed the bytes through the existing recording creation and upload controls. Persist the destination recording ID before transfer. Enforce a unique key over connection, project and provider artifact ID so retries resume the same recording. Select the transcription engine and diarization through the project’s explicit settings.
5. Record completion, missing recording, revoked access and size-limit failures in the project. Give pending recordings a retry deadline. Failed transfers retain their state and permit an explicit retry. The connector must not enqueue a second paid transcription after an ambiguous completion.

Post-meeting import is a moderate integration with documented APIs. The operational work is identity, access, reliable delivery and recovery. A live attendee is a different, higher-complexity integration requiring a supported media transport, a visible participant identity, admission and handling for recording consent. Browser capture in the app is available when someone at the meeting can share the relevant tab or microphone.

Pilot acceptance requires a controlled Workspace invitation with recording enabled, a confirmed downloadable file, and a second occurrence reusing the same Meet code. Also exercise denied access and a call with recording off. The local fixture suite covers the discovery contract. Live Workspace authorization and automatic import remain outstanding.
