"""Stateless Streamable HTTP transport. No shared user session or outbound API calls."""
from contextlib import AsyncExitStack, asynccontextmanager
from contextvars import ContextVar
from urllib.parse import urlsplit

import httpx
from starlette.concurrency import run_in_threadpool
from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route

from . import mcp_oauth
from .languages import LANGUAGES, preferred_language


class RemoteMCP:
    def __init__(self, app):
        self.app=app
        self.context=ContextVar('mcp_request')

    def connection(self):
        origin,principal=self.context.get()

        async def evidence(scope,receive,send):
            # Only the fixed, typed evidence paths may use this in-process principal.
            if not scope['path'].startswith('/api/agent/'):
                raise RuntimeError('Invalid MCP API path')
            scope['mcp_principal']=principal
            await self.app(scope,receive,send)

        return origin,{},httpx.ASGITransport(app=evidence)

    @asynccontextmanager
    async def lifespan(self):
        manager=self.app.state.accounts
        if not manager.enabled:
            yield
            return
        from mcp.server.transport_security import TransportSecuritySettings
        from .mcp_tools import build_server
        hosts=['localhost','127.0.0.1','[::1]']
        origins=[scheme+'://'+host for scheme in ('http','https') for host in hosts]
        security=TransportSecuritySettings(
            allowed_hosts=hosts+[h+':*' for h in hosts],
            allowed_origins=origins+[o+':*' for o in origins])
        if manager.public_url:
            security.allowed_hosts.append(urlsplit(manager.public_url).netloc)
            security.allowed_origins.append(manager.public_url)
        # Tool metadata is registered at startup. Keep it immutable for
        # concurrent clients, with the same per-request principal in either language.
        self.sessions = {}
        async with AsyncExitStack() as stack:
            for language in LANGUAGES:
                server = build_server(self.connection, language)
                server.streamable_http_app(stateless_http=True, json_response=True,
                                           max_request_body_size=65536, transport_security=security)
                self.sessions[language] = server.session_manager
                await stack.enter_async_context(server.session_manager.run())
            yield

    async def __call__(self,scope,receive,send):
        request=Request(scope)
        manager=self.app.state.accounts
        issuer=mcp_oauth.issuer_for(manager,request)
        principal=await run_in_threadpool(mcp_oauth.authenticate,manager,request,issuer)
        if not principal:
            challenge=f'Bearer resource_metadata="{issuer}/.well-known/oauth-protected-resource/mcp", scope="{mcp_oauth.SCOPE}"'
            response=JSONResponse({'error':'unauthorized'},status_code=401,
                                  headers={**mcp_oauth.PRIVATE,'WWW-Authenticate':challenge})
            return await response(scope,receive,send)
        token=self.context.set((issuer,principal))
        try:
            language = preferred_language(request.headers.get("accept-language", ""))
            await self.sessions[language].handle_request(scope,receive,send)
        finally:
            self.context.reset(token)


def install(app):
    mcp_oauth.install(app)
    endpoint=RemoteMCP(app)
    app.router.routes.append(Route('/mcp',endpoint,methods=['GET','POST','DELETE']))
    return endpoint
