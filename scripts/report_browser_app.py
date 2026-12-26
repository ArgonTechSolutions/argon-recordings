"""Synthetic provider for the bounded reports browser check. Never a runtime entrypoint."""
import asyncio
import copy
import json
import os

import httpx

from argon_recordings.api import create_app
from argon_recordings.report_reading import READER_MODEL

_original_client = httpx.AsyncClient
_failed_requests = set()


async def synthetic_response(request):
    await asyncio.sleep(.5)
    payload=json.loads(request.content)
    user_content=payload['input'][0]['content']
    if isinstance(user_content,list):
        context_text=next(item['text'] for item in user_content if item.get('type')=='input_text')
    else:
        context_text=user_content
    first=json.loads(context_text)
    if 'excerpts' in first:
        source=next(p for p in first['excerpts'] if 'mobile design' in p['text'])
        answer={'answer':'Deliver the mobile design.', 'sources':[source['id']]}
        return httpx.Response(200,json={'status':'completed','output':[{'type':'message','content':[
            {'type':'output_text','text':json.dumps(answer)}]}],'usage':{'input_tokens':100,'output_tokens':30}})
    if payload['model']==READER_MODEL:
        passages=first.get('passages',first.get('notes'))
        ids=list(dict.fromkeys(sid for item in passages for sid in item.get('segment_ids',[item.get('id')])))[:4]
        reading={'notes':[{'text':'Review the mobile workflow and permission decisions.','segment_ids':ids}]}
        return httpx.Response(200,json={'status':'completed','output':[{'type':'message','role':'assistant','content':[{'type':'output_text','text':json.dumps(reading)}]}],'usage':{'input_tokens':100,'output_tokens':100}})
    outputs={item['call_id']:item['output'] for item in payload['input'] if item.get('type')=='function_call_output'}
    if first.get('request')=='TEST_PROVIDER_FAILURE' and first['request'] not in _failed_requests:
        _failed_requests.add(first['request'])
        return httpx.Response(500,json={'error':'synthetic upstream rejection'})
    if first.get('previous_report') and not first.get('refining_proposal') and 'replacement' not in outputs and any(t['name']=='inspect_image' for t in payload['tools']):
        output=[{'type':'function_call','call_id':'replacement','name':'inspect_image','arguments':'{"image_id":"frame:frame-0001.jpg"}'}]
    elif first['kind']=='report' and 'screen' not in outputs and any(t['name']=='inspect_image' for t in payload['tools']):
        output=[{'type':'function_call','call_id':'screen','name':'inspect_image','arguments':'{"image_id":"frame:frame-0000.jpg"}'}]
    else:
        segments=first['evidence']
        reference=json.loads(payload['instructions'].split('\nCurrent reference: ')[1].split('\nScope: ')[0])
        citations=[{'id':'source','kind':'transcript','evidence_id':segments[0]['id'],
                    'interval':{'start':segments[0]['start'],'end':segments[0]['end']}}]
        if 'screen' in outputs:
            citations.append({'id':'screen','kind':'image','evidence_id':'frame:frame-0000.jpg','interval':{'start':0,'end':0}})
        if first.get('refining_proposal'):
            report=copy.deepcopy(first['previous_report'])
            assert 'Clarified next step' in report['items'][0]['text']
            report['items'][0]['text'] += ' Confirm by Friday.'
        elif first.get('previous_report'):
            # Model a deterministic update while retaining valid source/evidence links.
            report=copy.deepcopy(first['previous_report'])
            report['items'][0]['text'] += ' Clarified next step: confirm the owner before delivery.'
            if 'replacement' in outputs:
                for c in report['citations']:
                    if c['kind']=='image': c['evidence_id']='frame:frame-0001.jpg'
            removed_id=report['items'][-1]['id']
            report['items']=[item for item in report['items'] if item['id']!=removed_id]
            for block in report.get('blocks',[]):
                block['item_ids']=[item_id for item_id in block['item_ids'] if item_id!=removed_id]
            report['blocks']=[block for block in report.get('blocks',[]) if block['item_ids']]
            if report.get('blocks'):
                report['blocks'][0]['title'] += ' · Updated'
            report['limitations']=(report.get('limitations') or [])+['The owner still needs confirmation.']
        else:
            report={'template_version':'argon-summary-v3','reference':reference,'scope':first['scope'],
                'language':'en' if first['language']=='auto' else first['language'],'coverage':'complete','limitations':[], 'citations':citations,
                'items':[{'id':'main','kind':'action' if first['kind']=='actions' else 'summary','basis':'explicit',
                    'text':'Review the mobile workflow. Source: '+segments[0]['text'],
                    'citation_ids':[c['id'] for c in citations],'owner':None,'due':None,'visual_observation':False}]}
            if first['kind']=='report' and 'screen' in outputs:
                report['items'] += [
                    {'id':'delivery','kind':'action','basis':'explicit','text':'Deliver the mobile design',
                     'citation_ids':['source'],'owner':None,'due':{'text':'2026-11-05','quote':segments[0]['text'],'citation_ids':['source']}},
                    {'id':'followup','kind':'action','basis':'explicit','text':'Follow up on accessibility',
                     'citation_ids':['source'],'owner':None,'due':{'text':'Friday','quote':segments[0]['text'],'citation_ids':['source']}}]
                report['blocks']=[{'id':'visual','kind':'figure','title':'Mobile design review','item_ids':['main']},
                                  {'id':'deliverables','kind':'calendar','title':'Deliverables','item_ids':['delivery','followup']}]
            else:
                report['blocks']=[{'id':'overview','kind':'actions' if first['kind']=='actions' else 'key_points',
                                  'title':'Next steps' if first['kind']=='actions' else 'Overview','item_ids':['main']}]
        report['citations']=[{'id':c['id'],'evidence_id':c['evidence_id']} for c in report['citations']]
        output=[{'type':'message','role':'assistant','content':[{'type':'output_text','text':json.dumps(report)}]}]
    return httpx.Response(200,json={'status':'completed','output':output,'usage':{'input_tokens':100,'output_tokens':100}})


def create_fixture_app():
    if os.environ.get('OPENAI_API_KEY')!='synthetic-browser-only':
        raise RuntimeError('This fixture requires the synthetic browser key')
    httpx.AsyncClient=lambda **kwargs: _original_client(**kwargs,transport=httpx.MockTransport(synthetic_response))
    return create_app()
