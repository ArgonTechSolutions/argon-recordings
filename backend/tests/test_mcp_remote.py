"""Disposable account + OAuth + Streamable HTTP, with no browser-cookie fallback."""
import base64
import hashlib
import json
import secrets
import time
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import parse_qs, urlsplit

from fastapi.testclient import TestClient
from argon_recordings.api import Settings, create_app
from test_accounts import PASSWORD, invited, login, team
from test_agent_grants import issue

ORIGIN='http://localhost:8787'
CALLBACK='http://127.0.0.1:48529/callback/fixture'


def begin(browser,origin=ORIGIN):
    discovery=browser.get('/.well-known/oauth-protected-resource/mcp').json()
    metadata=browser.get('/.well-known/oauth-authorization-server').json()
    assert discovery['authorization_servers']==[metadata['issuer']]==[origin]
    assert metadata['code_challenge_methods_supported']==['S256']
    registration=browser.post(metadata['registration_endpoint'],json={
        'client_name':'Test desktop','redirect_uris':[CALLBACK],'token_endpoint_auth_method':'none'})
    assert registration.status_code==201
    verifier=secrets.token_urlsafe(48)
    challenge=base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip('=')
    params={'client_id':registration.json()['client_id'],'redirect_uri':CALLBACK,'response_type':'code',
            'state':'example','scope':'recordings','resource':discovery['resource'],
            'code_challenge_method':'S256','code_challenge':challenge}
    response=browser.get('/oauth/authorize',params=params,follow_redirects=False)
    assert response.status_code==303
    flow=parse_qs(urlsplit(response.headers['location']).query)['mcp'][0]
    return '/api/auth/mcp-consent/'+flow,params,verifier


def approve(browser,headers,pid,origin=ORIGIN):
    path,params,verifier=begin(browser,origin)
    assert browser.get(path).json()['redirect_uri']==CALLBACK
    approved=browser.post(path,headers=headers,json={'approve':True,'project_ids':[pid]})
    assert approved.status_code==200
    location=approved.json()['redirect_uri']
    assert location.startswith(CALLBACK+'?')
    query=parse_qs(urlsplit(location).query)
    assert query['iss']==[origin] and query['state']==['example']
    return {'client_id':params['client_id'],'code_verifier':verifier,'code':query['code'][0],
            'grant_type':'authorization_code','redirect_uri':CALLBACK,'resource':origin+'/mcp'}


def rpc(browser,token,name='get_connection'):
    return browser.post('/mcp',headers={'Authorization':'Bearer '+token,
        'Accept':'application/json, text/event-stream','MCP-Protocol-Version':'2025-11-25'},
        json={'jsonrpc':'2.0','id':1,'method':'tools/call','params':{'name':name,'arguments':{}}})


def test_remote_discovery_consent_pkce_resource_and_rotation(team):
    app,owner,manager,uid=team
    challenge=owner.post('/mcp',json={})
    assert challenge.status_code==401 and ORIGIN+'/.well-known/oauth-protected-resource/mcp' in challenge.headers['www-authenticate']
    headers=login(owner)
    pid=owner.post('/api/projects',headers=headers,json={'name':'One'}).json()['id']
    assert owner.get('/mcp').status_code==401
    assert rpc(owner,issue(owner,headers,pid)['token']).status_code==401
    body=approve(owner,headers,pid)
    for change in ({'code_verifier':'x'*43},{'resource':'https://other.example/mcp'},
                   {'redirect_uri':CALLBACK+'2'},{'client_id':'other'}):
        assert owner.post('/oauth/token',data={**body,**change}).status_code in (400,401)
    tokens=owner.post('/oauth/token',data=body)
    assert tokens.status_code==200 and tokens.headers['cache-control']=='no-store'
    assert owner.post('/oauth/token',data=body).status_code==400
    access=tokens.json()['access_token']
    assert owner.get('/api/agent/projects',headers={'Authorization':'Bearer '+access}).status_code==401
    checked=rpc(owner,access)
    assert checked.status_code==200
    assert checked.json()['result']['structuredContent']['projects']==[
        {'name':'One','id':pid,'role':'owner','derive_media':False}]
    assert rpc(owner,access,'get_summary_guide').json()['result']['structuredContent']['name']=='recording-summary'
    with manager.store.db() as db:
        for table in ('agent_grants','mcp_clients','mcp_flows','mcp_tokens','account_audit'):
            data=json.dumps([tuple(r) for r in db.execute('SELECT * FROM '+table)])
            assert all(secret not in data for secret in (access,body['code'],tokens.json()['refresh_token']))
        db.execute('UPDATE mcp_tokens SET access_expires=0')
    assert rpc(owner,access).status_code==401
    form={'client_id':body['client_id'],'resource':body['resource'],'grant_type':'refresh_token',
          'refresh_token':tokens.json()['refresh_token']}
    rotated=owner.post('/oauth/token',data=form).json()
    assert rotated['refresh_token']!=form['refresh_token'] and rpc(owner,rotated['access_token']).status_code==200
    assert owner.post('/oauth/token',data=form).status_code==400
    assert rpc(owner,rotated['access_token']).status_code==401


def test_browser_binding_scope_and_denial(team):
    app,owner,manager,uid=team
    path,params,verifier=begin(owner)
    assert owner.get(path).status_code==401
    headers=login(owner)
    pid=owner.post('/api/projects',headers=headers,json={'name':'Private'}).json()['id']
    assert owner.get(path).status_code==200
    guest,gh=invited(app,manager,uid,'guest-mcp@example.com')
    try:
        assert guest.get(path).status_code==400
        assert guest.post(path,headers=gh,json={'approve':True,'project_ids':[pid]}).status_code==400
        assert owner.post(path,json={'approve':False}).status_code==403
        assert owner.post(path,headers=headers,json={'approve':True,'project_ids':['a'*32]}).status_code==404
        assert owner.post(path,headers=headers,json={'approve':True}).status_code==422
        denied=owner.post(path,headers=headers,json={'approve':False})
        assert 'error=access_denied' in denied.json()['redirect_uri']
        assert owner.post(path,headers=headers,json={'approve':False}).status_code==400
        assert not owner.get('/api/auth/agent-grants').json()
        path,_,_=begin(guest)
        assert guest.post(path,headers=gh,json={'approve':True,'project_ids':[pid]}).status_code==404
        owner.put(f'/api/projects/{pid}/members',headers=headers,json={'email':'guest-mcp@example.com','role':'viewer'})
        assert guest.post(path,headers=gh,json={'approve':True,'project_ids':[pid],'derive_media':True}).status_code==403
        with manager.store.db() as db:
            db.execute('UPDATE mcp_flows SET expires=?',(time.time()-1,))
        assert guest.post(path,headers=gh,json={'approve':True,'project_ids':[pid]}).status_code==400
    finally:
        guest.close()


def test_oauth_rejects_untrusted_destinations_cookie_and_credential_confusion(team):
    app,owner,manager,uid=team
    for callback in ('https://untrusted.example/callback','http://localhost.evil.example:100/callback',
                     'http://127.0.0.1:1234@evil.example','javascript:alert(1)',CALLBACK+'#fragment'):
        assert owner.post('/oauth/register',json={'redirect_uris':[callback]}).status_code==400
    assert owner.post('/oauth/register',content=b' '*66000).status_code==413
    assert owner.post('/mcp',headers={'Origin':'https://other.example'},json={}).status_code==403
    _,params,_=begin(owner)
    for change in ({'code_challenge_method':'plain'},{'resource':'https://other.example/mcp'},
                   {'redirect_uri':CALLBACK+'x'},{'scope':'admin'}):
        response=owner.get('/oauth/authorize',params={**params,**change},follow_redirects=False)
        assert response.status_code==400 and 'location' not in response.headers
    headers=login(owner)
    pid=owner.post('/api/projects',headers=headers,json={'name':'Private'}).json()['id']
    body=approve(owner,headers,pid)
    result=owner.post('/oauth/token',data=body).json()
    with TestClient(app,base_url='http://localhost:8786') as other:
        assert rpc(other,result['access_token']).status_code==401
    assert owner.post('/oauth/revoke',data={'client_id':body['client_id'],'token':result['access_token']}).status_code==200
    assert rpc(owner,result['access_token']).status_code==401
    assert owner.post('/oauth/token',data={'client_id':body['client_id'],'grant_type':'refresh_token',
                                         'refresh_token':result['refresh_token']}).status_code==400


def test_concurrent_remote_users_and_membership_changes(team):
    app,owner,manager,uid=team
    headers=login(owner)
    guest,gh=invited(app,manager,uid,'second@example.com')
    try:
        first,second=[owner.post('/api/projects',headers=headers,json={'name':name}).json()['id']
                      for name in ('Only me','Shared')]
        members=f'/api/projects/{second}/members'
        assert owner.put(members,headers=headers,json={'email':'second@example.com','role':'viewer'}).status_code==200
        tokens=[browser.post('/oauth/token',data=approve(browser,csrf,pid)).json()['access_token']
                for browser,csrf,pid in ((owner,headers,first),(guest,gh,second))]

        # Both calls carry the same browser session. Only their OAuth identity should matter.
        def projects(token):
            return rpc(owner,token).json()['result']['structuredContent']['projects']

        with ThreadPoolExecutor(max_workers=4) as pool:
            results=list(pool.map(projects,tokens*4))
        assert results==[[{'id':first,'name':'Only me','role':'owner','derive_media':False}],
                         [{'id':second,'name':'Shared','role':'viewer','derive_media':False}]]*4
        assert owner.request('DELETE',members,headers=headers,json={'email':'second@example.com'}).status_code==200
        assert projects(tokens[1])==[]
        with manager.store.db() as db:
            db.execute("UPDATE users SET disabled=1 WHERE email='second@example.com'")
        assert rpc(owner,tokens[1]).status_code==401
        assert projects(tokens[0])==results[0]
    finally:
        guest.close()


def test_configured_https_origin_and_account_mode(tmp_path):
    origin='https://recordings.example'
    app=create_app(Settings(tmp_path/'team',auth_mode='accounts',public_url=origin,reserve=0))
    with TestClient(app,base_url=origin,headers={'X-Forwarded-Host':'invalid.example'}) as browser:
        app.state.accounts.bootstrap('owner@example.com','Owner',PASSWORD)
        headers=login(browser)
        pid=browser.post('/api/projects',headers=headers,json={'name':'Example'}).json()['id']
        form=approve(browser,headers,pid,origin)
        assert form['resource']==origin+'/mcp'
        token=browser.post('/oauth/token',data=form).json()['access_token']
        assert rpc(browser,token).json()['result']['structuredContent']['app_origin']==origin
        assert browser.post('/mcp',headers={'Host':'invalid.example'}).status_code==403
    with TestClient(create_app(Settings(tmp_path/'local',auth_mode='local')),base_url=ORIGIN) as local:
        assert local.get('/.well-known/oauth-authorization-server').status_code==404
        assert local.post('/oauth/register',json={}).status_code==404
        assert local.post('/mcp',json={}).status_code==404


def test_mcp_language_is_per_request_and_guide_can_override_it(team):
    _, browser, _, _ = team
    headers = login(browser)
    pid = browser.post('/api/projects', headers=headers, json={'name': 'Private'}).json()['id']
    token = browser.post('/oauth/token', data=approve(browser, headers, pid)).json()['access_token']

    def call(language, method, params):
        response = browser.post('/mcp', headers={
            'Authorization': 'Bearer ' + token,
            'Accept': 'application/json, text/event-stream',
            'Accept-Language': language,
            'MCP-Protocol-Version': '2025-11-25',
        }, json={'jsonrpc': '2.0', 'id': 1, 'method': method, 'params': params})
        assert response.status_code == 200
        return response.json()['result']

    spanish = 'fr, en;q=0.3, es-PE;q=0.9'
    tools_es = call(spanish, 'tools/list', {})['tools']
    tools_en = call('de, es;q=0', 'tools/list', {})['tools']
    assert len(tools_es) == len(tools_en) == 14
    for tool_es, tool_en in zip(tools_es, tools_en, strict=True):
        assert tool_es.pop('description') != tool_en.pop('description')
        assert tool_es == tool_en
    args = {'name': 'get_summary_guide', 'arguments': {'include_draft_schema': True}}
    result = call(spanish, 'tools/call', args)['structuredContent']
    assert '# Resumen de grabaciones' in result['instructions']
    assert '# Requisitos de entrega' in result['output_contract']
    args['arguments']['language'] = 'en'
    english = call(spanish, 'tools/call', args)['structuredContent']
    assert '# Recording summary' in english['instructions']
    assert result['draft_schema'] == english['draft_schema']
    args['arguments']['language'] = 'es'
    assert call('en', 'tools/call', args)['structuredContent'] == result
    resource = call('es', 'resources/read', {'uri': 'argon://skills/recording-summary'})
    assert result['instructions'] in resource['contents'][0]['text']
    prompt = call('es-MX', 'prompts/get', {'name': 'summarize_recording', 'arguments': {'recording_id': 'a' * 32}})
    assert 'Resume la grabación' in prompt['messages'][0]['content']['text']
