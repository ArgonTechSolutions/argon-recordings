"""Compatibility entrypoint for existing local stdio clients."""
import ipaddress
import logging
import os
from pathlib import Path
import re
import stat
import sys
from urllib.parse import urlsplit

TOKEN_PATTERN = r"^rec_agent_[A-Za-z0-9_-]{43}$"


def _origin() -> tuple[str, bool]:
    raw = os.environ.get("ARGON_RECORDINGS_API_ORIGIN", "")
    try:
        parsed = urlsplit(raw)
        port = parsed.port
    except ValueError as exc:
        raise RuntimeError("ARGON_RECORDINGS_API_ORIGIN is invalid") from exc
    if (parsed.scheme not in {"http", "https"} or not parsed.hostname or parsed.username is not None
            or parsed.password is not None or parsed.path or parsed.query or parsed.fragment
            or any(c.isspace() or c in "\\?#" or ord(c) < 32 for c in raw)):
        raise RuntimeError("ARGON_RECORDINGS_API_ORIGIN must be an HTTP origin without path or credentials")
    if port is not None and not 1 <= port <= 65535:
        raise RuntimeError("ARGON_RECORDINGS_API_ORIGIN has an invalid port")
    loopback = parsed.hostname.lower() == "localhost"
    try:
        loopback = loopback or ipaddress.ip_address(parsed.hostname).is_loopback
    except ValueError:
        pass
    if parsed.scheme == "http" and not loopback:
        raise RuntimeError("HTTP API origins are allowed only on loopback; use HTTPS otherwise")
    return raw.rstrip("/"), loopback


def _token(origin_is_loopback: bool) -> str:
    env_token = os.environ.get("ARGON_AGENT_TOKEN")
    if env_token is not None:
        if (os.environ.get("ARGON_AGENT_ALLOW_ENV_TOKEN") != "1" or not origin_is_loopback
                or not re.fullmatch(TOKEN_PATTERN, env_token)):
            raise RuntimeError("Environment credentials are permitted only for explicit loopback tests")
        return env_token
    token_file = os.environ.get("ARGON_AGENT_TOKEN_FILE", "")
    if not token_file:
        raise RuntimeError("Configure ARGON_AGENT_TOKEN_FILE")
    nofollow = getattr(os, "O_NOFOLLOW", None)
    if nofollow is None:
        raise RuntimeError("This platform cannot securely open the agent token file")
    descriptor = None
    try:
        descriptor = os.open(token_file, os.O_RDONLY | nofollow)
        metadata = os.fstat(descriptor)
        if not stat.S_ISREG(metadata.st_mode) or stat.S_IMODE(metadata.st_mode) != 0o600:
            raise RuntimeError("Agent token file must be a regular file with mode 0600")
        with os.fdopen(descriptor, "r", encoding="ascii") as handle:
            descriptor = None
            value = handle.read(128).strip()
    except RuntimeError:
        raise
    except (OSError, UnicodeError) as exc:
        raise RuntimeError("Agent token file is unavailable") from exc
    finally:
        if descriptor is not None:
            os.close(descriptor)
    if not re.fullmatch(TOKEN_PATTERN, value):
        raise RuntimeError("Agent token file has an invalid credential")
    return value


def create_server():
    if Path(__file__).with_name("mcp_tools.py").is_file():
        from mcp_tools import build_server
    else:
        sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend"))
        from argon_recordings.mcp_tools import build_server
    origin, loopback = _origin()
    bearer = _token(loopback)
    locale = (os.getenv("ARGON_MCP_LANGUAGE") or os.getenv("LC_ALL") or
              os.getenv("LC_MESSAGES") or os.getenv("LANG") or "en")
    language = "es" if re.split(r"[-_.@]", locale.lower())[0] == "es" else "en"
    return build_server(lambda: (origin, {"Authorization": f"Bearer {bearer}"}, None), language)


def main() -> None:
    logging.getLogger("httpx").setLevel(logging.CRITICAL + 1)
    create_server().run(transport="stdio")


if __name__ == "__main__":
    main()
