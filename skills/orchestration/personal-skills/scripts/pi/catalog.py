"""Derive Pi runtime models and picker rows from the existing fleet catalog."""
import copy
import json
import os
import re
from configure import LEVELS, direct_providers

CANONICAL = {'Opus','Sonnet','Fable','Haiku','Astra','Sol','Terra','Luna'}
RETIRED_WEB_IDS = {'chatgpt-web/extra-high', 'chatgpt-web/pro', 'webxh', 'web-xh', 'webpro', 'web-pro', 'web-extra'}
RETIRED_WEB_LABELS = {'Web Extra', 'Web Pro'}


def retired_web_id(value):
    return str(value).lower().removeprefix('fleet/') in RETIRED_WEB_IDS
LEVEL_LABELS = {'off':'Off','minimal':'Minimal','low':'Low','medium':'Medium','high':'High','xhigh':'Extra High','max':'Max'}
# The Pi provider command. The providers step replaces ${LOADOUT_PI_ROOT} with the host's expanded pi.root, and the
# Pi deploy builds the same command inside an mcp-env.cjs wrapper (deploy.launch_command).
PI_COMMAND = ('node', '${LOADOUT_PI_ROOT}/launch.mjs')


# OpenAI bills a whole request above 272k input at long-context rates (owner 2026-12-16), so no OpenAI model's
# window exceeds it; a smaller shipped window stays.
OPENAI_CONTEXT_CAP = 272000


def openai_context_window(slug):
    return min(codex_context_windows().get(slug, OPENAI_CONTEXT_CAP), OPENAI_CONTEXT_CAP)


def codex_context_windows():
    """Each OpenAI model's shipped context window from Codex's own model catalog (it refreshes from OpenAI)."""
    path = os.path.join(os.environ.get('CODEX_HOME') or os.path.expanduser('~/.codex'), 'models_cache.json')
    try:
        with open(path, encoding='utf-8') as f:
            models = json.load(f)['models']
    except (FileNotFoundError, NotADirectoryError):
        return {}
    return {m['slug']: m['context_window'] for m in models if type(m.get('context_window')) is int}


def derive(providers, pi, rollons=None):
    sources = pi.get('catalogSources', ['claude', 'codex'])
    runtime = copy.deepcopy(pi['runtime'])
    if 'models' in runtime:
        raise ValueError('Pi models must derive from the fleet catalog, not a second list')
    namespace = runtime.get('modelProvider', 'fleet')
    rows=[]; models=[]; labels=set()
    default_source=pi.get('defaultSourceProvider','codex')
    default=None
    for provider in sources:
        for source in providers.get(provider, {}).get('models', []):
            label=source['label']
            if any(retired_web_id(source.get(key, '')) for key in ('id', 'apiModelId')):
                raise ValueError('retired web model must be removed from the source catalog')
            if label not in CANONICAL or label in labels:
                raise ValueError('Pi catalog requires unique canonical model labels')
            labels.add(label)
            api=source.get('api', 'anthropic-messages' if provider=='claude' else 'openai-responses')
            model_id=source.get('apiModelId',source['id'])
            row=copy.deepcopy(source);row['id']=namespace+'/'+model_id;row.pop('api',None);row.pop('apiModelId',None)
            row['isDefault']=False
            options=[option for option in source.get('thinkingOptions', []) if option['id'] in {'off','minimal','low','medium','high','xhigh'}]  # owner 2026-12-17: no max
            if source['id'].startswith('chatgpt-web/'):options=[]
            row['thinkingOptions']=options
            row.pop('defaultThinkingOptionId',None)
            model={'id':model_id,'name':label,'api':api,'reasoning':bool(options),
                   'input':['text','image'],'contextWindow':1000000 if provider=='claude' else openai_context_window(model_id),
                   'maxTokens':32768,'cost':{'input':0,'output':0,'cacheRead':0,'cacheWrite':0},
                   'thinkingLevelMap':{level:level if any(x['id']==level for x in options) else None
                       for level in ['off','minimal','low','medium','high','xhigh','max']}}
            if api=='anthropic-messages':model['compat']={'forceAdaptiveThinking':True,'supportsTemperature':False}
            rows.append(row);models.append(model)
            if provider==default_source and source.get('isDefault'):
                if default:raise ValueError('source catalog has multiple default models')
                default=(source,row)
    if not rows:raise ValueError('empty Pi source catalog')
    # Optional Pi-only context windows by canonical label, for a backend whose effective cap is below the
    # catalog default. Pi's context meter and compaction trigger read contextWindow; the API entries below copy it.
    # Optional Pi-only output caps by canonical label, same shape. Pi caps a compaction summary at
    # min(0.8 x reserveTokens, maxTokens), thinking included, so a long session's summary can need more than 32768.
    for key,field in [('contextWindows','contextWindow'),('maxTokens','maxTokens')]:
        values=pi.get(key,{})
        if not isinstance(values,dict) or not set(values)<=labels or \
                not all(type(n) is int and n>0 for n in values.values()):
            raise ValueError(key+' must map Pi catalog labels to positive integers')
        for model in models:
            if model['name'] in values:model[field]=values[model['name']]
    # Direct providers add picker rows from their single model list, after the fleet rows.
    for name,provider in direct_providers(runtime).items():
        for model in provider['models']:
            if retired_web_id(model['id']):
                raise ValueError('retired web model must be removed from the direct catalog')
            if model['name'] in labels or model['name'] in CANONICAL or model['name'] in RETIRED_WEB_LABELS:
                raise ValueError('direct model name collides with a picker label')
            labels.add(model['name'])
            options=[{'id':level,'label':LEVEL_LABELS[level]} for level in LEVELS if model['thinkingLevelMap'][level]]
            if options:
                preferred=next((x for x in options if x['id']=='medium'),options[0]);preferred['isDefault']=True
            rows.append({'id':name+'/'+model['id'],'label':model['name'],'isDefault':False,'thinkingOptions':options})
    # Optional pinned API-key route: a second picker entry per Claude model, "<label> <suffix>", whose
    # model id carries the router prefix that pins it to the API key. Same transport, window and thinking.
    route=pi.get('claudeApiKeyRoute')
    if route is not None:
        if not isinstance(route,dict) or set(route)!={'prefix','labelSuffix'} or not re.fullmatch(r'[a-z][a-z0-9-]{0,15}',str(route['prefix'])) \
                or not re.fullmatch(r'[A-Za-z0-9]{1,16}',str(route['labelSuffix'])):
            raise ValueError('claudeApiKeyRoute needs exactly a prefix and a one-word labelSuffix')
        if 'claude' not in sources:raise ValueError('claudeApiKeyRoute requires the claude catalog source')
        for source in providers.get('claude',{}).get('models',[]):
            base=next(m for m in models if m['name']==source['label']);label=source['label']+' '+route['labelSuffix']
            if label in labels:raise ValueError('claudeApiKeyRoute label collides with a picker label')
            labels.add(label)
            model=copy.deepcopy(base);model['id']=route['prefix']+'/'+base['id'];model['name']=label
            row=copy.deepcopy(next(r for r in rows if r['label']==source['label']))
            row.update(id=namespace+'/'+model['id'],label=label,isDefault=False)
            if row.get('description'):row['description']=row['description'].rstrip('.')+'. Billed to API credits.'
            # Sit directly after the base entry, so each pair stays together and direct providers stay last.
            models.insert(models.index(base)+1,model);rows.insert(rows.index(next(r for r in rows if r['label']==source['label']))+1,row)
    # The Sonnet subscription route needs the 1M beta for a cap above its 200K default.
    # Put it on the model so Pi sends it for compaction as well as agent requests.
    if 200000 < pi.get('contextWindows', {}).get('Sonnet', 0) <= 1000000:
        for model in models:
            if (model['name'], model['api']) == ('Sonnet', 'anthropic-messages'):
                model['headers'] = {'anthropic-beta': 'context-1m-2025-08-07'}
    # Optional Pi-only order: canonical labels listed first, each with its API entry; the rest keep their
    # order, and direct providers stay last. Native provider pickers keep the catalog order.
    order=pi.get('labelOrder')
    if order is not None:
        fleet={s['label'] for p in sources for s in providers.get(p,{}).get('models',[])}
        if not isinstance(order,list) or len(set(order))!=len(order) or not set(order)<=fleet:
            raise ValueError('labelOrder must list distinct canonical labels from the Pi catalog')
        suffix=' '+route['labelSuffix'] if route else None
        group=lambda label:label[:-len(suffix)] if suffix and label.endswith(suffix) and label[:-len(suffix)] in fleet else label
        rank=lambda label,i:(order.index(group(label)),i) if group(label) in order else (len(order),i) if group(label) in fleet else (len(order)+1,i)
        rows=[r for i,r in sorted(enumerate(rows),key=lambda x:rank(x[1]['label'],x[0]))]
        models=[m for i,m in sorted(enumerate(models),key=lambda x:rank(x[1]['name'],x[0]))]
    if not default:
        source=providers.get(default_source,{}).get('models',[None])[0]
        if not source:raise ValueError('default provider catalog missing')
        default=(source,next(row for row in rows if row['label']==source['label']))
    source,row=default;row['isDefault']=True
    thinking=source.get('defaultThinkingOptionId') or next((x['id'] for x in source.get('thinkingOptions',[]) if x.get('isDefault')),None)
    settings=runtime.setdefault('settings',{})
    settings.update(defaultProvider=namespace,defaultModel=source.get('apiModelId',source['id']),defaultThinkingLevel=thinking or 'off')
    # Astra: Medium stays the default.
    for model in models:
        if model['name'] != 'Astra':
            continue
        if not model['thinkingLevelMap']['medium']:
            raise ValueError('Astra requires Medium')
        replacement = next(row for row in rows if row['id'] == namespace + '/' + model['id'])
        replacement['thinkingOptions'] = [{**x, 'isDefault': x['id'] == 'medium'}
                                          for x in replacement['thinkingOptions']]
        if not pi.get('catalogOnly') and namespace == 'fleet' and model['api'] == 'openai-responses':
            model['thinkingLevelMap']['persistent'] = 'persistent'
            replacement['thinkingOptions'].append({'id': 'persistent', 'label': 'Persistent', 'isDefault': False})
        if settings['defaultModel'] == model['id']:
            settings['defaultThinkingLevel'] = 'medium'
    # Overlay subscription IDs only after building native, API-key and direct picker entries.
    for label,(active,previous) in (rollons or {}).items():
        if namespace!='fleet' or pi.get('catalogOnly') or label not in CANONICAL:continue
        base=next((m for m in models if m['name']==label),None)
        if not base:continue
        original=base['id']
        pattern=(r'claude-'+label.lower()+r'-[1-9]\d?(?:-\d{1,2})?' if base['api']=='anthropic-messages'
                 else r'gpt-[1-9]\d?(?:\.\d{1,2})?-'+label.lower())
        if active==previous or not all(re.fullmatch(pattern,k) for k in (original,active,previous)):
            raise ValueError('invalid subscription binding')
        picker=next(r for r in rows if r['id']=='fleet/'+original)
        models.append(dict(base,id=previous,isSelectable=False))
        rows.append(dict(picker,id='fleet/'+previous,isDefault=False,isSelectable=False))
        base['id']=active;picker['id']='fleet/'+active
        if base['api']=='openai-responses':base['contextWindow']=min(base['contextWindow'],openai_context_window(active))
        if settings['defaultModel']==original:settings['defaultModel']=active
    runtime['models']=models
    return {'provider':{'enabled':True,'command':list(PI_COMMAND),'models':rows},
            'root':pi['root'],'runtime':runtime,'catalog_model_id':row['id']}
