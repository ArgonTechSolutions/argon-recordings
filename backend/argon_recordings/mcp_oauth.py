"""OAuth authorization code flow for this instance's single MCP resource."""
import base64
import hmac
import json
import re
import secrets
import time
from urllib.parse import parse_qsl, unquote_plus, urlencode

from authlib.oauth2.rfc7636 import create_s256_code_challenge
from fastapi import HTTPException, Request
from fastapi.responses import JSONResponse, RedirectResponse, Response
from pydantic import Field
from starlette.concurrency import run_in_threadpool

from .accounts import digest
from .agent_grants import GrantInput, Principal, insert_grant, validate_grant
from .contracts import Strict
from .store import identity

SCHEMA = """
CREATE TABLE IF NOT EXISTS mcp_clients(
 id TEXT PRIMARY KEY,issuer TEXT NOT NULL,name TEXT NOT NULL,redirects TEXT NOT NULL,
 method TEXT NOT NULL,secret_digest TEXT,created REAL NOT NULL);
CREATE TABLE IF NOT EXISTS mcp_flows(
 id TEXT PRIMARY KEY,client_id TEXT NOT NULL REFERENCES mcp_clients(id),browser TEXT NOT NULL,
 redirect TEXT NOT NULL,state TEXT,challenge TEXT NOT NULL,expires REAL NOT NULL,
 code_digest TEXT UNIQUE,user_id TEXT REFERENCES users(id),approval TEXT);
CREATE TABLE IF NOT EXISTS mcp_tokens(
 grant_id TEXT PRIMARY KEY REFERENCES agent_grants(id) ON DELETE CASCADE,
 client_id TEXT NOT NULL REFERENCES mcp_clients(id),access_expires REAL NOT NULL,refresh_digest TEXT UNIQUE NOT NULL);
CREATE TABLE IF NOT EXISTS mcp_spent_refresh(
 digest TEXT PRIMARY KEY, grant_id TEXT NOT NULL REFERENCES mcp_tokens(grant_id) ON DELETE CASCADE);
CREATE INDEX IF NOT EXISTS mcp_refresh_by_grant ON mcp_spent_refresh(grant_id);
"""
SCOPE = 'recordings'
PRIVATE = {'Cache-Control':'no-store', 'Pragma':'no-cache', 'Referrer-Policy':'no-referrer'}
METHODS = ('none','client_secret_post','client_secret_basic')


class Decision(Strict):
    approve: bool
    project_ids: list[str] = Field(default_factory=list, max_length=20)
    derive_media: bool = False
    expires_in_days: int = Field(default=30,ge=1,le=30)


def issuer_for(manager,request):
    if not manager.enabled:
        raise HTTPException(404,'MCP requires account mode')
    # Never derive a public issuer or audience from forwarded headers.
    if manager.public_url:
        return manager.public_url
    if request.url.hostname not in {'localhost','127.0.0.1','::1'}:
        raise HTTPException(400,'Configure an HTTPS public URL for remote MCP')
    return str(request.base_url).rstrip('/')


def oauth_error(error, status=400):
    return JSONResponse({'error':error},status_code=status,headers=PRIVATE)


def allowed_redirect(uri):
    # Public registration never performs outbound discovery or follows arbitrary links.
    if not isinstance(uri,str) or len(uri)>512:
        return False
    if uri=='https://chatgpt.com/connector_platform_oauth_redirect':
        return True
    match=re.fullmatch(r'http://(?:127\.0\.0\.1|localhost|\[::1\]):([1-9]\d{0,4})(?:/[A-Za-z0-9._~/-]*)?',uri,re.ASCII)
    return bool(match and int(match[1])<=65535 and '..' not in uri)


def limited(manager,request,kind,maximum):
    manager.limit('mcp:'+kind+':'+(request.client.host if request.client else ''),maximum=maximum)


def register(manager,issuer,body):
    if not isinstance(body,dict):
        return oauth_error('invalid_client_metadata')
    redirects=body.get('redirect_uris')
    method=body.get('token_endpoint_auth_method','client_secret_basic')
    name=body.get('client_name') or 'MCP client'
    grants=body.get('grant_types',['authorization_code','refresh_token'])
    if (not isinstance(redirects,list) or not 1<=len(redirects)<=5 or
            not all(allowed_redirect(uri) for uri in redirects)):
        return oauth_error('invalid_redirect_uri')
    if (not isinstance(name,str) or not name.strip() or len(name)>80 or not name.isprintable()
            or method not in METHODS or body.get('scope',SCOPE) not in (SCOPE,'',None)
            or not isinstance(grants,list) or 'authorization_code' not in grants
            or any(t not in ('authorization_code','refresh_token') for t in grants)
            or body.get('response_types',['code'])!=['code']):
        return oauth_error('invalid_client_metadata')
    client_id=identity()
    secret=None if method=='none' else secrets.token_urlsafe(32)
    now=int(time.time())
    with manager.store.db() as db:
        db.execute('BEGIN IMMEDIATE')
        db.execute('DELETE FROM mcp_flows WHERE expires<=?',(now,))
        db.execute('DELETE FROM mcp_spent_refresh WHERE grant_id IN '
                   '(SELECT id FROM agent_grants WHERE revoked IS NOT NULL OR expires<=?)',(now,))
        db.execute('DELETE FROM mcp_clients WHERE created<? AND id NOT IN (SELECT client_id FROM mcp_flows) '
                   'AND id NOT IN (SELECT client_id FROM mcp_tokens)',(now-30*86400,))
        if db.execute('SELECT count(*) FROM mcp_clients').fetchone()[0]>=10000:
            return oauth_error('temporarily_unavailable',503)
        db.execute('INSERT INTO mcp_clients VALUES(?,?,?,?,?,?,?)',
                   (client_id,issuer,name.strip(),json.dumps(redirects),method,digest(secret) if secret else None,now))
    info={'client_id':client_id,'client_id_issued_at':now,'client_name':name.strip(),'redirect_uris':redirects,
          'response_types':['code'],'grant_types':['authorization_code','refresh_token'],
          'token_endpoint_auth_method':method,'scope':SCOPE}
    if secret:
        info.update(client_secret=secret,client_secret_expires_at=0)
    return JSONResponse(info,status_code=201,headers=PRIVATE)


def flow_for(db,request,flow,issuer):
    browser=request.cookies.get('recordings_mcp','')
    row=db.execute('SELECT f.*,c.name FROM mcp_flows f JOIN mcp_clients c ON c.id=f.client_id '
                   'WHERE f.id=? AND c.issuer=? AND f.expires>? AND f.code_digest IS NULL',
                   (flow,issuer,time.time())).fetchone()
    if not row or not browser or not hmac.compare_digest(row['browser'],digest(browser)):
        raise HTTPException(400,'This request expired or was already handled. Start sign-in again from your MCP client.')
    return row


def client_for(db,issuer,form,request):
    client_id=form.get('client_id','')
    secret=form.get('client_secret')
    method='client_secret_post' if secret is not None else 'none'
    headers=request.headers.getlist('authorization')
    if headers:
        if len(headers)!=1 or secret is not None or not headers[0].startswith('Basic '):
            return None
        try:
            basic=base64.b64decode(headers[0][6:],validate=True).decode('ascii')
            identifier,password=basic.split(':',1)
        except (ValueError,UnicodeError):
            return None
        if client_id and client_id!=unquote_plus(identifier):
            return None
        client_id,secret,method=unquote_plus(identifier),unquote_plus(password),'client_secret_basic'
    client=db.execute('SELECT * FROM mcp_clients WHERE id=? AND issuer=? AND method=?',
                      (client_id,issuer,method)).fetchone()
    if client and (method=='none' or hmac.compare_digest(client['secret_digest'],digest(secret))):
        return client
    return None


def revoke(manager,db,gid):
    if db.execute('UPDATE agent_grants SET revoked=? WHERE id=? AND revoked IS NULL',(time.time(),gid)).rowcount:
        uid=db.execute('SELECT user_id FROM agent_grants WHERE id=?',(gid,)).fetchone()[0]
        manager.audit(db,uid,'agent-grant-revoked',gid)


def exchange(manager,issuer,request,form,revoking):
    if form.get('resource',issuer+'/mcp')!=issuer+'/mcp':
        return oauth_error('invalid_target')
    if form.get('scope',SCOPE)!=SCOPE:
        return oauth_error('invalid_scope')
    with manager.store.db() as db:
        db.execute('BEGIN IMMEDIATE')
        client=client_for(db,issuer,form,request)
        if not client:
            return oauth_error('invalid_client',401)
        cid=client['id']
        if revoking:
            hashed=digest(form.get('token',''))
            row=db.execute('SELECT g.id FROM agent_grants g JOIN mcp_tokens t ON t.grant_id=g.id '
                           'WHERE t.client_id=? AND (g.digest=? OR t.refresh_digest=?)',(cid,hashed,hashed)).fetchone()
            if row: revoke(manager,db,row['id'])
            return Response(status_code=200,headers=PRIVATE)
        now=time.time()
        access='rec_mcp_'+secrets.token_urlsafe(32)
        refresh=secrets.token_urlsafe(48)
        if form.get('grant_type')=='authorization_code':
            row=db.execute('SELECT f.* FROM mcp_flows f JOIN users u ON u.id=f.user_id '
                           'WHERE f.code_digest=? AND client_id=? AND expires>? AND NOT u.disabled',
                           (digest(form.get('code','')),cid,now)).fetchone()
            verifier=form.get('code_verifier','')
            if (not row or form.get('redirect_uri')!=row['redirect']
                    or not re.fullmatch(r'[a-zA-Z0-9._~-]{43,128}',verifier)
                    or not hmac.compare_digest(create_s256_code_challenge(verifier),row['challenge'])):
                return oauth_error('invalid_grant')
            db.execute('DELETE FROM mcp_flows WHERE id=?',(row['id'],))
            try:
                grant=insert_grant(manager,db,row['user_id'],GrantInput.model_validate_json(row['approval']),digest(access))
            except HTTPException:
                return oauth_error('invalid_grant')
            gid,expires=grant.id,grant.expires
            db.execute('INSERT INTO mcp_tokens VALUES(?,?,?,?)',(gid,cid,min(expires,now+3600),digest(refresh)))
        elif form.get('grant_type')=='refresh_token':
            old=digest(form.get('refresh_token',''))
            row=db.execute('SELECT g.* FROM mcp_tokens t JOIN agent_grants g ON t.grant_id=g.id '
                           'JOIN users u ON g.user_id=u.id WHERE t.refresh_digest=? AND t.client_id=? '
                           'AND g.expires>? AND g.revoked IS NULL AND NOT u.disabled',(old,cid,now)).fetchone()
            if not row:
                spent=db.execute('SELECT s.grant_id FROM mcp_spent_refresh s JOIN mcp_tokens t ON s.grant_id=t.grant_id '
                                 'WHERE s.digest=? AND t.client_id=?',(old,cid)).fetchone()
                if spent: revoke(manager,db,spent[0])
                return oauth_error('invalid_grant')
            gid,expires=row['id'],row['expires']
            # A 30-day grant normally rotates about 720 times. Bound replay
            # tracking even for a malfunctioning client rotating in a loop.
            if db.execute('SELECT count(*) FROM mcp_spent_refresh WHERE grant_id=?',(gid,)).fetchone()[0]>=2048:
                revoke(manager,db,gid)
                return oauth_error('invalid_grant')
            db.execute('INSERT INTO mcp_spent_refresh VALUES(?,?)',(old,gid))
            db.execute('UPDATE agent_grants SET digest=? WHERE id=?',(digest(access),gid))
            db.execute('UPDATE mcp_tokens SET refresh_digest=?,access_expires=? WHERE grant_id=?',
                       (digest(refresh),min(expires,now+3600),gid))
        else:
            return oauth_error('unsupported_grant_type')
        return JSONResponse({'access_token':access,'token_type':'Bearer','scope':SCOPE,
                             'expires_in':int(min(3600,expires-now)),'refresh_token':refresh},headers=PRIVATE)


def authenticate(manager,request,issuer):
    headers=request.headers.getlist('authorization')
    if len(headers)!=1 or not re.fullmatch(r'Bearer rec_mcp_[A-Za-z0-9_-]{43}',headers[0]):
        return None
    limited(manager,request,'api',600)
    with manager.store.db() as db:
        now=time.time()
        row=db.execute('SELECT g.* FROM agent_grants g JOIN mcp_tokens t ON g.id=t.grant_id '
                       'JOIN mcp_clients c ON c.id=t.client_id JOIN users u ON g.user_id=u.id '
                       'WHERE g.digest=? AND c.issuer=? AND t.access_expires>? AND g.expires>? '
                       'AND g.revoked IS NULL AND NOT u.disabled',(digest(headers[0][7:]),issuer,now,now)).fetchone()
        if row:
            return Principal(row['id'],row['user_id'],tuple(json.loads(row['projects'])),bool(row['derive']))
    return None


def install(app):
    def instance(request):
        manager=app.state.accounts
        return manager,issuer_for(manager,request)

    @app.get('/.well-known/oauth-protected-resource/mcp')
    @app.get('/.well-known/oauth-protected-resource')
    def resource_metadata(request: Request):
        _,issuer=instance(request)
        return {'resource':issuer+'/mcp','authorization_servers':[issuer],'scopes_supported':[SCOPE],
                'bearer_methods_supported':['header'],'resource_name':'Argon Recordings'}

    @app.get('/.well-known/oauth-authorization-server')
    def server_metadata(request: Request):
        _,issuer=instance(request)
        return {'issuer':issuer,'authorization_endpoint':issuer+'/oauth/authorize',
                'registration_endpoint':issuer+'/oauth/register','token_endpoint':issuer+'/oauth/token',
                'revocation_endpoint':issuer+'/oauth/revoke','code_challenge_methods_supported':['S256'],
                'token_endpoint_auth_methods_supported':METHODS,'scopes_supported':[SCOPE],
                'response_types_supported':['code'],'grant_types_supported':['authorization_code','refresh_token'],
                'authorization_response_iss_parameter_supported':True}

    @app.post('/oauth/register',status_code=201)
    async def registration(request: Request):
        manager,issuer=instance(request)
        await run_in_threadpool(limited,manager,request,'register',30)
        try:
            body=await request.json()
        except (ValueError,UnicodeError):
            return oauth_error('invalid_client_metadata')
        return await run_in_threadpool(register,manager,issuer,body)

    @app.get('/oauth/authorize')
    def authorize(request: Request):
        manager,issuer=instance(request)
        limited(manager,request,'authorize',60)
        params=request.query_params
        if (len(params)!=len(params.multi_items()) or len(request.url.query)>8192
                or params.get('response_type')!='code' or params.get('code_challenge_method')!='S256'
                or not re.fullmatch(r'[A-Za-z0-9_-]{43}',params.get('code_challenge',''))):
            return oauth_error('invalid_request')
        if params.get('scope',SCOPE)!=SCOPE:
            return oauth_error('invalid_scope')
        if params.get('resource',issuer+'/mcp')!=issuer+'/mcp':
            return oauth_error('invalid_target')
        with manager.store.db() as db:
            db.execute('BEGIN IMMEDIATE')
            client=db.execute('SELECT * FROM mcp_clients WHERE id=? AND issuer=?',
                              (params.get('client_id',''),issuer)).fetchone()
            redirect=params.get('redirect_uri','')
            if not client or redirect not in json.loads(client['redirects']) or not allowed_redirect(redirect):
                return oauth_error('invalid_request')
            flow=identity()
            browser=secrets.token_urlsafe(32)
            db.execute('DELETE FROM mcp_flows WHERE expires<=?',(time.time(),))
            if db.execute('SELECT count(*) FROM mcp_flows').fetchone()[0]>=2000:
                return oauth_error('temporarily_unavailable',503)
            db.execute('INSERT INTO mcp_flows(id,client_id,browser,redirect,state,challenge,expires) VALUES(?,?,?,?,?,?,?)',
                       (flow,client['id'],digest(browser),redirect,params.get('state'),params['code_challenge'],time.time()+600))
        response=RedirectResponse(issuer+'/?mcp='+flow,status_code=303,headers=PRIVATE)
        response.set_cookie('recordings_mcp',browser,httponly=True,secure=manager.secure,
                            path='/api/auth/mcp-consent',max_age=600,samesite='lax')
        return response

    def account(request):
        manager,issuer=instance(request)
        if request.headers.get('x-session-audience','app')!='app':
            raise HTTPException(403,'Sign in to the Recordings application')
        return manager,issuer,request.state.account['id']

    @app.get('/api/auth/mcp-consent/{flow}')
    def consent(flow: str,request: Request):
        manager,issuer,_=account(request)
        with manager.store.db() as db:
            row=flow_for(db,request,flow,issuer)
            return {'client_name':row['name'],'redirect_uri':row['redirect'],'expires':row['expires']}

    @app.post('/api/auth/mcp-consent/{flow}')
    def decide(flow: str,body: Decision,request: Request):
        manager,issuer,uid=account(request)
        with manager.store.db() as db:
            db.execute('BEGIN IMMEDIATE')
            row=flow_for(db,request,flow,issuer)
            params={'iss':issuer}
            if row['state'] is not None:
                params['state']=row['state']
            if body.approve:
                if not body.project_ids:
                    raise HTTPException(422,'Select at least one project')
                grant=GrantInput(label=row['name'],project_ids=body.project_ids,
                                 derive_media=body.derive_media,expires_in_days=body.expires_in_days)
                validate_grant(db,uid,grant)
                params['code']=secrets.token_urlsafe(32)
                db.execute('UPDATE mcp_flows SET code_digest=?,user_id=?,approval=?,expires=? WHERE id=?',
                           (digest(params['code']),uid,grant.model_dump_json(),time.time()+120,flow))
            else:
                db.execute('DELETE FROM mcp_flows WHERE id=?',(flow,))
                params['error']='access_denied'
        response=JSONResponse({'redirect_uri':row['redirect']+'?'+urlencode(params)},headers=PRIVATE)
        response.delete_cookie('recordings_mcp',path='/api/auth/mcp-consent')
        return response

    async def handle_token(request,revoking):
        manager,issuer=instance(request)
        await run_in_threadpool(limited,manager,request,'exchange',120)
        if request.headers.get('content-type','').split(';')[0].lower()!='application/x-www-form-urlencoded':
            return oauth_error('invalid_request')
        try:
            pairs=parse_qsl((await request.body()).decode(),max_num_fields=20,keep_blank_values=True)
        except ValueError:
            return oauth_error('invalid_request')
        if len(pairs)!=len(dict(pairs)):
            return oauth_error('invalid_request')
        return await run_in_threadpool(exchange,manager,issuer,request,dict(pairs),revoking)

    @app.post('/oauth/token')
    async def token(request: Request):
        return await handle_token(request,False)

    @app.post('/oauth/revoke')
    async def revoke_token(request: Request):
        return await handle_token(request,True)
