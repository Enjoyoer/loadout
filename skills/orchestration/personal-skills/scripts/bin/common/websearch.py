#!/usr/bin/env python3
"""One cited public lookup through the installed Pi bridge."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def search(query):
    default = (Path(os.environ['LOCALAPPDATA']) / 'loadout/pi-1.0.0' if os.name == 'nt'
               else Path.home() / '.local/share/loadout-pi-1.0.0')
    root = Path(os.environ.get('LOADOUT_PI_ROOT', default)).expanduser()
    runtime = root / 'runtime.json'
    spec = json.loads(runtime.read_text(encoding='utf-8'))
    models = json.loads((root / 'agent/models.json').read_text(encoding='utf-8'))
    base = models['providers'][spec.get('modelProvider', 'fleet')]['baseUrl']
    url = urlsplit(base)
    if url.scheme != 'https' and not (url.scheme == 'http' and url.hostname in {'localhost', '127.0.0.1', '::1'}):
        raise ValueError('insecure bridge')
    key = subprocess.check_output([spec.get('python', sys.executable), str(root / 'credential.py'),
                                   str(runtime)], stderr=subprocess.DEVNULL, timeout=15).decode().strip()
    if not key:
        raise ValueError('missing credential')
    body = {'model': 'gpt-6.1-terra', 'tools': [{'type': 'web_search'}], 'tool_choice': 'required',
            'store': False, 'instructions': 'Search the web. Answer in two short sentences with inline citations.',
            'input': [{'role': 'user', 'content': query}]}
    req = Request(base.rstrip('/') + '/responses', json.dumps(body).encode(),
                  {'Authorization': 'Bearer ' + key, 'Content-Type': 'application/json'})
    with build_opener(NoRedirect).open(req, timeout=90) as response:
        result = json.load(response)
    parts = [p for item in result['output'] if item['type'] == 'message'
             for p in item['content'] if p['type'] == 'output_text']
    answer = '\n'.join(p['text'].strip() for p in parts).strip()
    sources = {}
    for part in parts:
        for a in part.get('annotations', []):
            if a['type'] == 'url_citation' and a['url'].startswith(('https://', 'http://')):
                sources.setdefault(a['url'], {'title': a.get('title') or a['url'], 'url': a['url']})
    if not answer or not sources:
        sys.exit('websearch: no cited answer')
    return {'answer': answer, 'sources': list(sources.values())}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('query')
    parser.add_argument('--json', action='store_true')
    args = parser.parse_args()
    if not args.query.strip():
        parser.error('expected a nonempty query')
    try:
        data = search(args.query)
    except HTTPError as error:
        sys.exit(f'websearch: bridge HTTP {error.code}')
    except Exception as error:
        sys.exit(f'websearch: bridge lookup failed ({type(error).__name__})')
    if args.json:
        print(json.dumps(data))
    else:
        print(data['answer'])
        for source in data['sources']:
            print(source['title'], source['url'], sep=': ')
