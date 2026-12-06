"""Preview the recording artifacts for an invited calendar event."""
import argparse
import json
import os
from dataclasses import asdict

import httpx

from argon_recordings.meeting_providers import PROVIDERS


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('provider', choices=PROVIDERS)
    parser.add_argument('event_id', help='Calendar event ID for one occurrence on the invited account')
    args = parser.parse_args()
    token = os.environ.get('MEETING_PREVIEW_ACCESS_TOKEN')
    if not token:
        parser.exit(2, 'Supply a short-lived access token for the invited account via MEETING_PREVIEW_ACCESS_TOKEN.\n')
    try:
        with httpx.Client(headers={'Authorization': f'Bearer {token}'}, trust_env=False,
                          follow_redirects=False, timeout=20) as client:
            result = PROVIDERS[args.provider].preview(client, args.event_id)
    except httpx.HTTPStatusError as error:
        parser.exit(1, f'Provider returned HTTP {error.response.status_code}. Check event access, scopes and quota.\n')
    except httpx.RequestError:
        parser.exit(1, 'The meeting provider could not be reached.\n')
    except (ValueError, KeyError):
        parser.exit(1, 'Invalid event ID or unexpected meeting metadata.\n')
    print(json.dumps(asdict(result), indent=2))


if __name__ == '__main__':
    main()
