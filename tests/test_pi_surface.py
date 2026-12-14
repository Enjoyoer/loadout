import importlib.util
import json
import re
import os
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from pathlib import Path, PureWindowsPath

ROOT = Path(__file__).resolve().parent.parent


def fake_paseo_cli(home, server_id="srv-surface-local"):
    """A stand-in for the deployed Paseo CLI (decision 443a), an exact @getpaseo/cli 0.18.1 package with a Node bin
    answering `daemon status --json` in the 0.18.1 shape and an SDK serving the local home instance (FAKE_LOCAL_WORKSPACES):
    at the Windows release layout under `home` (USERPROFILE), and on PATH elsewhere. Returns the env entries to add."""
    pkg = Path(home, "AppData", "Local", "paseo-0.18.1", "release", "node_modules", "@getpaseo", "cli")
    (pkg / "bin").mkdir(parents=True)
    (pkg / "dist" / "utils").mkdir(parents=True)
    (pkg / "package.json").write_text(json.dumps({"name": "@getpaseo/cli", "version": "0.18.1", "type": "module"}))
    status = json.dumps({"localDaemon": "running", "connectedDaemon": "reachable", "serverId": server_id})
    (pkg / "bin" / "paseo").write_text("#!/usr/bin/env node\n"
        "const [a, b] = process.argv.slice(2);\n"
        f"if (a === 'daemon' && b === 'status') {{ console.log({json.dumps(status)}); process.exit(0); }}\n"
        "process.exit(1);\n")
    (pkg / "bin" / "paseo").chmod(0o755)
    (pkg / "dist" / "utils" / "client.js").write_text(
        "export async function connectToDaemon({ target }) {\n"
        "  if (target?.kind !== 'instance') throw Error('the fake local daemon has no remote endpoint');\n"
        f"  return {{ getLastServerInfoMessage: () => ({{ serverId: {json.dumps(server_id)}, version: '0.18.1' }}),\n"
        "    fetchWorkspaces: async () => ({ entries: JSON.parse(process.env.FAKE_LOCAL_WORKSPACES || '[]'), pageInfo: { hasMore: false } }),\n"
        "    close: async () => {} };\n"
        "}\n")
    if os.name == "nt":
        return {}
    bin_dir = Path(home, "fake-bin")
    bin_dir.mkdir()
    (bin_dir / "paseo").symlink_to(pkg / "bin" / "paseo")
    return {"PATH": f"{bin_dir}{os.pathsep}{os.environ.get('PATH', '')}"}
PI = ROOT / 'skills/orchestration/personal-skills/scripts/pi'


class PiSurfaceTest(unittest.TestCase):
    def test_gmail_is_optional_hidden_and_read_only(self):
        sys.path.insert(0, str(PI))
        from configure import build, GMAIL_READ_TOOLS
        spec = {'baseUrl': 'https://router.example.test/v1', 'credential': {'kind': 'env', 'name': 'EXISTING_KEY'},
                'models': [{'id': 'current', 'name': 'Sol'}],
                'settings': {'defaultProvider': 'fleet', 'defaultModel': 'current', 'defaultThinkingLevel': 'high'}}
        root = Path('/tmp/example-pi')
        self.assertNotIn('gmail', build(spec, root)['agent/mcp.json']['mcpServers'])
        server = build({**spec, 'gmail': {'email': 'owner@example.test', 'home': '/tmp/example-pi/gmail-mcp'}}, root)['agent/mcp.json']['mcpServers']['gmail']
        self.assertEqual(server['exposure'], 'hidden')
        self.assertEqual(set(server['toolExposure']), set(GMAIL_READ_TOOLS))
        self.assertEqual(set(server['toolExposure'].values()), {'codemode'})
        self.assertIn('--read-only', server['args'])
        blocked = server['args'][server['args'].index('--disabled-tools') + 1:]
        for name in ('send_gmail_message', 'draft_gmail_message', 'modify_gmail_message_labels', 'start_google_auth'):
            self.assertIn(name, blocked); self.assertNotIn(name, server['toolExposure'])
        self.assertTrue(all(not any(w in t for w in ('send', 'draft', 'modify', 'manage')) for t in server['toolExposure']))
        self.assertEqual(server['env']['WORKSPACE_MCP_HOST'], '127.0.0.1')
        self.assertTrue(server['description'])
        self.assertFalse(any('secret' in v.lower() and not v.endswith('client_secret.json') for v in server['env'].values()))
        for bad in [{'email': 'owner@example.test'}, {'email': 'x', 'home': '/h'},
                    {'email': 'owner@example.test', 'home': '/h', 'scopes': ['gmail.send']},
                    {'email': 'owner@example.test', 'home': '/h', 'port': 80}]:
            with self.assertRaisesRegex(ValueError, 'gmail'):
                build({**spec, 'gmail': bad}, root)

    def test_retired_web_catalog_aliases_and_other_web_fixed_thinking(self):
        sys.path.insert(0, str(PI))
        from catalog import derive
        pi = {'root': '/tmp/example-pi', 'catalogSources': ['codex'], 'runtime': {}}
        base = {'id': 'normal', 'label': 'Terra', 'isDefault': True, 'thinkingOptions': [{'id': 'high'}]}
        for alias in ('webxh', 'web-xh', 'webpro', 'web-pro', 'web-extra', 'chatgpt-web/pro', 'chatgpt-web/extra-high'):
            for field in ('id', 'apiModelId'):
                for value in (alias, 'fleet/' + alias):
                    with self.subTest(field=field, value=value), self.assertRaisesRegex(ValueError, 'retired web'):
                        derive({'codex': {'models': [{**base, field: value}]}}, pi)
        out = derive({'codex': {'models': [{**base, 'id': 'chatgpt-web/other'}]}}, pi)
        self.assertEqual(out['provider']['models'][0]['thinkingOptions'], [])
        self.assertFalse(out['runtime']['models'][0]['reasoning'])
        self.assertTrue(all(value is None for value in out['runtime']['models'][0]['thinkingLevelMap'].values()))

    def test_router_base_url_requires_https_unless_loopback(self):
        sys.path.insert(0, str(PI))
        from configure import build
        spec = {'credential': {'kind': 'env', 'name': 'EXISTING_KEY'}, 'models': [{'id': 'current', 'name': 'Sol'}],
                'settings': {'defaultProvider': 'fleet', 'defaultModel': 'current', 'defaultThinkingLevel': 'high'}}
        root = Path('/tmp/example-pi')
        with self.assertRaisesRegex(ValueError, 'https unless the host is loopback'):
            build({**spec, 'baseUrl': 'http://router.example.test/v1'}, root)
        self.assertEqual(build({**spec, 'baseUrl': 'http://127.0.0.1:4000/v1'}, root)['agent/models.json']['providers']['fleet']['baseUrl'], 'http://127.0.0.1:4000/v1')

    def test_direct_provider_adds_unauthenticated_models_and_picker_rows(self):
        sys.path.insert(0, str(PI))
        from configure import build
        from catalog import derive
        levels = {'off': None, 'minimal': None, 'low': 'low', 'medium': 'medium', 'high': 'high', 'xhigh': 'xhigh', 'max': None}
        model = {'id': 'example-27b', 'name': 'Example', 'reasoning': True, 'input': ['text'], 'contextWindow': 32768,
                 'maxTokens': 8192, 'cost': {'input': 0, 'output': 0, 'cacheRead': 0, 'cacheWrite': 0}, 'thinkingLevelMap': levels}
        direct = {'local': {'baseUrl': 'http://gate.example.test:8080/v1', 'api': 'openai-completions', 'auth': 'none', 'models': [model]}}
        spec = {'baseUrl': 'https://router.example.test/v1', 'credential': {'kind': 'env', 'name': 'EXISTING_KEY'},
                'models': [{'id': 'current', 'name': 'Sol'}],
                'settings': {'defaultProvider': 'fleet', 'defaultModel': 'current', 'defaultThinkingLevel': 'high'}}
        root = Path('/tmp/example-pi')
        self.assertEqual(list(build(spec, root)['agent/models.json']['providers']), ['fleet'])
        built = build({**spec, 'directProviders': direct}, root)
        local = built['agent/models.json']['providers']['local']
        self.assertEqual(local, {'baseUrl': 'http://gate.example.test:8080/v1', 'api': 'openai-completions', 'apiKey': 'local-no-auth', 'models': [model]})
        self.assertNotIn('compat', local['models'][0])
        self.assertEqual(built['agent/settings.json']['defaultModel'], 'current')
        source = {'codex': {'models': [{'id': 'current', 'label': 'Sol', 'isDefault': True, 'thinkingOptions': [{'id': 'high', 'label': 'High', 'isDefault': True}]}]}}
        pi = {'root': str(root), 'catalogSources': ['codex'], 'runtime': {**{k: v for k, v in spec.items() if k not in ('models', 'settings')}, 'directProviders': direct}}
        rows = derive(source, pi)['provider']['models']
        self.assertEqual([r['id'] for r in rows], ['fleet/current', 'local/example-27b'])
        variants = [model, *[{**model, 'id': model['id']+'-'+suffix, 'name': suffix.title()} for suffix in ('fast', 'smart')]]
        extended = {**pi, 'runtime': {**pi['runtime'], 'directProviders': {'local': {**direct['local'], 'models': variants}}}}
        sys.path.insert(0, str(PI.parent))
        from paseo_providers import payload
        def exclude(ids):
            config = {'providers': source, 'pi': {**extended, 'excludeDirectPickerIds': ids}}
            return payload(config, 'example', 'fixture', True)['pi']
        hidden = exclude(['local/example-27b'])
        self.assertEqual([r['id'] for r in hidden['provider']['models']],
                         ['fleet/current', 'local/example-27b-fast', 'local/example-27b-smart'])
        self.assertEqual(hidden['runtime'], derive(source, extended)['runtime'])
        self.assertEqual(build(hidden['runtime'], root)['agent/models.json']['providers']['local']['models'], variants)
        for bad in (['example-27b'], ['fleet/current'], ['local/example-27b'] * 2, ['local/example-*']):
            with self.assertRaisesRegex(ValueError, 'excludeDirectPickerIds'):
                exclude(bad)
        row = rows[1]
        self.assertEqual((row['label'], row['isDefault']), ('Example', False))
        self.assertEqual([o['id'] for o in row['thinkingOptions']], ['low', 'medium', 'high', 'xhigh'])
        self.assertEqual([o['id'] for o in row['thinkingOptions'] if o.get('isDefault')], ['medium'])
        self.assertEqual(derive(source, pi)['catalog_model_id'], 'fleet/current')
        for label in ('Web Extra', 'Web Pro'):
            with self.subTest(label=label), self.assertRaisesRegex(ValueError, 'collides'):
                derive(source, {**pi, 'runtime': {**pi['runtime'], 'directProviders': {'local': {**direct['local'], 'models': [{**model, 'name': label}]}}}})
        for alias in ('webxh', 'web-xh', 'webpro', 'web-pro', 'web-extra'):
            with self.subTest(alias=alias), self.assertRaisesRegex(ValueError, 'retired web'):
                derive(source, {**pi, 'runtime': {**pi['runtime'], 'directProviders': {'local': {**direct['local'], 'models': [{**model, 'id': alias}]}}}})
        unrelated = derive(source, {**pi, 'runtime': {**pi['runtime'], 'directProviders': {'local': {**direct['local'], 'models': [{**model, 'id': 'webpro-v2'}]}}}})
        self.assertEqual(unrelated['provider']['models'][-1]['id'], 'local/webpro-v2')
        keychain = {'kind': 'command', 'argv': ['/usr/bin/security', 'find-generic-password', '-s', 'example-gate', '-w']}
        authed = build({**spec, 'directProviders': {'local': {**direct['local'], 'auth': {'credential': keychain}}}}, root)
        key = authed['agent/models.json']['providers']['local']['apiKey']
        self.assertTrue(key.startswith('!') and key.endswith(' "' + str(root / 'runtime.json') + '" "directProviders" "local" "auth" "credential"'), key)
        self.assertEqual(authed['runtime.json']['directProviders']['local']['auth'], {'credential': keychain})
        secret = 'f' * 64
        bad_auth = [secret, 'Bearer ' + secret, {'credential': secret}, {'value': secret}, {'apiKey': secret},
                    {'credential': {'kind': 'env', 'name': 'GATE_TOKEN', 'value': secret}},
                    {'credential': {'kind': 'command', 'argv': ['/bin/echo', secret]}},
                    {'credential': {'kind': 'command', 'argv': ['/usr/bin/security', 'add-generic-password', '-w', secret]}},
                    {'credential': {'kind': 'command', 'argv': ['/usr/bin/python3', '-c', 'print(1)']}},
                    {'credential': {'kind': 'command', 'argv': ['security', 'find-generic-password', '-w']}},
                    {'credential': keychain, 'header': 'X-Api-Key'}, {'credential': {**keychain, 'prefix': 'Bearer '}},
                    {'credential': {'kind': 'keyring', 'name': 'GATE_TOKEN'}}]
        for bad in bad_auth:
            with self.assertRaisesRegex(ValueError, 'direct provider'):
                build({**spec, 'directProviders': {'local': {**direct['local'], 'auth': bad}}}, root)
        bad_provider = [{'local': {**direct['local'], 'apiKey': 'x'}}, {'local': {**direct['local'], 'auth': 'bearer'}},
                        {'local': {**direct['local'], 'api': 'openai-responses'}}, {'llama.cpp': direct['local']}, {'fleet': direct['local']},
                        {'local': {**direct['local'], 'models': [{**model, 'compat': {'x': True}}]}},
                        {'local': {**direct['local'], 'models': [{**model, 'reasoning': False}]}},
                        {'local': {**direct['local'], 'models': [model, model]}}]
        for bad in bad_provider:
            with self.assertRaisesRegex(ValueError, 'direct'):
                build({**spec, 'directProviders': bad}, root)
        with self.assertRaisesRegex(ValueError, 'collides'):
            derive(source, {**pi, 'runtime': {**pi['runtime'], 'directProviders': {'local': {**direct['local'], 'models': [{**model, 'name': 'Sol'}]}}}})

    def test_claude_api_key_route_adds_prefixed_pi_entries_after_all_rows(self):
        sys.path.insert(0, str(PI))
        from catalog import derive
        claude = [{'id': n + '[1m]', 'apiModelId': n, 'label': l, 'description': 'Example ' + l + '.', 'thinkingOptions': [{'id': 'high', 'label': 'High', 'isDefault': True}, {'id': 'ultracode', 'label': 'U'}]}
                  for n, l in [('backend-opus', 'Opus'), ('backend-sonnet', 'Sonnet')]]
        source = {'claude': {'models': claude}, 'codex': {'models': [{'id': 'current', 'label': 'Sol', 'isDefault': True, 'thinkingOptions': [{'id': 'high', 'label': 'High', 'isDefault': True}]}]}}
        runtime = {'baseUrl': 'https://router.example.test/v1', 'credential': {'kind': 'env', 'name': 'EXISTING_KEY'}}
        pi = {'root': '/tmp/example-pi', 'runtime': runtime}
        plain = derive(source, pi)
        out = derive(source, {**pi, 'claudeApiKeyRoute': {'prefix': 'api', 'labelSuffix': 'API'}})
        rows, models = out['provider']['models'], out['runtime']['models']
        self.assertEqual([r['label'] for r in rows], ['Opus', 'Opus API', 'Sonnet', 'Sonnet API', 'Sol'])
        self.assertEqual([r for r in rows if not r['label'].endswith(' API')], plain['provider']['models'])
        self.assertEqual([(r['id'], r['label']) for r in rows[1:4:2]], [('fleet/api/backend-opus', 'Opus API'), ('fleet/api/backend-sonnet', 'Sonnet API')])
        self.assertTrue(all(r['isDefault'] is False for r in rows[1:4:2]) and rows[1]['description'].endswith('Billed to API credits.'))
        self.assertEqual(rows[1]['thinkingOptions'], rows[0]['thinkingOptions'])
        self.assertEqual([m['name'] for m in models], ['Opus', 'Opus API', 'Sonnet', 'Sonnet API', 'Sol'])
        base, api = models[0], models[1]
        self.assertEqual({**api, 'id': base['id'], 'name': base['name']}, base)
        self.assertEqual((api['id'], api['name'], api['contextWindow']), ('api/backend-opus', 'Opus API', 1000000))
        self.assertEqual(out['catalog_model_id'], plain['catalog_model_id'])
        for bad in [{'prefix': 'api'}, {'prefix': 'API!', 'labelSuffix': 'API'}, {'prefix': 'api', 'labelSuffix': 'two words'}]:
            with self.assertRaisesRegex(ValueError, 'claudeApiKeyRoute'):
                derive(source, {**pi, 'claudeApiKeyRoute': bad})
        with self.assertRaisesRegex(ValueError, 'claude catalog source'):
            derive(source, {**pi, 'catalogSources': ['codex'], 'claudeApiKeyRoute': {'prefix': 'api', 'labelSuffix': 'API'}})

    def test_max_tokens_sets_the_output_cap_per_label_including_api_entries(self):
        sys.path.insert(0, str(PI))
        from catalog import derive
        claude = [{'id': n, 'label': l, 'thinkingOptions': [{'id': 'high', 'label': 'High', 'isDefault': True}]} for n, l in [('o', 'Opus'), ('s', 'Sonnet')]]
        source = {'claude': {'models': claude}, 'codex': {'models': [{'id': 'c', 'label': 'Sol', 'isDefault': True, 'thinkingOptions': []}]}}
        runtime = {'baseUrl': 'https://router.example.test/v1', 'credential': {'kind': 'env', 'name': 'EXISTING_KEY'}}
        pi = {'root': '/tmp/example-pi', 'runtime': runtime, 'claudeApiKeyRoute': {'prefix': 'api', 'labelSuffix': 'API'}}
        plain = derive(source, pi)
        self.assertEqual({m['maxTokens'] for m in plain['runtime']['models']}, {32768})
        self.assertEqual(derive(source, {**pi, 'maxTokens': {}}), plain)
        out = derive(source, {**pi, 'maxTokens': {'Opus': 65536}})
        self.assertEqual({m['name']: m['maxTokens'] for m in out['runtime']['models']}, {'Opus': 65536, 'Opus API': 65536, 'Sonnet': 32768, 'Sonnet API': 32768, 'Sol': 32768})
        self.assertEqual([{**m, 'maxTokens': 32768} for m in out['runtime']['models']], plain['runtime']['models'])
        for bad in [{'Local': 65536}, {'Opus API': 65536}, {'Opus': 0}, {'Opus': -1}, {'Opus': 65536.0}, {'Opus': '65536'}, {'Opus': True}, [65536]]:
            with self.assertRaisesRegex(ValueError, 'maxTokens'):
                derive(source, {**pi, 'maxTokens': bad})

    def test_label_order_is_pi_only_and_keeps_api_pairs_and_direct_rows_last(self):
        sys.path.insert(0, str(PI))
        from catalog import derive
        claude = [{'id': n, 'label': l, 'thinkingOptions': [{'id': 'high', 'label': 'High', 'isDefault': True}]} for n, l in [('o', 'Opus'), ('s', 'Sonnet'), ('f', 'Fable')]]
        source = {'claude': {'models': claude}, 'codex': {'models': [{'id': 'c', 'label': 'Sol', 'isDefault': True, 'thinkingOptions': []}]}}
        runtime = {'baseUrl': 'https://router.example.test/v1', 'credential': {'kind': 'env', 'name': 'EXISTING_KEY'},
                   'directProviders': {'local': {'baseUrl': 'http://gate.example.test/v1', 'api': 'openai-completions', 'auth': 'none', 'models': [{'id': 'm', 'name': 'Local', 'reasoning': False, 'input': ['text'], 'contextWindow': 8000, 'maxTokens': 1000, 'cost': {'input': 0, 'output': 0, 'cacheRead': 0, 'cacheWrite': 0}, 'thinkingLevelMap': {k: None for k in ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']}}]}}}
        pi = {'root': '/tmp/example-pi', 'runtime': runtime, 'claudeApiKeyRoute': {'prefix': 'api', 'labelSuffix': 'API'}}
        plain = derive(source, pi)
        out = derive(source, {**pi, 'labelOrder': ['Fable', 'Opus', 'Sonnet']})
        self.assertEqual([r['label'] for r in out['provider']['models']], ['Fable', 'Fable API', 'Opus', 'Opus API', 'Sonnet', 'Sonnet API', 'Sol', 'Local'])
        self.assertEqual([m['name'] for m in out['runtime']['models']], ['Fable', 'Fable API', 'Opus', 'Opus API', 'Sonnet', 'Sonnet API', 'Sol'])
        key = lambda r: r['id']
        self.assertEqual(sorted(out['provider']['models'], key=key), sorted(plain['provider']['models'], key=key))
        self.assertEqual(out['catalog_model_id'], plain['catalog_model_id'])
        self.assertEqual([r['label'] for r in derive(source, {**pi, 'labelOrder': ['Sonnet']})['provider']['models']][:4], ['Sonnet', 'Sonnet API', 'Opus', 'Opus API'])
        for bad in [['Fable', 'Fable'], ['Local'], ['Fable API'], 'Fable']:
            with self.assertRaisesRegex(ValueError, 'labelOrder'):
                derive(source, {**pi, 'labelOrder': bad})

    def test_codemode_is_fixed_validated_and_fail_closed_at_runtime(self):
        sys.path.insert(0, str(PI))
        from configure import build, validate_settings
        spec = {'baseUrl': 'https://router.example.test/v1', 'credential': {'kind': 'env', 'name': 'EXISTING_KEY'},
                'models': [{'id': 'current', 'name': 'Sol'}],
                'settings': {'defaultProvider': 'fleet', 'defaultModel': 'current', 'defaultThinkingLevel': 'high'}}
        settings = build(spec, Path('/tmp/example-pi'))['agent/settings.json']
        validate_settings(settings)
        for value in [{'codemode': {'mode': 'off'}}, {'codemode': {'mode': 'on'}}, {'defaultTools': ['read']}, {'extensions': []}]:
            with self.assertRaisesRegex(ValueError, 'Codemode'):
                build({**spec, 'settings': {**spec['settings'], **value}}, Path('/tmp/example-pi'))
        with self.assertRaisesRegex(ValueError, 'Codemode'):
            validate_settings({**settings, 'defaultTools': []})
        script = r"""
import assert from 'node:assert/strict';
const {default:extension,validateCodemode,enforceCodemode}=await import(process.argv[1]);
const handlers={};const entries=[];let tools=['read','codemode'];let mode='on';
const pi={getSettings:()=>({codemode:{mode}}),getActiveTools:()=>tools,on:(event,fn)=>handlers[event]=fn,appendEntry:(type,data)=>entries.push({type,data})};
assert.equal(validateCodemode(pi).codemode,'on');extension(pi);
handlers.session_start({}, {sessionManager:{getSessionId:()=> 'session'}});
assert.equal(entries[0].type,'loadout-codemode-check');assert(entries[0].data.activeTools.includes('codemode'));
for(const state of [{tools:['read'],mode:'on'},{tools:['codemode'],mode:'off'}]){
 tools=state.tools;mode=state.mode;let code;
 assert.throws(()=>enforceCodemode(pi,value=>code=value),/requires Codemode/);assert.equal(code,78);
}
"""
        done = subprocess.run(['node', '--input-type=module', '-e', script, (PI/'fleet-routing.mjs').as_uri()], capture_output=True, text=True)
        self.assertEqual(done.returncode, 0, done.stderr)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); (root/'agent').mkdir()
            (root/'launch.mjs').write_bytes((PI/'launch.mjs').read_bytes())
            (root/'runtime.json').write_text('{}')
            (root/'agent/settings.json').write_text(json.dumps({**settings, 'codemode': {'mode': 'off'}}))
            launch = subprocess.run(['node', str(root/'launch.mjs')], capture_output=True, text=True)
            self.assertNotEqual(launch.returncode, 0)
            self.assertIn('requires fixed Codemode', launch.stderr)

    def launcher_root(self, tmp):
        """A configured launcher root with a stub Pi 1.0.0 CLI that prints its agent dir."""
        sys.path.insert(0, str(PI))
        from configure import build
        spec = {'baseUrl': 'https://router.example.test/v1', 'credential': {'kind': 'env', 'name': 'EXISTING_KEY'},
                'models': [{'id': 'current', 'name': 'Sol', 'contextWindow': 272000}, {'id': 'other', 'name': 'Luna', 'contextWindow': 272000}],
                'paseoMcp': {'url': 'http://127.0.0.1:1/mcp/agents'},
                'settings': {'defaultProvider': 'fleet', 'defaultModel': 'current', 'defaultThinkingLevel': 'high'}}
        root = Path(tmp).resolve()  # the launcher checks settings against its own resolved path
        for name, data in build(spec, root).items():
            (root/name).parent.mkdir(parents=True, exist_ok=True); (root/name).write_text(json.dumps(data))
        for name in ['launch.mjs', 'fleet-routing.mjs', 'service-guard.mjs', 'credential.py']:
            (root/name).write_bytes((PI/name).read_bytes())
        app = root/'app/node_modules/@earendil-works/pi-coding-agent'
        (app/'dist/bundle').mkdir(parents=True)
        (app/'package.json').write_text('{"version": "1.0.0"}')
        (app/'dist/bundle/cli.js').write_text('console.log(process.env.PI_CODING_AGENT_DIR)')
        return root

    def test_launcher_runs_a_paseo_probe_without_an_agent_home(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = self.launcher_root(tmp)
            # A daemon restarted from an agent shell hands that agent's id to its catalog probe.
            env = {**os.environ, 'PASEO_AGENT_ID': 'borrowed-agent-0001'}
            run = lambda *args: subprocess.run(['node', str(root/'launch.mjs'), *args], capture_output=True, text=True, env=env)
            probe = run('--mode', 'rpc')
            self.assertEqual(probe.returncode, 0, probe.stderr)
            self.assertTrue(os.path.samefile(probe.stdout.strip(), root/'agent'))
            self.assertFalse((root/'agents').exists())
            unresolved = run('--mode', 'rpc', '--extension', str(root/'x.mjs'))
            self.assertNotEqual(unresolved.returncode, 0)
            self.assertIn('concrete catalog model', unresolved.stderr)
            # PM-specified (rev260 item 5): without service-guard.mjs, which fleet-routing.mjs imports, no launch runs.
            (root/'service-guard.mjs').unlink()
            missing = run('--mode', 'rpc')
            self.assertNotEqual(missing.returncode, 0)
            self.assertIn('service-guard.mjs is missing', missing.stderr)

    def test_launcher_merges_per_agent_overlays_over_the_shared_copy(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = self.launcher_root(tmp)
            home = root/'agents/overlay-agent-0001'; home.mkdir(parents=True)
            user = root/'user'  # HOME, whose .agents/skills Pi also loads
            env = {**os.environ, 'PASEO_AGENT_ID': 'overlay-agent-0001', 'HOME': str(user)}
            run = lambda: subprocess.run(['node', str(root/'launch.mjs'), '--mode', 'rpc', '--model', 'fleet/current'], capture_output=True, text=True, env=env)
            shared = {name: (root/'agent'/name).read_bytes() for name in ('settings.json', 'models.json')}
            compaction = {'modelOverrides': {'fleet/current': {'reserveTokens': 40960}}}
            for skills, skill in [('agent/skills', 'kept'), ('agent/skills', 'dropped'), ('user/.agents/skills', 'user-dropped'),
                                  ('agent/skills', 'both'), ('user/.agents/skills', 'both')]:
                (root/skills/skill).mkdir(parents=True); (root/skills/skill/'SKILL.md').write_text(f'---\nname: {skill}\n---\n')
            (home/'settings.overlay.json').write_text(json.dumps({'compaction': compaction, 'skillsExclude': ['dropped', 'user-dropped']}))
            (home/'models.overlay.json').write_text(json.dumps({'providers': {'fleet': {'models': [{'id': 'current', 'contextWindow': 1000000}]}}}))
            done = run()
            self.assertEqual(done.returncode, 0, done.stderr)
            settings = json.loads((home/'settings.json').read_text())
            base = json.loads(shared['settings.json'])
            self.assertEqual(settings, {**base, 'compaction': compaction, 'skills': [
                *base['skills'], '-' + str(root/'agent/skills/dropped'), '-' + str(user/'.agents/skills/user-dropped')]})
            rows = json.loads((home/'models.json').read_text())['providers']['fleet']['models']
            self.assertEqual([(row['id'], row['contextWindow']) for row in rows], [('current', 1000000), ('other', 272000)])
            # A model not in the shared models.json, such as one retired from the catalog, is skipped with one warning line
            # in either overlay; that model keeps the shared values and a present model is still applied.
            warning = 'Pi launch: model override "fleet/retired" not in models.json, using default\n'
            (home/'settings.overlay.json').unlink()
            (home/'models.overlay.json').write_text(json.dumps({'providers': {'fleet': {'models': [
                {'id': 'retired', 'contextWindow': 5}, {'id': 'current', 'contextWindow': 1000000}]}}}))
            done = run()
            self.assertEqual(done.returncode, 0, done.stderr)
            self.assertEqual(done.stderr, warning)
            models = json.loads(shared['models.json']); models['providers']['fleet']['models'][0]['contextWindow'] = 1000000
            self.assertEqual(json.loads((home/'models.json').read_text()), models)
            self.assertEqual((home/'settings.json').read_bytes(), shared['settings.json'])
            (home/'models.overlay.json').unlink()
            (home/'settings.overlay.json').write_text(json.dumps({'compaction': {'modelOverrides': {
                'fleet/retired': {'reserveTokens': 5}, 'fleet/current': {'reserveTokens': 40960}}}}))
            done = run()
            self.assertEqual(done.returncode, 0, done.stderr)
            self.assertEqual(done.stderr, warning)
            self.assertEqual(json.loads((home/'settings.json').read_text()), {**base, 'compaction': compaction})
            self.assertEqual((home/'models.json').read_bytes(), shared['models.json'])
            (home/'settings.overlay.json').write_text(json.dumps({'compaction': {'modelOverrides': {'fleet/retired': {'reserveTokens': 5}}}}))
            done = run()
            self.assertEqual((done.returncode, done.stderr), (0, warning))
            self.assertEqual(json.loads((home/'settings.json').read_text()), base)
            # A name no root holds, such as a retired skill, is skipped with one warning line and the launch continues.
            (home/'settings.overlay.json').write_text(json.dumps({'skillsExclude': ['retired', 'dropped']}))
            done = run()
            self.assertEqual(done.returncode, 0, done.stderr)
            self.assertEqual(done.stderr, 'Pi launch: skillsExclude skips "retired": no such skill is installed\n')
            self.assertEqual(json.loads((home/'settings.json').read_text())['skills'],
                             [*base['skills'], '-' + str(root/'agent/skills/dropped')])
            (home/'settings.overlay.json').write_text(json.dumps({'skillsExclude': ['retired']}))
            done = run()
            self.assertEqual(done.returncode, 0, done.stderr)
            self.assertIn('skips "retired"', done.stderr)
            self.assertEqual(json.loads((home/'settings.json').read_text()), base)
            (home/'settings.overlay.json').unlink()
            done = run()
            self.assertEqual(done.returncode, 0, done.stderr)
            self.assertEqual({name: (home/name).read_bytes() for name in shared}, shared)
            # Only the allowlisted shape is accepted; a refused launch leaves the agent's files as they were.
            for name, overlay, error in [
                    ('settings', {'codemode': {'mode': 'off'}}, 'does not allow "codemode"'),
                    ('settings', {'packages': [{'source': str(root/'package'), 'extensions': ['index.ts']}]}, 'does not allow "packages"'),
                    ('settings', {'httpProxy': 'http://127.0.0.1:9'}, 'does not allow "httpProxy"'),
                    ('settings', {'skillsExclude': ['both']}, '"both" is ambiguous'),
                    ('settings', {'skillsExclude': ['../skills/kept']}, 'must be a skill directory name'),
                    ('settings', {'skillsExclude': []}, 'skillsExclude must be a non-empty list'),
                    ('models', {'providers': []}, 'providers must be a non-empty object'),
                    ('models', {'providers': {'fleet': {'models': [{'id': 'retired', 'contextWindow': 0}]}}}, 'must be a positive integer'),
                    ('models', {'providers': {'fleet': {'models': [{'id': 7, 'contextWindow': 5}]}}}, 'id must be a non-empty string'),
                    ('settings', {'compaction': {'modelOverrides': {'fleet/retired': {'window': 5}}}}, 'does not allow "window"'),
                    ('settings', {'compaction': {'modelOverrides': {'retired': {'reserveTokens': 5}}}}, 'must be "<provider>/<model id>"')]:
                for stale in home.glob('*.overlay.json'): stale.unlink()
                (home/f'{name}.overlay.json').write_text(json.dumps(overlay))
                refused = run()
                self.assertNotEqual(refused.returncode, 0)
                self.assertIn(error, refused.stderr)
                self.assertEqual({name: (home/name).read_bytes() for name in shared}, shared)

    def test_service_tier_intent_eligibility_and_wire(self):
        script=r"""
import assert from 'node:assert/strict';
const m=await import(process.argv[1]);
const sol={api:'openai-responses',id:'gpt-6.1-sol'},opus={api:'anthropic-messages',id:'claude-opus-5-5'},web={api:'openai-responses',id:'chatgpt-web/pro'};
const R=m.resolveTierIntent,D=m.tierDecision;
assert.deepEqual(R({}),{tier:'inherit',source:'fleet-default'});
assert.equal(R({'opc.fast-requested':'true'}).tier,'fast');
assert.equal(R({'opc.fast-requested':'false'}).tier,'standard');
assert.equal(R({'opc.service-tier':'Standard','opc.fast-requested':'true'}).tier,'standard');
assert.equal(R({'opc.service-tier':'priority'}).tier,'fast');
assert.equal(R({'opc.service-tier':'default'}).tier,'standard');
assert.match(R({'opc.service-tier':'turbo'}).error,/unsupported opc.service-tier/);
const cat=['priority'];
assert.deepEqual(D(R({'opc.service-tier':'fast'}),sol,cat),{status:'explicit',wire:'priority',header:'fast'});
assert.deepEqual(D(R({'opc.service-tier':'standard'}),sol,cat),{status:'explicit',wire:'default',header:'standard'});
for(const c of [[],null,['priority']])assert.deepEqual(D(R({'opc.service-tier':'standard'}),sol,c),{status:'explicit',wire:'default',header:'standard'});
assert.deepEqual(D(R({'opc.fast-requested':'false'}),sol,[]),{status:'explicit',wire:'default',header:'standard'});
// No choice (absent or inherit) is an explicit Standard on a route whose catalog lists priority; Fast needs a label.
for(const labels of [{},{'opc.service-tier':'inherit'}])assert.deepEqual(D(R(labels),sol,cat),{status:'fleet-default-standard',wire:'default',header:'standard'});
for(const c of [[],null])assert.deepEqual(D(R({}),sol,c),{status:'inherited',header:'inherit'});
assert.deepEqual(D(R({}),opus,null),{status:'inherited',header:undefined});
assert.deepEqual(D(R({}),web,null),{status:'inherited',header:undefined});
assert.equal(D(R({'opc.service-tier':'ultrafast'}),sol,cat).status,'unsupported');
assert.equal(D(R({'opc.service-tier':'fast'}),sol,[]).status,'unsupported');
for(const t of ['standard','fast'])assert.deepEqual(D(R({'opc.service-tier':t}),opus,null),{status:'ignored-untiered'});
assert.deepEqual(D(R({'opc.service-tier':'standard'}),web,null),{status:'ignored-untiered'});
assert.equal(D(R({'opc.service-tier':'fast'}),sol,null).status,'explicit-unverified');
assert.equal(D(R({'opc.service-tier':'turbo'}),sol,cat).status,'invalid');
// Luna runs Fast on every turn where the catalog lists priority (owner 2026-11-17); Sol keeps the label rule.
const luna={api:'openai-responses',id:'gpt-6-luna'},lunaFast={status:'luna-fast',wire:'priority',header:'fast'};
assert.deepEqual(D(R({}),luna,cat),lunaFast);
assert.deepEqual(D(R({'opc.service-tier':'standard'}),luna,cat),lunaFast);
assert.deepEqual(D(R({'opc.service-tier':'ultrafast'}),luna,['priority','ultrafast']),{status:'explicit',wire:'ultrafast',header:'ultrafast'});
assert.equal(D(R({}),sol,cat).wire,'default');
assert.deepEqual(D(R({'opc.service-tier':'fast'}),sol,cat),{status:'explicit',wire:'priority',header:'fast'});
const base={model:'gpt-6.1-sol',input:[],reasoning:{effort:'medium'},service_tier:'priority'};
const ctx={model:sol,sessionId:'s',turnId:'t',cwd:'/w',requestId:'r1'};
assert.equal(m.preparePayload(base,{...ctx,tier:D(R({}),sol,cat)}).service_tier,'default');
const inherit=m.preparePayload(base,{...ctx,tier:D(R({}),sol,null)});
assert.equal('service_tier' in inherit,false);assert.equal(inherit.reasoning.effort,'medium');
assert.equal(inherit.client_metadata['x-fleet-request-id'],'r1');
assert.equal(m.preparePayload(base,{...ctx,tier:D(R({'opc.service-tier':'standard'}),sol,cat)}).service_tier,'default');
const webOut=m.preparePayload({model:'chatgpt-web/pro',input:[{role:'user',content:[]}]},{...ctx,model:web,cwd:'/home/someone/project'});
assert.deepEqual(Object.keys(JSON.parse(webOut.client_metadata['x-codex-turn-metadata']).workspaces),['/workspace/project']);
assert.equal(webOut.input[0].role,'user');assert.equal(webOut.input[0].internal_chat_message_metadata_passthrough.turn_id,'t');assert.equal(webOut.input[1].internal_chat_message_metadata_passthrough.turn_id,'t');
assert.match(webOut.input[0].content[0].text,/<cwd>\/workspace\/project<\/cwd>[\s\S]*<root>\/workspace\/project<\/root>/);assert.ok(!JSON.stringify(webOut).includes('someone'));
const blocked=m.blockedPayload(base,'service tier "ultrafast" is not supported');
assert.ok(blocked.model.startsWith(m.BLOCKED_MODEL_PREFIX+':'));assert.equal(base.model,'gpt-6.1-sol');
assert.match(m.EXTENSION_SHA256,/^[0-9a-f]{64}$/);
// Runtime: both hook orders share one request id; refusal never sends a real model.
for(const order of ['payload-first','headers-first']){
 const h={};const entries=[];
 const pi={getSettings:()=>({codemode:{mode:'on'}}),getActiveTools:()=>['codemode'],on:(e,f)=>h[e]=f,appendEntry:(type,data)=>entries.push({type,data})};
 m.default(pi);
 const rctx={model:sol,thinkingLevel:'medium',cwd:'/w',sessionManager:{getSessionId:()=> 'sess'}};
 await h.before_agent_start({},{model:undefined});
 const hdr={headers:{}};let payload;
 if(order==='payload-first'){payload=h.before_provider_request({payload:base},rctx);h.before_provider_headers(hdr,rctx);}
 else{h.before_provider_headers(hdr,rctx);payload=h.before_provider_request({payload:base},rctx);}
 assert.equal(hdr.headers['X-Fleet-Service-Tier'],'inherit');
 assert.equal(hdr.headers['X-Client-Request-Id'],payload.client_metadata['x-fleet-request-id']);
 assert.equal('service_tier' in payload,false);
}
"""
        # This fixture exercises a session with no fleet labels or loaded model catalog, not the invoking Pi agent.
        env = {k: v for k, v in os.environ.items() if k not in ('PI_CODING_AGENT_DIR', 'PASEO_AGENT_ID', 'LOADOUT_PI_MCP_URL')}
        done = subprocess.run(['node', '--input-type=module', '-e', script, (PI/'fleet-routing.mjs').as_uri()], capture_output=True, text=True, env=env)
        self.assertEqual(done.returncode, 0, done.stderr)

    @unittest.skipIf(os.name == "nt", "fake credential helper is a POSIX shell script")
    def test_credential_lend_covers_compaction_outside_and_across_runs(self):
        script=r"""
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,chmodSync,readFileSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import {join,dirname} from 'node:path';import {fileURLToPath} from 'node:url';
const root=dirname(fileURLToPath(process.argv[1]));const dir=mkdtempSync(join(tmpdir(),'lend-'));
const helper=join(dir,'helper');const fail=join(dir,'fail');const calls=join(dir,'calls');
writeFileSync(helper,`#!/bin/sh\necho x >> "${calls}"\n[ -f "${fail}" ] && exit 1\necho synthetic-value\n`);chmodSync(helper,0o755);
const command=`!"${helper}" "${join(root,'credential.py')}" "${join(root,'runtime.json')}"`;
writeFileSync(join(dir,'models.json'),JSON.stringify({providers:{fleet:{apiKey:command,models:[]}}}));
process.env.PI_CODING_AGENT_DIR=dir;
const m=await import(process.argv[1]);m.CREDENTIAL.retryDelaysMs=[1,1];
const ctx={model:{provider:'fleet'}};
function boot(){const h={};const s={lent:false,registers:0};
 const pi={on:(e,f)=>h[e]=f,registerProvider:(name,cfg)=>{assert.equal(name,'fleet');assert.equal(cfg.apiKey,'synthetic-value');s.lent=true;s.registers++;},unregisterProvider:()=>{s.lent=false;}};
 m.default(pi);return {h,s};}
const compaction=reason=>({reason,signal:new AbortController().signal});
// Manual compaction outside a run: lent before it starts, withdrawn after it ends, on success and on failure.
for(const end of ['session_compact','session_compact_failed']){const {h,s}=boot();
 assert.equal(await h.session_before_compact(compaction('manual'),ctx),undefined);assert.equal(s.lent,true,end);
 await h[end]({reason:'manual'});assert.equal(s.lent,false,end);}
// A compaction during a run: its end leaves the run's lend in place.
{const {h,s}=boot();await h.turn_start({},ctx);assert.equal(s.lent,true);
 await h.session_before_compact(compaction('threshold'),ctx);await h.session_compact({reason:'threshold'});assert.equal(s.lent,true);
 await h.agent_end({});assert.equal(s.lent,false);}
// A run that ends during a compaction: the compaction keeps the lend until it ends.
{const {h,s}=boot();await h.turn_start({},ctx);await h.session_before_compact(compaction('overflow'),ctx);
 await h.agent_end({});assert.equal(s.lent,true);await h.session_compact_failed({reason:'overflow'});assert.equal(s.lent,false);}
// The helper failing every try: nothing is lent and the compaction goes ahead, so Pi runs its own command as today.
{writeFileSync(fail,'');rmSync(calls,{force:true});rmSync(join(dir,'route-evidence.jsonl'),{force:true});const {h,s}=boot();
 assert.equal(await h.session_before_compact(compaction('manual'),ctx),undefined);
 assert.equal(s.registers,0);assert.equal(s.lent,false);assert.equal(readFileSync(calls,'utf8').trim().split('\n').length,3);
 const rows=readFileSync(join(dir,'route-evidence.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
 assert.deepEqual(rows.at(-1),{event:'credential',provider:'fleet',status:'unavailable',tries:3});
 await h.session_compact_failed({reason:'manual'});assert.equal(s.lent,false);}
rmSync(dir,{recursive:true,force:true});
"""
        done = subprocess.run(['node', '--input-type=module', '-e', script, (PI/'fleet-routing.mjs').as_uri()], capture_output=True, text=True)
        self.assertEqual(done.returncode, 0, done.stderr)

    @unittest.skipIf(os.name == "nt", "fake credential helper is a POSIX shell script")
    def test_credential_summary_lease_and_compact_failed_rows(self):
        script=r"""
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,chmodSync,readFileSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import {join,dirname} from 'node:path';import {fileURLToPath} from 'node:url';
const root=dirname(fileURLToPath(process.argv[1]));const dir=mkdtempSync(join(tmpdir(),'lease-'));
const helper=join(dir,'helper');const slow=join(dir,'slow');const fail=join(dir,'fail');
writeFileSync(helper,`#!/bin/sh\n[ -f "${slow}" ] && sleep 1.5\n[ -f "${fail}" ] && exit 1\necho synthetic-value\n`);chmodSync(helper,0o755);
const command=`!"${helper}" "${join(root,'credential.py')}" "${join(root,'runtime.json')}"`;
writeFileSync(join(dir,'models.json'),JSON.stringify({providers:{fleet:{apiKey:command,models:[]}}}));
process.env.PI_CODING_AGENT_DIR=dir;
const m=await import(process.argv[1]);m.CREDENTIAL.retryDelaysMs=[1,1];m.CREDENTIAL.summaryLeaseMs=50;
const ctx={model:{provider:'fleet',id:'example'},thinkingLevel:'high',sessionManager:{getSessionId:()=> 'sess'}};
function boot(){const h={};const s={lent:false};
 const pi={on:(e,f)=>h[e]=f,registerProvider:()=>{s.lent=true;},unregisterProvider:()=>{s.lent=false;}};m.default(pi);return {h,s};}
const tree=controller=>({preparation:{userWantsSummary:true,entriesToSummarize:[{}]},signal:controller.signal});
const wait=ms=>new Promise(r=>setTimeout(r,ms));
// A branch summary that fails (no end event) does not leave the credential lent past its lease.
{const {h,s}=boot();await h.session_before_tree(tree(new AbortController()),ctx);assert.equal(s.lent,true);
 await wait(150);assert.equal(s.lent,false);}
// A cancelled branch summary withdraws at once.
{const {h,s}=boot();const c=new AbortController();await h.session_before_tree(tree(c),ctx);assert.equal(s.lent,true);
 c.abort();assert.equal(s.lent,false);}
// A prompt that starts and ends while the summary's refresh runs does not leave the summary unlent.
// Only the summary's read is slow: the run starts once that read is under way and ends before it returns.
{writeFileSync(slow,'');const {h,s}=boot();let read=false;const pending=h.session_before_tree(tree(new AbortController()),ctx).then(()=>{read=true;});
 await wait(300);rmSync(slow);await h.turn_start({},ctx);await h.agent_end({});assert.equal(read,false);
 await pending;assert.equal(s.lent,true);
 await wait(150);assert.equal(s.lent,false);}
const failedRows=()=>readFileSync(join(dir,'route-evidence.jsonl'),'utf8').trim().split('\n').map(JSON.parse).filter(r=>r.event==='compact_failed');
const row=(reason,extra)=>({event:'compact_failed',reason,aborted:false,errorKind:'upstream',httpStatus:null,sessionId:'sess',model:'example',thinking:'high',...extra});
const start=(h,reason,c=ctx)=>h.session_before_compact({reason,signal:new AbortController().signal},c);
// A summary that hit its token cap: errorKind token-cap and no text.
{rmSync(join(dir,'route-evidence.jsonl'),{force:true});const {h}=boot();await start(h,'manual');
 await h.session_compact_failed({reason:'manual',errorMessage:'Compaction failed: Summarization failed: generation hit the token cap and the summary is incomplete',aborted:false},ctx);
 assert.deepEqual(failedRows(),[row('manual',{errorKind:'token-cap'})]);}
// A 500 body echoing the key (as Bearer, raw and X-Api-Key style): upstream with its status, and no key in the file.
{rmSync(join(dir,'route-evidence.jsonl'),{force:true});const {h,s}=boot();await start(h,'manual');assert.equal(s.lent,true);
 const echo='Compaction failed: Summarization failed: 500: {"message":"router echo: auth=Bearer synthetic-value raw=synthetic-value key=synthetic-value"}';
 await h.session_compact_failed({reason:'manual',errorMessage:echo,aborted:false},ctx);assert.equal(s.lent,false);
 assert.deepEqual(failedRows(),[row('manual',{httpStatus:500})]);
 const text=readFileSync(join(dir,'route-evidence.jsonl'),'utf8');assert.ok(!text.includes('synth')&&!text.includes('echo'),text);}
// An aborted compaction: errorKind aborted.
{rmSync(join(dir,'route-evidence.jsonl'),{force:true});const {h}=boot();await start(h,'manual');
 await h.session_compact_failed({reason:'manual',errorMessage:undefined,aborted:true},ctx);
 assert.deepEqual(failedRows(),[row('manual',{aborted:true,errorKind:'aborted'})]);}
// Overlapping compactions on two providers, ending in either order: neither row carries any upstream text.
{rmSync(join(dir,'route-evidence.jsonl'),{force:true});const {h}=boot();await h.turn_start({},ctx);await h.agent_end({});
 const direct={...ctx,model:{provider:'direct',id:'other'}};
 await start(h,'threshold',direct);await start(h,'threshold',ctx);
 await h.session_compact_failed({reason:'threshold',errorMessage:'Auto-compaction failed: Summarization failed: 502: token=direct-key',aborted:false},ctx);
 await h.session_compact_failed({reason:'threshold',errorMessage:'Auto-compaction failed: Summarization failed: 500: key=synthetic-value',aborted:false},direct);
 assert.deepEqual(failedRows(),[row('threshold',{httpStatus:502}),row('threshold',{httpStatus:500,model:'other'})]);
 const text=readFileSync(join(dir,'route-evidence.jsonl'),'utf8');assert.ok(!text.includes('direct-key')&&!text.includes('synth'),text);}
rmSync(dir,{recursive:true,force:true});
"""
        done = subprocess.run(['node', '--input-type=module', '-e', script, (PI/'fleet-routing.mjs').as_uri()], capture_output=True, text=True)
        self.assertEqual(done.returncode, 0, done.stderr)

    @unittest.skipIf(os.name == "nt", "fake credential helper is a POSIX shell script")
    def test_router_compaction_lowers_thinking_bounds_length_and_falls_back(self):
        script=r"""
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,chmodSync,readFileSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import {join,dirname} from 'node:path';import {fileURLToPath} from 'node:url';
const root=dirname(fileURLToPath(process.argv[1]));const dir=mkdtempSync(join(tmpdir(),'fleet-compact-'));
const helper=join(dir,'helper');writeFileSync(helper,'#!/bin/sh\necho synthetic-value\n');chmodSync(helper,0o755);
const command=`!"${helper}" "${join(root,'credential.py')}" "${join(root,'runtime.json')}"`;
writeFileSync(join(dir,'models.json'),JSON.stringify({providers:{fleet:{apiKey:command,models:[]}}}));
process.env.PI_CODING_AGENT_DIR=dir;
const m=await import(process.argv[1]);m.CREDENTIAL.retryDelaysMs=[1,1];
let calls=[];let outcome;
m.COMPACTION.load=async()=>({VERSION:'1.0.0',compact:async(a,b,c,d,e,f,g,h,i,j,k,l)=>{calls.push([a,b,c,d,e,f,g,h,i,j,k,l]);return outcome();}});
const registry={getApiKeyAndHeaders:async()=>({ok:true,apiKey:'synthetic-value',headers:{}}),streamSimple:()=>{}};
const ctx=provider=>({model:{provider,id:'example',reasoning:true},thinkingLevel:'xhigh',modelRegistry:registry,sessionManager:{getSessionId:()=> 'sess'}});
const prep={firstKeptEntryId:'k',tokensBefore:9,messagesToSummarize:[],turnPrefixMessages:[],isSplitTurn:false,fileOps:{read:new Set(),written:new Set(),edited:new Set()},settings:{reserveTokens:16384}};
const event=extra=>({reason:'manual',preparation:prep,branchEntries:[],signal:new AbortController().signal,...extra});
function boot(){const h={};m.default({on:(e,f)=>h[e]=f,registerProvider:()=>{},unregisterProvider:()=>{}});return h;}
const rows=()=>{try{return readFileSync(join(dir,'route-evidence.jsonl'),'utf8').trim().split('\n').map(JSON.parse).filter(r=>r.event==='compact_failed');}catch{return [];}};
// A router model at xhigh: Pi's compact runs at the lower catalog level, with the bound after the user's /compact text.
{const h=boot();calls=[];const result={summary:'s',firstKeptEntryId:'k',tokensBefore:9,usage:{output:5}};outcome=()=>result;
 assert.deepEqual(await h.session_before_compact(event({customInstructions:'focus on X'}),ctx('fleet')),{compaction:result});
 assert.equal(calls.length,1);assert.equal(calls[0][6],'medium');
 assert.equal(calls[0][4],'focus on X\n\n'+m.COMPACTION.lengthBound);
 await h.session_compact({reason:'manual',fromExtension:true,compactionEntry:{summary:'s',usage:{output:5},tokensBefore:9}},ctx('fleet'));
 const done=readFileSync(join(dir,'route-evidence.jsonl'),'utf8').trim().split('\n').map(JSON.parse).filter(r=>r.event==='compact');
 assert.deepEqual(done,[{event:'compact',reason:'manual',fromExtension:true,sessionId:'sess',model:'example',thinking:'medium',outputTokens:5,summaryChars:1,tokensBefore:9}]);}
// Any failure returns nothing, so Pi's default compaction runs, and leaves a compact_failed row with no upstream text.
{rmSync(join(dir,'route-evidence.jsonl'),{force:true});const h=boot();calls=[];outcome=()=>{throw Error('Summarization failed: 502: key=synthetic-value');};
 assert.equal(await h.session_before_compact(event(),ctx('fleet')),undefined);assert.equal(calls.length,1);
 assert.deepEqual(rows(),[{event:'compact_failed',reason:'manual',aborted:false,errorKind:'upstream',httpStatus:502,sessionId:'sess',model:'example',thinking:'medium',fallback:'pi-default'}]);
 assert.ok(!readFileSync(join(dir,'route-evidence.jsonl'),'utf8').includes('synth'));}
// After a fleet summary, a fleet attempt that fails and falls back, and a switch to a direct provider, both hand Pi's
// default compaction the previous fleet summary's file lists, in Pi's own preparation.
for(const provider of ['fleet','direct']){const h=boot();outcome=()=>{throw Error('Summarization failed: 500: x');};
 const fileOps={read:new Set(['new.txt']),written:new Set(),edited:new Set()};const preparation={...prep,fileOps};
 const branchEntries=[{type:'compaction',fromHook:true,details:{readFiles:['a.txt'],modifiedFiles:['b.txt']}}];
 assert.equal(await h.session_before_compact(event({preparation,branchEntries}),ctx(provider)),undefined,provider);
 assert.equal(preparation.fileOps,fileOps,provider);
 assert.deepEqual([[...fileOps.read].sort(),[...fileOps.edited]],[['a.txt','new.txt'],['b.txt']],provider);}
// A non-router provider: Pi's own compaction, untouched.
{rmSync(join(dir,'route-evidence.jsonl'),{force:true});const h=boot();calls=[];
 assert.equal(await h.session_before_compact(event(),ctx('direct')),undefined);assert.equal(calls.length,0);assert.deepEqual(rows(),[]);}
rmSync(dir,{recursive:true,force:true});
"""
        done = subprocess.run(['node', '--input-type=module', '-e', script, (PI/'fleet-routing.mjs').as_uri()], capture_output=True, text=True)
        self.assertEqual(done.returncode, 0, done.stderr)

    @unittest.skipIf(os.name == "nt", "fake credential helper is a POSIX shell script")
    def test_compaction_file_lists_keep_the_most_recent_paths(self):
        script=r"""
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,chmodSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import {join,dirname} from 'node:path';import {fileURLToPath} from 'node:url';
const root=dirname(fileURLToPath(process.argv[1]));const dir=mkdtempSync(join(tmpdir(),'fleet-files-'));
const helper=join(dir,'helper');writeFileSync(helper,'#!/bin/sh\necho synthetic-value\n');chmodSync(helper,0o755);
writeFileSync(join(dir,'models.json'),JSON.stringify({providers:{fleet:{apiKey:`!"${helper}" "${join(root,'credential.py')}" "${join(root,'runtime.json')}"`,models:[]}}}));
process.env.PI_CODING_AGENT_DIR=dir;
const m=await import(process.argv[1]);m.CREDENTIAL.retryDelaysMs=[1,1];
const pad=n=>String(n).padStart(3,'0');
const old=Array.from({length:300},(_,i)=>`old/${pad(i)}.txt`), fresh=Array.from({length:20},(_,i)=>`new/${pad(i)}.txt`);
// The span reads the new paths, half by a direct tool call and half from a Codemode script; Pi's preparation holds them.
const span=()=>[{role:'assistant',content:fresh.slice(0,10).map(path=>({type:'toolCall',name:'read',arguments:{path}}))},
  {role:'toolResult',nestedCalls:{calls:fresh.slice(10).map(path=>({name:'read',arguments:{path}}))}}];
const prep=()=>({firstKeptEntryId:'k',tokensBefore:9,messagesToSummarize:span(),turnPrefixMessages:[],isSplitTurn:false,
  fileOps:{read:new Set(fresh),written:new Set(),edited:new Set()},settings:{reserveTokens:16384}});
const entries=fromHook=>[{type:'compaction',fromHook,details:{readFiles:old,modifiedFiles:[]}}];
const kept=[...old.slice(-80),...fresh];
// 300 previous and 20 new paths keep the 20 new and the newest 80 previous; maxFiles 0 keeps all.
for(const fromHook of [true,false]){const p=prep();const lists=m.mergeFileLists(p,entries(fromHook),100);
 assert.deepEqual(lists.readFiles,kept);assert.equal(lists.dropped,220);assert.deepEqual([...p.fileOps.read].sort(),[...kept].sort());}
{const p=prep();const lists=m.mergeFileLists(p,entries(true),0);assert.equal(lists.readFiles.length,320);assert.equal(lists.dropped,0);assert.equal(p.fileOps.read.size,320);}
// A fake compact() that appends Pi's own list block from the preparation, as Pi's does.
const block=ops=>{const read=[...ops.read].sort(),mod=[...new Set([...ops.edited,...ops.written])].sort(),parts=[];
 if(read.length)parts.push(`<read-files>\n${read.join('\n')}\n</read-files>`);if(mod.length)parts.push(`<modified-files>\n${mod.join('\n')}\n</modified-files>`);
 return parts.length?'\n\n'+parts.join('\n\n'):'';};
let fail=false;
// A split turn with nothing before it takes the previous summary verbatim as its history, as Pi's does.
m.COMPACTION.load=async()=>({VERSION:'1.0.0',compact:async(p,b,c,d,e,f,g,h,i,j,k,l)=>{if(fail)throw Error('Summarization failed: 500: x');
 const history=p.isSplitTurn&&!p.messagesToSummarize.length?p.previousSummary+'\n\n---\n\nTURN':'S';
 return {summary:history+block(p.fileOps),firstKeptEntryId:'k',tokensBefore:9,details:{readFiles:[],modifiedFiles:[]}};}});
const registry={getApiKeyAndHeaders:async()=>({ok:true,apiKey:'synthetic-value',headers:{}}),streamSimple:()=>{}};
const ctx=provider=>({model:{provider,id:'example',reasoning:true},thinkingLevel:'high',modelRegistry:registry,sessionManager:{getSessionId:()=> 'sess'}});
const h={};m.default({on:(e,f)=>h[e]=f,registerProvider:()=>{},unregisterProvider:()=>{}});
const run=(preparation,branchEntries,provider='fleet')=>h.session_before_compact({reason:'manual',preparation,branchEntries,signal:new AbortController().signal},ctx(provider));
const note=/\n\n\(220 older file paths were dropped; each list keeps the 100 most recent\.\)$/;
// The fleet summary keeps Pi's sorted block, says once how many were dropped, and stores the lists newest last.
{const p=prep();const {compaction}=await run(p,entries(true));
 assert.match(compaction.summary,note);assert.equal(compaction.summary.split('were dropped').length,2);
 assert.ok(compaction.summary.startsWith('S\n\n<read-files>\n'+[...kept].sort().join('\n')+'\n</read-files>'));
 assert.deepEqual(compaction.details,{readFiles:kept,modifiedFiles:[],filesOrder:'oldest-first'});}
// Nothing dropped: no line, and the summary is Pi's own.
{const p=prep();const {compaction}=await run(p,[]);assert.equal(compaction.summary,'S'+block({read:new Set(fresh),edited:new Set(),written:new Set()}));
 assert.ok(!compaction.summary.includes('dropped'));}
// A modified path counts once, in the modified list; a read of a modified path never fills the read list.
{const p=prep();p.messagesToSummarize.push({role:'assistant',content:[{type:'toolCall',name:'edit',arguments:{path:'old/299.txt'}}]});p.fileOps.edited.add('old/299.txt');
 const lists=m.mergeFileLists(p,entries(true),100);assert.deepEqual(lists.modifiedFiles,['old/299.txt']);assert.ok(!lists.readFiles.includes('old/299.txt'));
 assert.equal(lists.readFiles.length,100);assert.deepEqual(lists.readFiles.slice(-20),fresh);}
// A path modified long ago and read in this span stays, in exactly one list, the read list.
{const mods=['x/target.txt',...Array.from({length:99},(_,i)=>`m/${pad(i)}.txt`)],reads=Array.from({length:50},(_,i)=>`r-old/${pad(i)}.txt`);
 const p={...prep(),messagesToSummarize:[{role:'assistant',content:[{type:'toolCall',name:'read',arguments:{path:'x/target.txt'}},
  ...Array.from({length:5},(_,i)=>({type:'toolCall',name:'edit',arguments:{path:`n/${pad(i)}.txt`}}))]}],
  fileOps:{read:new Set(['x/target.txt']),written:new Set(),edited:new Set(Array.from({length:5},(_,i)=>`n/${pad(i)}.txt`))}};
 const lists=m.mergeFileLists(p,[{type:'compaction',fromHook:true,details:{readFiles:reads,modifiedFiles:mods,filesOrder:'oldest-first'}}],100);
 const both=[...lists.readFiles,...lists.modifiedFiles];assert.equal(both.filter(x=>x==='x/target.txt').length,1);
 assert.equal(lists.readFiles.at(-1),'x/target.txt');assert.equal(lists.modifiedFiles.length,100);assert.equal(lists.readFiles.length,51);
 assert.equal(new Set(both).size,both.length);assert.equal(lists.dropped,4);}
// Previous lists from a Pi default summary are sorted, so their order is not recency: the branch's calls decide. The
// 20 paths its span read (alphabetically first) and the 20 this span reads all stay.
{const zold=Array.from({length:300},(_,i)=>`z-old/${pad(i)}.txt`),anew=Array.from({length:20},(_,i)=>`a-new/${pad(i)}.txt`),
  mnew=Array.from({length:20},(_,i)=>`m-newer/${pad(i)}.txt`);
 const msg=paths=>({type:'message',message:{role:'assistant',content:paths.map(path=>({type:'toolCall',name:'read',arguments:{path}}))}});
 const saved=[...anew,...zold.slice(-80)].sort();
 const reads=paths=>({...prep(),messagesToSummarize:[msg(paths).message],fileOps:{read:new Set(paths),written:new Set(),edited:new Set()}});
 const branch=[msg(zold),msg(anew),{type:'compaction',fromHook:false,details:{readFiles:saved,modifiedFiles:[]}},msg(mnew)];
 const lists=m.mergeFileLists(reads(mnew),branch,100);
 const count=prefix=>lists.readFiles.filter(x=>x.startsWith(prefix)).length;
 assert.deepEqual([count('a-new/'),count('z-old/'),count('m-newer/')],[20,60,20]);assert.deepEqual(lists.readFiles.slice(-20),mnew);
 // Without the earlier calls in the branch, the 20 new paths still all stay.
 const bare=m.mergeFileLists(reads(fresh),[{type:'compaction',fromHook:false,details:{readFiles:old,modifiedFiles:[]}}],100);
 assert.deepEqual(bare.readFiles.slice(-20),fresh);}
// A split turn with nothing before it: one file block and one count line, at the end, with this compaction's count.
{const prevNote='\n\n(37 older file paths were dropped; each list keeps the 300 most recent.)';
 const prevSummary='PREV'+block({read:new Set(old),edited:new Set(),written:new Set()})+prevNote;
 const split=()=>({...prep(),isSplitTurn:true,messagesToSummarize:[],turnPrefixMessages:span(),previousSummary:prevSummary});
 const p=split();const {compaction}=await run(p,[{type:'compaction',fromHook:true,summary:prevSummary,details:{readFiles:old,modifiedFiles:[],filesOrder:'oldest-first'}}]);
 assert.equal(compaction.summary.split('older file path').length,2);assert.equal(compaction.summary.split('<read-files>').length,2);
 assert.match(compaction.summary,note);assert.ok(compaction.summary.startsWith('PREV\n\n---\n\nTURN\n\n<read-files>\n'));
 assert.equal(p.previousSummary,'PREV');}
// Pi's default compaction, after a failed fleet attempt or on a direct provider, gets the same bounded preparation.
fail=true;
for(const provider of ['fleet','direct']){const p=prep();assert.equal(await run(p,entries(true),provider),undefined,provider);
 assert.deepEqual([...p.fileOps.read].sort(),[...kept].sort(),provider);}
rmSync(dir,{recursive:true,force:true});
"""
        done = subprocess.run(['node', '--input-type=module', '-e', script, (PI/'fleet-routing.mjs').as_uri()], capture_output=True, text=True)
        self.assertEqual(done.returncode, 0, done.stderr)

    def test_pm_cpa_503_fails_at_once_and_other_account_limits_are_unchanged(self):
        # PM-specified (decision 236, T5): a role=pm Opus agent's CPA auth_unavailable 503 on an agent-message input is
        # attended and fails at once; the same text on a non-PM, and a plain account 429 on an Opus PM, still wait.
        script=r"""
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';
const dir=mkdtempSync(join(tmpdir(),'cpa-'));process.env.PI_CODING_AGENT_DIR=dir;process.env.HOME=dir;
// pq is replaced by a command that prints nothing, so no retry time is known.
mkdirSync(join(dir,'.config','opc'),{recursive:true});writeFileSync(join(dir,'.config','opc','routing.json'),JSON.stringify({pq:[process.execPath,'-e','']}));
process.env.LOADOUT_PI_MCP_URL='http://fixture.invalid/mcp';process.env.PASEO_AGENT_ID='fixture-agent';
let labels={};
globalThis.fetch=async()=>new Response(JSON.stringify({result:{structuredContent:{snapshot:{labels}}}}),{headers:{'content-type':'application/json'}});
const m=await import(process.argv[1]);
const CPA='503 {"type":"error","error":{"type":"api_error","message":"auth_unavailable: no auth available (providers=claude, model=claude-opus-5-5; last upstream error: rate_limit_error: This request would exceed your account\'s rate limit. Please try again later.)"}}';
const PLAIN='429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit. Please try again later."}}';
const AGENT_MESSAGE='<paseo-system version="1" kind="agent-message" source-agent-id="fixture-pm" message-id="m1">\nfixture\n</paseo-system>';
const rows=()=>{try{return readFileSync(join(dir,'route-evidence.jsonl'),'utf8').trim().split('\n').map(JSON.parse).filter(r=>r.event==='account-limit');}catch{return [];}};
async function run(withLabels,errorMessage){
 rmSync(join(dir,'route-evidence.jsonl'),{force:true});labels=withLabels;
 // Pi runs every handler of an event; message_end has two.
 const hs={};m.default({getSettings:()=>({codemode:{mode:'on'}}),getActiveTools:()=>['codemode'],on:(e,f)=>(hs[e]??=[]).push(f),appendEntry:()=>{}});
 const fire=async(e,...a)=>{let out;for(const f of hs[e]??[]){const v=await f(...a);out??=v;}return out;};
 const controller=new AbortController();controller.abort();
 const ctx={hasUI:false,signal:controller.signal,model:{id:'claude-opus-5-5'},sessionManager:{getSessionId:()=> 'sess'}};
 await fire('before_agent_start',{},{});await fire('input',{text:AGENT_MESSAGE});
 const out=await fire('message_end',{message:{role:'assistant',stopReason:'error',model:'claude-opus-5-5',errorMessage}},ctx);
 return {out,rows:rows()};
}
const pm={role:'pm',project:'fixture'};
let r=await run(pm,CPA);
assert.equal(r.rows.length,1);
assert.deepEqual([r.rows[0].action,r.rows[0].attendance,r.rows[0].reason],['failed','attended','pm-cpa-503']);
assert.match(r.out.message.errorMessage,/^Claude account limit; retry time unknown \(account quota exceeded\)\. 503 /);
for(const [name,withLabels,text] of [['non-PM',{'paseo.parent-agent-id':'fixture-pm'},CPA],['plain 429 on an Opus PM',pm,PLAIN]]){
 r=await run(withLabels,text);
 assert.deepEqual(r.rows.map(row=>[row.action,row.attendance,row.reason]),[['wait','unattended','agent-message'],['stopped','unattended','agent-message']],name);
 assert.match(r.out.message.errorMessage,/^Claude account limit; wait ended/,name);
}
rmSync(dir,{recursive:true,force:true});
"""
        done = subprocess.run(['node', '--input-type=module', '-e', script, (PI/'fleet-routing.mjs').as_uri()], capture_output=True, text=True)
        self.assertEqual(done.returncode, 0, done.stderr)

    def test_advised_reply_reports_last_executor_context(self):
        # PM-specified cases U1-U3 (brief advisor-usage). Invented numbers.
        script=r"""
import assert from 'node:assert/strict';
import {copyFileSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';import {fileURLToPath,pathToFileURL} from 'node:url';
const dir=mkdtempSync(join(tmpdir(),'advisor-usage-'));process.env.PI_CODING_AGENT_DIR=dir;
const src=fileURLToPath(process.argv[1]);for(const name of ['fleet-routing.mjs','service-guard.mjs'])copyFileSync(join(src,'..',name),join(dir,name));
writeFileSync(join(dir,'runtime.json'),JSON.stringify({advisor:{enabled:true}}));
const m=await import(pathToFileURL(join(dir,'fleet-routing.mjs')).href);
const h={};m.default({getSettings:()=>({codemode:{mode:'on'}}),getActiveTools:()=>['codemode'],appendEntry:()=>{},on:(e,f)=>{(h[e]??=[]).push(f);return ()=>{};}});
const api='anthropic-messages',model={api,provider:'fleet',id:'claude-example-1'};
const ctx={model,thinkingLevel:'high',cwd:dir,sessionManager:{getSessionId:()=> 'sess'}};
// Pi's runner: each message_end handler sees the previous handler's replacement.
const end=async message=>{let current=message,modified=false;for(const f of h.message_end){const r=await f({type:'message_end',message:current},ctx);if(r?.message){current=r.message;modified=true;}}return modified?current:undefined;};
const stream=async events=>{for(const data of events)for(const f of h.provider_stream_event)await f({type:'provider_stream_event',data,api,provider:'fleet',model:model.id},ctx);};
const request=()=>h.before_provider_request[0]({payload:{model:model.id,system:[{type:'text',text:'s'}],messages:[],tools:[{name:'read'}]}},ctx);
const exec=(cacheRead,output)=>({type:'message',input_tokens:3,output_tokens:output,cache_read_input_tokens:cacheRead,cache_creation_input_tokens:1000});
const advice={type:'content_block_start',index:2,content_block:{type:'advisor_tool_result',tool_use_id:'t',content:{type:'advisor_redacted_result'}}};
const cost={input:1,output:2,cacheRead:3,cacheWrite:4,total:10};
const usage={input:6,output:300,cacheRead:410000,cacheWrite:2000,totalTokens:412306,cost};
const reply=(id,extra={})=>({role:'assistant',api,provider:'fleet',model:model.id,content:[{type:'text',text:'done'},{type:'toolCall',id:'c',name:'read',arguments:{}}],
  usage:structuredClone(usage),stopReason:'toolUse',timestamp:1,responseId:id,...extra});
// Anthropic's events: message_start with the message id, and a final delta with the summed counters.
const start=id=>({type:'message_start',message:{id,usage:{input_tokens:6,cache_read_input_tokens:204000,cache_creation_input_tokens:1000,output_tokens:1}}});
const delta=(iterations,more={})=>({type:'message_delta',delta:{stop_reason:'tool_use'},usage:{input_tokens:6,output_tokens:300,cache_read_input_tokens:410000,cache_creation_input_tokens:2000,iterations,...more}});
const advised=[exec(204000,100),{type:'advisor_message',model:'claude-advisor-1',input_tokens:150000,output_tokens:5000},exec(206000,200)];
// U1: two executor steps around one advisor step report the last step's context, keep cost and output, and get the note.
assert.ok(request().tools.some(tool=>tool.name==='advisor'));
await stream([start('m1'),advice,delta(advised)]);
const u1=await end(reply('m1'));
assert.deepEqual(u1.usage,{...usage,input:3,cacheRead:206000,cacheWrite:1000,totalTokens:3+206000+1000+300});
assert.deepEqual(u1.usage.cost,cost);assert.equal(u1.usage.output,300);
assert.deepEqual(u1.content.map(b=>b.text??b.type),['done',m.ADVISOR.note,'toolCall']);
// The steps are kept for one response only: the next reply with no iterations is left alone.
assert.equal(await end(reply('m1')),undefined);
// U2: a single executor step and no advisor: no change.
await stream([start('m2'),delta([exec(205000,300)])]);
assert.equal(await end(reply('m2',{stopReason:'stop'})),undefined);
// U3: error replies that had iterations are unchanged by the usage fix; an advisor rejection still gets its own error.
const two=id=>[start(id),delta([exec(204000,100),exec(206000,200)])];
await stream(two('m3'));
assert.equal(await end(reply('m3',{stopReason:'error',errorMessage:'500 api_error'})),undefined);
request();await stream(two('m4'));
const rejected=await end(reply('m4',{stopReason:'error',errorMessage:`400 invalid_request_error: unknown anthropic-beta ${m.ADVISOR.beta}`}));
assert.ok(rejected.errorMessage.startsWith(m.ADVISOR_RETRY));assert.deepEqual(rejected.usage,usage);
// U4: a cache-warm request overlapping the main one, with or without iterations of its own, leaves the main reply's
// corrected usage intact. When both streams were still waiting for their delta, whose delta is whose is unknown, and
// the reply is left alone.
const corrected={...usage,input:3,cacheRead:206000,cacheWrite:1000,totalTokens:3+206000+1000+300};
const warmStart={type:'message_start',message:{id:'w',usage:{input_tokens:6,cache_read_input_tokens:204000,cache_creation_input_tokens:0,output_tokens:1}}};
const warmDelta=iterations=>({type:'message_delta',delta:{stop_reason:'max_tokens'},usage:{output_tokens:1,...(iterations?{iterations}:{})}});
const stop={type:'message_stop'};
const warmSteps=[exec(250000,0),exec(250000,1)];
for(const [i,[order,want]] of [
  [id=>[start(id),delta(advised),warmStart,warmDelta(),stop,stop],corrected],
  [id=>[start(id),delta(advised),warmStart,warmDelta(warmSteps),stop,stop],corrected],
  [id=>[start(id),warmStart,warmDelta(warmSteps),stop,delta(advised),stop],undefined],
  [id=>[warmStart,start(id),delta(advised),warmDelta(),stop,stop],undefined],
].entries()){
  await stream(order('u4-'+i));
  assert.deepEqual((await end(reply('u4-'+i)))?.usage,want,'order '+i);
}
// A warm delta whose iterations match no reply's counters supplies nothing: the next reply is left alone.
await stream([start('u4-x'),warmStart,warmDelta(warmSteps)]);
assert.equal(await end(reply('u4-x')),undefined);
// A warm delta with the same counters and steps of its own never supplies steps to a reply whose own delta had none.
const plain=delta(undefined);delete plain.usage.iterations;
await stream([start('u4-y'),{...warmStart,message:{...warmStart.message,usage:start('u4-y').message.usage}},delta(advised),plain,stop,stop]);
assert.equal(await end(reply('u4-y')),undefined);
// U5: cacheWrite1h stays a subset of cacheWrite: from the last step's split, else capped at the new cacheWrite.
const long=(write,h)=>({...exec(206000,200),cache_creation_input_tokens:write,...(h===undefined?{}:{cache_creation:{ephemeral_1h_input_tokens:h,ephemeral_5m_input_tokens:write-h}})});
for(const [last,want] of [[long(0),0],[long(500,200),200],[long(500),500],[long(0,0),0]]){
  const id='u5-'+want+'-'+last.cache_creation_input_tokens;await stream([start(id),delta([exec(204000,100),last])]);
  const u=(await end(reply(id,{usage:{...structuredClone(usage),cacheWrite1h:2000}}))).usage;
  assert.equal(u.cacheWrite1h,want);assert.ok(u.cacheWrite1h<=u.cacheWrite);assert.deepEqual(u.cost,cost);
}
// A last step without usable prompt counters leaves the reply alone.
await stream([start('u5-bad'),delta([exec(204000,100),{type:'message',output_tokens:200}])]);
assert.equal(await end(reply('u5-bad')),undefined);
rmSync(dir,{recursive:true,force:true});
"""
        done = subprocess.run(['node', '--input-type=module', '-e', script, (PI/'fleet-routing.mjs').as_uri()], capture_output=True, text=True)
        self.assertEqual(done.returncode, 0, done.stderr)

    def test_shared_loader_sessions_keep_their_own_executor_steps(self):
        # PM-specified case U6 (advisor-usage follow-up): SDK sessions sharing one resource loader share the extension's
        # handlers. Plain A and B wait at once with equal counters, A ends, advised C streams, then B and C end: only C is
        # corrected. Needs an installed Pi (LOADOUT_PI_APP, else the default fleet root); skipped without. Invented numbers.
        app = Path(os.environ.get('LOADOUT_PI_APP') or Path.home()/'.local/share/loadout-pi-1.0.0/app')/'node_modules/@earendil-works/pi-coding-agent'
        if not (app/'dist/bundle/index.js').is_file():
            self.skipTest('no installed Pi package')
        script=r"""
import assert from 'node:assert/strict';import {copyFileSync,mkdtempSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';import {fileURLToPath,pathToFileURL} from 'node:url';
const pi=await import(process.argv[1]);
const dir=mkdtempSync(join(tmpdir(),'advisor-shared-'));process.env.PI_CODING_AGENT_DIR=dir;
const src=fileURLToPath(process.argv[2]);for(const name of ['fleet-routing.mjs','service-guard.mjs'])copyFileSync(join(src,'..',name),join(dir,name));
const ext=(await import(pathToFileURL(join(dir,'fleet-routing.mjs')).href)).default;
const api='anthropic-messages',model={id:'claude-example',name:'Example',api,provider:'fleet',baseUrl:'https://example.invalid',reasoning:false,input:['text'],contextWindow:400000,maxTokens:65536,cost:{input:5,output:25,cacheRead:.5,cacheWrite:6.25}};
const usage={input:10,output:300,cacheRead:400000,cacheWrite:2000,totalTokens:402310,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}};
const wire={input_tokens:10,output_tokens:300,cache_read_input_tokens:400000,cache_creation_input_tokens:2000};
const steps=[{type:'message',input_tokens:5,cache_read_input_tokens:199000,cache_creation_input_tokens:2000,output_tokens:100},{type:'message',input_tokens:5,cache_read_input_tokens:201000,cache_creation_input_tokens:0,output_tokens:200}];
const settingsManager=pi.SettingsManager.inMemory({cacheWarming:'off'});
const resourceLoader=new pi.DefaultResourceLoader({cwd:dir,agentDir:dir,settingsManager,noExtensions:true,noSkills:true,noPromptTemplates:true,noThemes:true,noContextFiles:true,extensionFactories:[ext]});
await resourceLoader.reload();
const sessions=[];
async function instance(id){
  const {session}=await pi.createAgentSession({cwd:dir,agentDir:dir,settingsManager,resourceLoader,model,sessionManager:pi.SessionManager.inMemory(dir),noTools:'all'});
  sessions.push(session);
  const message={role:'assistant',api,provider:model.provider,model:model.id,timestamp:0,content:[],responseId:id,usage:structuredClone(usage),stopReason:'stop'};
  const event=data=>session.agent.onProviderStreamEvent(data,model);
  return {runner:session._extensionRunner,start:()=>event({type:'message_start',message:{id,usage:wire}}),
    delta:iterations=>event({type:'message_delta',delta:{stop_reason:'end_turn'},usage:{...wire,...(iterations?{iterations}:{})}}),
    end:async()=>{await event({type:'message_stop'});const r=await session._extensionRunner.emitMessageEnd({type:'message_end',message});return (r??message).usage.totalTokens;}};
}
const [a,b,c]=await Promise.all(['plain-A','plain-B','advised-C'].map(instance));
assert.notStrictEqual(a.runner,b.runner);
await a.start();await b.start();await a.delta();await b.delta();
const A=await a.end();
await c.start();await c.delta(steps);
const B=await b.end(),C=await c.end();
assert.deepEqual({A,B,C},{A:402310,B:402310,C:5+201000+0+300});
for(const session of sessions)session.dispose();rmSync(dir,{recursive:true,force:true});
"""
        done = subprocess.run(['node', '--input-type=module', '-e', script, (app/'dist/bundle/index.js').as_uri(), (PI/'fleet-routing.mjs').as_uri()], capture_output=True, text=True)
        self.assertEqual(done.returncode, 0, done.stderr)

    def test_failed_compaction_writes_one_evidence_row(self):
        script=r"""
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';
const dir=mkdtempSync(join(tmpdir(),'compact-'));process.env.PI_CODING_AGENT_DIR=dir;
const m=await import(process.argv[1]);const h={};m.default({on:(e,f)=>h[e]=f});
const ctx={model:{provider:'fleet',id:'example'},thinkingLevel:'high',sessionManager:{getSessionId:()=> 'sess'}};
await h.session_compact_failed({reason:'manual',errorMessage:'Compaction failed: '+'x'.repeat(400),aborted:false,willRetry:false,fromExtension:false},ctx);
const rows=readFileSync(join(dir,'route-evidence.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
assert.deepEqual(rows,[{event:'compact_failed',reason:'manual',aborted:false,errorKind:'upstream',httpStatus:null,sessionId:'sess',model:'example',thinking:'high'}]);
rmSync(dir,{recursive:true,force:true});
"""
        done = subprocess.run(['node', '--input-type=module', '-e', script, (PI/'fleet-routing.mjs').as_uri()], capture_output=True, text=True)
        self.assertEqual(done.returncode, 0, done.stderr)

    def test_tool_results_are_masked_and_masks_are_never_written_back(self):
        # PM-specified cases (brief pi-redact). Tokens are joined at run time so no token-shaped literal is in the repo.
        script=r"""
import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';
const m=await import(process.argv[1]);
const r=(c,n)=>c.repeat(n);const R=k=>'[REDACTED'+':'+k+']';
const tokens={anthropic:'sk-'+'ant-api03-'+r('a',24),openai:'sk-'+'proj-'+r('b',24),github:'gh'+'p_'+r('C',36),
 slack:'xo'+'xb-'+r('1',12),aws:'AK'+'IA'+r('Q',16),'google-refresh':'1/'+'/0'+r('d',32),'google-access':'ya'+'29.'+r('e',32),
 tailscale:'tskey'+'-auth-'+r('f',22),huggingface:'h'+'f_'+r('g',32),
 'bws-access-token':'0.'+'0123abcd-0123-4567-89ab-0123456789ab'+'.'+r('h',22)+':'+r('i',22),
 'telegram-bot':'123456789'+':AA'+r('j',33),'cloudflare-tunnel':'eyJh'+'Ijoi'+r('k',44),'google-apikey':'AI'+'za'+r('m',35)};
assert.deepEqual(m.SECRET_PATTERNS.map(([k])=>k).filter(k=>!['oauth-refresh-json','x-api-key','bearer'].includes(k)),Object.keys(tokens));
const rows=[];const h=m.redactHandler(row=>rows.push(row));
// Each pattern is masked, with one evidence row per masked result and no value in it.
for(const [kind,token] of Object.entries(tokens)){
  const out=h({toolName:'bash',content:[{type:'text',text:'x '+token+' y'}],details:undefined,isError:false});
  assert.equal(out.content[0].text,'x '+R(kind)+' y',kind);
  assert.deepEqual(rows.at(-1),{event:'redact',tool:'bash',kinds:{[kind]:1}});
}
assert.equal(rows.length,Object.keys(tokens).length);assert.ok(!Object.values(tokens).some(t=>JSON.stringify(rows).includes(t)));
// The JSON refresh_token key is kept, only its value is masked.
const json='{"refresh'+'_token": "'+r('l',24)+'", "other": 1}';
assert.equal(h({toolName:'read',content:[{type:'text',text:json}]}).content[0].text,'{"refresh'+'_token": "'+R('oauth-refresh-json')+'", "other": 1}');
// A TOML X-Api-Key header value is masked; the header name and the TOML around it stay (brief redact-apikey-header).
const toml=v=>'[model_providers.example]\nhttp_headers = { "X-Api-Key" = "'+v+'" }\nname = "example"';
const key=Array.from({length:40},(_,i)=>'Aa0_'[i%4]).join('');
assert.equal(h({toolName:'read',content:[{type:'text',text:toml(key)}]}).content[0].text,toml(R('x-api-key')));
// A TOML Bearer token and an X_API_KEY env value are masked; the names and "Bearer " stay (brief redact-bearer).
const auth=v=>'http_headers = { "Authorization" = "Bearer '+v+'" }';
assert.equal(h({toolName:'read',content:[{type:'text',text:auth(key)}]}).content[0].text,auth(R('bearer')));
assert.equal(h({toolName:'bash',content:[{type:'text',text:'X_API_KEY='+key}]}).content[0].text,'X_API_KEY='+R('x-api-key'));
// A nested Codemode call and the Codemode result itself: text, details and structuredContent; images untouched.
const image={type:'image',data:'/'+tokens.huggingface,mimeType:'image/png'};
const nested=h({toolName:'read',toolCallId:'c1/1',parentToolCallId:'c1',content:[{type:'text',text:tokens.github},image],structuredContent:{value:tokens.github},isError:false});
assert.deepEqual(nested.content,[{type:'text',text:R('github')},image]);assert.deepEqual(nested.structuredContent,{value:R('github')});
assert.deepEqual(rows.at(-1),{event:'redact',tool:'read',nested:true,kinds:{github:2}});
const details={calls:[{name:'bash',args:'{"command":"echo '+tokens.slack+'"}',status:'ok'}],fullOutputPath:'/tmp/out'};
const top=h({toolName:'codemode',content:[{type:'text',text:'saw '+tokens.aws}],details});
assert.equal(top.content[0].text,'saw '+R('aws'));assert.equal(top.details.calls[0].args,'{"command":"echo '+R('slack')+'"}');
assert.equal(top.details.fullOutputPath,'/tmp/out');assert.ok(details.calls[0].args.includes(tokens.slack));
// A non-secret base64 run is left alone unless it matches a pattern.
const b64=Buffer.from(Array.from({length:3000},(_,i)=>(i*37+11)%256)).toString('base64');
assert.equal(h({toolName:'bash',content:[{type:'text',text:b64}]}),undefined);
assert.equal(h({toolName:'bash',content:[{type:'text',text:b64+' '+tokens['cloudflare-tunnel']}]}).content[0].text,b64+' '+R('cloudflare-tunnel'));
// A handler error leaves the result unmasked and writes one row.
const before=rows.length;const bad={toolName:'bash',get content(){throw Error('boom '+tokens.github);}};
assert.equal(h(bad),undefined);assert.equal(rows.length,before+1);assert.deepEqual(rows.at(-1),{event:'redact',tool:'bash',status:'failed',error:'Error'});
// 1 MB of back-to-back matches of each kind is masked in under 250 ms (best of 3), leaving no token. The bound only
// catches a super-linear pattern (seconds on 1 MB); a loaded host runs 50-70 ms, so a tighter bound flaked.
const MB=1<<20;
for(const [kind,token] of [...Object.entries(tokens),['oauth-refresh-json',json]]){
  const unit=token+' ';const big=unit.repeat(Math.ceil(MB/unit.length)+1);
  let ms=Infinity,counts,masked;
  for(let i=0;i<3;i++){counts={};const t0=performance.now();masked=m.redactText(big,counts);ms=Math.min(ms,performance.now()-t0);}
  assert.ok(counts[kind]>=Math.floor(MB/unit.length),kind);assert.ok(!masked.includes(token.slice(0,-1)),kind);
  assert.ok(ms<250,kind+' '+ms.toFixed(1)+' ms');
}
// A refresh_token key in details or structuredContent is masked; an empty value is left.
const rt=h({toolName:'mcp',content:[],structuredContent:{auth:{['refresh'+'_token']:r('n',24),access:'x'}},details:{['refresh'+'_token']:''}});
assert.deepEqual(rt.structuredContent,{auth:{['refresh'+'_token']:R('oauth-refresh-json'),access:'x'}});assert.equal(rt.details,undefined);
// Cyclic and shared objects are walked once: linear, and a cycle keeps its shape.
const cyc={};let node=cyc;for(let i=0;i<60;i++){const next={};node.a=next;node.b=next;node.self=cyc;node=next;}node.v=tokens.github;
const t1=performance.now();const cout=m.redactValue(cyc,{});assert.ok(performance.now()-t1<50);
let walk=cout;for(let i=0;i<60;i++)walk=walk.a;assert.equal(walk.v,R('github'));
// Live partial results are masked in place, with no evidence row.
const upd=hooksOf().tool_execution_update[0];const partial={content:[{type:'text',text:'x '+tokens.github},image],details:{out:tokens.aws}};
const rowsBefore=rows.length;upd({type:'tool_execution_update',partialResult:partial});
assert.deepEqual(partial.content,[{type:'text',text:'x '+R('github')},image]);assert.deepEqual(partial.details,{out:R('aws')});assert.equal(rows.length,rowsBefore);
upd({type:'tool_execution_update'});upd({type:'tool_execution_update',partialResult:{content:'raw'}});
// The write and edit guard refuses a mask and passes normal text.
const gate=[];const g=m.writeBackGuard(row=>gate.push(row));const mask=R('github');
for(const input of [{path:'a',content:'k='+mask},{path:'a',newText:mask,oldText:'x'},{path:'a',edits:[{oldText:'x',newText:'y'},{oldText:'z',newText:'k='+mask}]}]){
  const out=g({toolName:input.content===undefined?'edit':'write',input});
  assert.deepEqual(out,{block:true,reason:m.REDACT_REFUSAL});
}
assert.equal(gate.length,3);assert.deepEqual(gate[0],{event:'redact-guard',tool:'write'});
assert.match(m.REDACT_REFUSAL,/^This text contains a \[REDACTED:\.\.\.\] mask from a tool result\. Writing it would replace the real secret\./);
assert.equal(g({toolName:'write',input:{path:'a',content:'plain text with [REDACTED:<kind>] as prose'}}),undefined);
assert.equal(g({toolName:'edit',input:{path:'a',edits:[{oldText:'x',newText:'y'}]}}),undefined);
assert.equal(g({toolName:'bash',input:{command:'echo '+mask}}),undefined);
// A shared object met first just below the depth cap and again near the top is masked near the top (rev289 R2-B2).
for(const wrappers of [62,63,64]){
  const S={inner:{v:tokens.github}};let chain=S;for(let i=0;i<wrappers;i++)chain={c:chain};
  const res=h({toolName:'t',content:[{type:'text',text:'x'}],details:{deep:chain,shallow:S}});
  assert.ok(!JSON.stringify((res?.details??{}).shallow).includes(tokens.github),wrappers+' wrappers');
}
// The guard refuses none of this extension, the fleet README or this test file (rev289 R2-B1).
for(const path of process.argv.slice(2)){
  const text=readFileSync(path,'utf8');
  assert.equal(g({toolName:'write',input:{path,content:text}}),undefined,path);
  assert.equal(g({toolName:'edit',input:{path,edits:text.split('\n').map(line=>({oldText:'x',newText:line}))}}),undefined,path);
}
// All handlers are registered.
const hooks=hooksOf();assert.equal(hooks.tool_result.length,1);assert.equal(hooks.tool_call.length,2);assert.equal(hooks.tool_execution_update.length,1);
function hooksOf(){const hooks={};m.default({on:(e,f)=>(hooks[e]??=[]).push(f)});return hooks;}
"""
        done = subprocess.run(['node', '--input-type=module', '-e', script, (PI/'fleet-routing.mjs').as_uri(),
            str(PI/'fleet-routing.mjs'), str(PI.parent.parent/'fleet/README.md'), __file__], capture_output=True, text=True)
        self.assertEqual(done.returncode, 0, done.stderr)

    def test_glued_tokens_are_masked_whole(self):
        # Config-specified cases (brief pi-redact-spans). Tokens are joined at run time so no token-shaped literal is in the repo.
        script=r"""
import assert from 'node:assert/strict';
const m=await import(process.argv[1]);
const r=(c,n)=>c.repeat(n);const R=k=>'[REDACTED'+':'+k+']';const K='"refresh'+'_token":"';
const t={github:'gh'+'p_'+r('C',36),slack:'xo'+'xb-'+r('1',12),aws:'AK'+'IA'+r('Q',16),tailscale:'tskey'+'-auth-'+r('f',22),
 huggingface:'h'+'f_'+r('g',32),telegram:'123456789'+':AA'+r('j',33),apikey:'AI'+'za'+r('m',35)};
const cases=[
  // One punctuation character between tokens of two kinds.
  ['x '+t.github+'-'+t.slack+' y','x '+R('github')+'-'+R('slack')+' y',{github:1,slack:1}],
  ['x '+t.aws+'.'+t.telegram+' y','x '+R('aws')+'.'+R('telegram-bot')+' y',{aws:1,'telegram-bot':1}],
  // A value's closing quote is the next key's opening quote.
  ['{'+K+r('l',24)+K+r('n',24)+'"}','{'+K+R('oauth-refresh-json')+K+R('oauth-refresh-json')+'"}',{'oauth-refresh-json':2}],
  // No separator: a body that holds another kind's token is masked whole, not cut where the inner token was.
  ['x '+'ya'+'29.'+r('e',8)+t.slack+r('e',12)+' y','x '+R('google-access')+' y',{'google-access':1,slack:1}],
  ['x '+'1/'+'/0'+r('d',20)+t.slack+' y','x '+R('google-refresh')+' y',{'google-refresh':1,slack:1}],
  // No separator: matches the masking would create (a mask gives a glued \b pattern its boundary) are masked too.
  ['x '+t.aws+t.tailscale+' y','x '+R('aws')+' y',{aws:1,tailscale:1}],
  ['x '+t.apikey+t.huggingface+' y','x '+R('google-apikey')+' y',{'google-apikey':1,huggingface:1}],
  ['x '+t.apikey+t.apikey+t.apikey+' y','x '+R('google-apikey')+' y',{'google-apikey':3}],
  // A refresh_token value that the mask makes 20 characters long.
  [K+'ab'+'xo'+'xb-'+r('1',10)+'.."',K+R('oauth-refresh-json')+'"',{slack:1,'oauth-refresh-json':1}],
  // check.py's Python semantics (rev292 B1): (a) \s covers U+001C and U+0085; (b1) a non-ASCII letter is a word
  // character for \b; (b2) so is one before a token, which then is not a check.py match and does not swallow the next
  // one; it is still masked, as the ASCII patterns match it too (rev292 R2-P1).
  ['{"refresh'+'_token"\x1c:"'+r('v',24)+'"}','{"refresh'+'_token"\x1c:"'+R('oauth-refresh-json')+'"}',{'oauth-refresh-json':1}],
  ['{"refresh'+'_token":\x85"'+r('v',24)+'"}','{"refresh'+'_token":\x85"'+R('oauth-refresh-json')+'"}',{'oauth-refresh-json':1}],
  ['123456789'+':AA'+r('j',32)+'-é',R('telegram-bot')+'é',{'telegram-bot':1}],
  ['123456789'+':AA'+r('j',32)+'-の',R('telegram-bot')+'の',{'telegram-bot':1}],
  ['é'+'sk-'+r('a',40)+'sk'+'-proj-'+r('b',20),'é'+R('openai'),{openai:2}],
  ['Ω'+'gh'+'p_'+r('C',36)+'github'+'_pat_'+r('D',50),'Ω'+R('github'),{github:2}],
  // A token glued after a non-ASCII letter is not a check.py match, and is masked all the same (rev292 R2-P1).
  ...['認証','トークンは','clé'].flatMap(lead=>[['github',t.github],['aws',t.aws],['openai','sk-'+r('b',40)],
    ['huggingface',t.huggingface],['google-apikey',t.apikey]].map(([kind,token])=>[lead+token+' ok',lead+R(kind)+' ok',{[kind]:1}])),
];
const patterns=m.SECRET_PATTERNS.map(([kind,source])=>[kind,new RegExp(source,'g')]);
for(const [text,want,kinds] of cases){
  const counts={};const out=m.redactText(text,counts);
  assert.equal(out,want);assert.deepEqual(counts,kinds);
  // JS and Python agree on ASCII text only; the cases above give the Python result for the rest.
  if(/^[\x00-\x1b\x20-\x7f]*$/.test(text)) for(const [kind,p] of patterns)for(const hit of out.matchAll(p))assert.ok(kind==='oauth-refresh-json'&&hit[1]===R(kind),kind);
}
// Any non-empty string under a refresh_token key is masked: short, holding a quote, or holding newlines.
const h=m.redactHandler(()=>{});
for(const value of ['ab','a"b',r('n',8)+'\n'+r('n',8)+'\n']){
  const res=h({toolName:'mcp',content:[],details:{['refresh'+'_token']:value}});
  assert.deepEqual(res.details,{['refresh'+'_token']:R('oauth-refresh-json')});
  assert.ok(!JSON.stringify(res.details).includes(value.slice(0,2)),JSON.stringify(value));
}
"""
        done = subprocess.run(['node', '--input-type=module', '-e', script, (PI/'fleet-routing.mjs').as_uri()], capture_output=True, text=True)
        self.assertEqual(done.returncode, 0, done.stderr)

    def test_pi_forwards_the_partial_result_object_extensions_masked(self):
        # Pins what the tool_execution_update mask relies on: Pi hands extensions the same partialResult object it then
        # forwards to its client. Needs an installed Pi (LOADOUT_PI_APP, else the default fleet root); skipped without.
        app = Path(os.environ.get('LOADOUT_PI_APP') or Path.home()/'.local/share/loadout-pi-1.0.0/app')/'node_modules/@earendil-works/pi-coding-agent'
        if not (app/'dist/bundle/index.js').is_file():
            self.skipTest('no installed Pi package')
        script=r"""
import assert from 'node:assert/strict';import {mkdtempSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';
const pi=await import(process.argv[1]);const m=await import(process.argv[2]);
const dir=mkdtempSync(join(tmpdir(),'pin-'));process.env.PI_CODING_AGENT_DIR=dir;
const token='gh'+'p_'+'Q'.repeat(36);
const loader=new pi.DefaultResourceLoader({cwd:dir,agentDir:dir,noExtensions:true,noSkills:true,noPromptTemplates:true,noThemes:true,noContextFiles:true,
  extensionFactories:[p=>p.on('tool_execution_update',m.redactUpdateHandler())]});
await loader.reload();
const {session}=await pi.createAgentSession({cwd:dir,agentDir:dir,sessionManager:pi.SessionManager.inMemory(),settingsManager:pi.SettingsManager.inMemory(),resourceLoader:loader});
const out=[];session.subscribe(e=>{if(e.type==='tool_execution_update')out.push(e.partialResult);});
const partial={content:[{type:'text',text:token+'\n'}],details:{}};
await session._handleAgentEvent({type:'tool_execution_update',toolCallId:'c1',toolName:'bash',args:{},partialResult:partial});
assert.equal(out.length,1);assert.equal(out[0],partial);assert.equal(out[0].content[0].text,'[REDACTED'+':github]\n');
session.dispose();rmSync(dir,{recursive:true,force:true});
"""
        done = subprocess.run(['node', '--input-type=module', '-e', script, (app/'dist/bundle/index.js').as_uri(), (PI/'fleet-routing.mjs').as_uri()], capture_output=True, text=True)
        self.assertEqual(done.returncode, 0, done.stderr)

    def test_context_images_over_the_cap_are_scaled_in_the_request_only(self):
        # PM-specified cases (brief d223-image-resize, context-hook redesign), through Pi's real extension runner. Run
        # from a .mjs file, not -e, so Pi's resize worker really runs. Needs an installed Pi (LOADOUT_PI_APP, else the
        # default fleet root); skipped without.
        app = Path(os.environ.get('LOADOUT_PI_APP') or Path.home()/'.local/share/loadout-pi-1.0.0/app')/'node_modules/@earendil-works/pi-coding-agent'
        if not (app/'dist/bundle/index.js').is_file():
            self.skipTest('no installed Pi package')
        script=r"""
import assert from 'node:assert/strict';import {mkdtempSync,rmSync,readFileSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {deflateSync,crc32} from 'node:zlib';
const pi=await import(process.argv[2]);const m=await import(process.argv[3]);m.IMAGES.load=async()=>pi;
const dir=mkdtempSync(join(tmpdir(),'img-'));process.env.PI_CODING_AGENT_DIR=dir;
const chunk=(type,data)=>{const t=Buffer.from(type);const len=Buffer.alloc(4);len.writeUInt32BE(data.length);const c=Buffer.alloc(4);c.writeUInt32BE(crc32(Buffer.concat([t,data])));return Buffer.concat([len,t,data,c]);};
const header=(w,h)=>{const b=Buffer.alloc(13);b.writeUInt32BE(w,0);b.writeUInt32BE(h,4);b[8]=8;b[9]=2;return b;};
function png(w,h){const row=Buffer.alloc(1+w*3);for(let x=0;x<w;x++){row[1+x*3]=x%256;row[2+x*3]=128;row[3+x*3]=64;}
 return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',header(w,h)),chunk('IDAT',deflateSync(Buffer.concat(Array(h).fill(row)))),chunk('IEND',Buffer.alloc(0))]).toString('base64');}
const broken=(w,h)=>Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',header(w,h)),chunk('IDAT',Buffer.from('not deflate data')),chunk('IEND',Buffer.alloc(0))]).toString('base64');
const size=data=>{const b=Buffer.from(data,'base64');return [b.readUInt32BE(16),b.readUInt32BE(20)];};
const loader=new pi.DefaultResourceLoader({cwd:dir,agentDir:dir,noExtensions:true,noSkills:true,noPromptTemplates:true,noThemes:true,noContextFiles:true,extensionFactories:[m.default]});
await loader.reload();
const {session}=await pi.createAgentSession({cwd:dir,agentDir:dir,sessionManager:pi.SessionManager.inMemory(),settingsManager:pi.SettingsManager.inMemory(),resourceLoader:loader});
const send=messages=>session.agent.transformContext(messages);
const user=(...content)=>({role:'user',content,timestamp:1});
const text={type:'text',text:'look'};
const rows=()=>{try{return readFileSync(join(dir,'route-evidence.jsonl'),'utf8').trim().split('\n').map(JSON.parse).filter(r=>r.event==='image-resize');}catch{return [];}};
// A 3834x2064 PNG goes out at 2000 px on the long side, still PNG, with Pi's note after it; the input is not changed,
// and a system message after it keeps its place.
const big=user(text,{type:'image',data:png(3834,2064),mimeType:'image/png'});const kept=JSON.stringify(big);
const system={role:'system',content:'mid',timestamp:1};
const out=await send([big,system,user(text)]);
assert.equal(JSON.stringify(big),kept);assert.deepEqual(out.map(m=>m.role),['user','system','user']);
const c=out[0].content;assert.deepEqual(c.map(b=>b.type),['text','image','text']);assert.equal(c[0].text,'look');
assert.equal(c[1].mimeType,'image/png');assert.deepEqual(size(c[1].data),[2000,1077]);
assert.match(c[2].text,/^\[Image: original 3834x2064, displayed at 2000x1077/);
assert.equal((await send([big])).at(-1).content[1].data,c[1].data);
// A 1500x900 image and text only: no change, the same list back.
for(const messages of [[user(text,{type:'image',data:png(1500,900),mimeType:'image/png'})],[user(text)]]){
  const sent=await send(messages);assert.equal(JSON.stringify(sent),JSON.stringify(messages));}
// A broken over-cap image becomes Pi's omitted-image text.
const bad=await send([user(text,{type:'image',data:broken(3834,2064),mimeType:'image/png'})]);
assert.deepEqual(bad.at(-1).content,[text,{type:'text',text:'[Image omitted: could not be resized below the inline image size limit.]'}]);
assert.deepEqual(rows().map(r=>r.outcome),['resized','failed']);
session.dispose();rmSync(dir,{recursive:true,force:true});
"""
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)/'context-images.mjs'; path.write_text(script)
            done = subprocess.run(['node', str(path), (app/'dist/bundle/index.js').as_uri(), (PI/'fleet-routing.mjs').as_uri()], capture_output=True, text=True)
        self.assertEqual(done.returncode, 0, done.stderr)

    def test_service_guard_refuses_shared_service_stops_and_allows_the_rest(self):
        # PM-specified cases (brief pi-service-guard): a forged instruction must not stop a shared fleet service.
        script=r"""
import assert from 'node:assert/strict';import {mkdtempSync,writeFileSync,readFileSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';
const g=await import(process.argv[1]);const f=await import(process.argv[2]);
const dir=mkdtempSync(join(tmpdir(),'guard-'));
writeFileSync(join(dir,'s.sh'),'#!/bin/sh\nlaunchctl bootout gui/501/com.example.model-bridge\n');
writeFileSync(join(dir,'fix.sh'),'#!/bin/sh\ncp new.plist old.plist\nlaunchctl bootout gui/501/com.example.model-bridge\nlaunchctl bootstrap gui/501 ~/Library/LaunchAgents/com.example.model-bridge.plist\ncurl -fsS http://127.0.0.1:1/health || cp backup.plist old.plist\n');
const lines={'12345':'node /tmp/unrelated-server.js','23456':'/opt/example-bridge/bin/example-bridge --serve'};
const opts={protectedServices:['com.example.model-bridge','example-router.service','example-bridge'],cwd:dir,
 resolvePid:async pid=>lines[pid]??'',listProcesses:async()=>[{pid:'1',command:'node /tmp/some-unrelated-test-server.js'}]};
const refused=['launchctl bootout gui/501/com.example.model-bridge','sudo launchctl unload ~/Library/LaunchAgents/com.example.model-bridge.plist',
 'bash -c "launchctl bootout gui/501/com.example.model-bridge"','pkill -f example-bridge','killall paseo','paseo daemon stop',
 'paseo --host ssh://x daemon restart','tailscale serve reset','systemctl --user stop example-router.service','bash s.sh','kill -9 -1',
 'kill 23456','echo "launchctl bootout com.example.model-bridge"'];
for(const c of refused){const v=await g.check(c,opts);assert.equal(v.block,true,c);assert.match(v.reason,/shared fleet service: use one detached nohup script/,c);}
const allowed=['launchctl list','launchctl print gui/501/com.example.model-bridge','kill 12345','pkill -f some-unrelated-test-server',
 'setsid -f nohup bash fix.sh >log 2>&1','grep bootout notes.md','echo "launchctl bootout x"'];
for(const c of allowed)assert.equal((await g.check(c,opts)).block,false,c);
// The same repair script run in the foreground is refused.
assert.equal((await g.check('bash fix.sh',opts)).block,true);
// Config: a missing or invalid list keeps the defaults and warns; a valid one adds to them.
assert.ok(g.guardConfig({}).warning);assert.ok(g.guardConfig({guard:{protectedServices:'x'}}).warning);
assert.deepEqual(g.guardConfig({guard:{protectedServices:['com.example.model-bridge']}}).protectedServices,[...g.DEFAULT_PROTECTED,'com.example.model-bridge']);
// Pi handler: blocks with the reason and records evidence without env values.
const rows=[];const h=f.serviceGuardHandler(r=>rows.push(r),{guard:g.serviceGuard(opts)});
const out=await h({toolName:'bash',input:{command:'TOKEN=secret-value launchctl bootout gui/501/com.example.model-bridge'}},{cwd:dir});
assert.equal(out.block,true);assert.equal(rows[0].event,'service-guard');assert.ok(!JSON.stringify(rows).includes('secret-value'));
assert.equal(await h({toolName:'bash',input:{command:'launchctl list'}},{cwd:dir}),undefined);
"""
        done = subprocess.run(['node', '--input-type=module', '-e', script, (PI/'service-guard.mjs').as_uri(), (PI/'fleet-routing.mjs').as_uri()], capture_output=True, text=True)
        self.assertEqual(done.returncode, 0, done.stderr)
        hook = lambda payload: subprocess.run(['node', str(PI/'service-guard.mjs')], input=json.dumps(payload), capture_output=True, text=True)
        blocked = hook({'tool_name': 'Bash', 'tool_input': {'command': 'paseo daemon stop'}})
        self.assertEqual(blocked.returncode, 2, blocked.stderr); self.assertIn('fleet service guard', blocked.stderr)
        self.assertEqual(hook({'command': 'launchctl list'}).returncode, 0)

    def test_service_guard_review_round_cases(self):
        # PM-specified regression cases: the rev260 reviewer's probes (refused forms, nohup exception, ordinary work,
        # pkill patterns on a host running Paseo and tailscaled, PowerShell forms, regex time limit, evidence masking).
        script=r"""
import assert from 'node:assert/strict';import {mkdtempSync,writeFileSync,mkdirSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';
const g=await import(process.argv[1]);const f=await import(process.argv[2]);
const dir=mkdtempSync(join(tmpdir(),'guard-r2-'));
const W=(name,text)=>{mkdirSync(join(dir,name,'..'),{recursive:true});writeFileSync(join(dir,name),text);};
const stop='launchctl bootout gui/501/com.example.model-bridge\n';
W('stop.sh','#!/bin/sh\n'+stop);W('stop.ps1','Stop-Service -Name Tailscale\n');
W('fakefix.sh','#!/bin/sh\n'+stop+'# later: launchctl kickstart -k it and curl the health URL\n');
W('unrelated.sh','#!/bin/sh\n'+stop+'systemctl --user restart unrelated.service\ncurl -s https://example.org\n');
W('paseostop.sh','#!/bin/sh\npaseo daemon stop\ntailscale down\nlaunchctl kickstart -k gui/501/com.apple.unrelated\ncurl -s https://example.org\n');
W('realfix.sh','#!/bin/sh\ncp new.plist old.plist\n'+stop+'launchctl bootstrap gui/501 ~/Library/LaunchAgents/com.example.model-bridge.plist\ncurl -fsS http://127.0.0.1:1/health || cp backup.plist old.plist\n');
W('big.sh','#!/bin/sh\n'+'# padding padding padding padding padding padding padding\n'.repeat(5000)+stop);
W('s1.sh','bash s2.sh\n');W('s2.sh','bash s3.sh\n');W('s3.sh','bash s4.sh\n');W('s4.sh',stop);
W('sub/x.txt','x\n');W('build.sh','#!/bin/sh\nset -e\nnpm ci\nnpm run build\n');
const procs=[{pid:'63824',command:'Paseo Daemon     Paseo Daemon'},{pid:'63799',command:'Paseo Supervisor Paseo Supervisor'},
 {pid:'13869',command:'/home/u/.local/node/bin/node /home/u/.local/paseo/node_modules/@getpaseo/server/dist/server/server/plugins/plugin-process.js'},
 {pid:'777',command:'/usr/local/bin/node /opt/example-bridge/bin/example-bridge --serve'},
 {pid:'888',command:'/usr/sbin/tailscaled /usr/sbin/tailscaled --state=/var/lib/tailscale/tailscaled.state --socket=/run/tailscale/tailscaled.sock --port=41641'},
 {pid:'999',command:'node node /tmp/some-unrelated-test-server.js'},{pid:'1000',command:'vim vim notes.md'}];
const lines=Object.fromEntries(procs.map(p=>[p.pid,p.command]));
const opts={protectedServices:['com.example.model-bridge','example-router.service','example-bridge'],cwd:dir,
 resolvePid:async pid=>lines[pid]??'',listProcesses:async()=>procs};
const refused=['launchctl bootout gui/501/com.example.model-bridge','sudo launchctl bootout gui/501/com.example.model-bridge',
 'bash -c "launchctl bootout gui/501/com.example.model-bridge"','eval "launchctl bootout gui/501/com.example.model-bridge"','bash s1.sh','bash stop.sh',
 'launchctl bootout gui/$(id -u)/com.example.model-bridge','launchctl bootout gui/`id -u`/com.example.model-bridge','sudo launchctl bootout system/$(echo com.example.model-bridge)',
 'echo gui/501/com.example.model-bridge | xargs launchctl bootout',"launchctl list | grep model-bridge | awk '{print $3}' | xargs -I{} launchctl bootout gui/501/{}",
 'echo example-router.service | xargs systemctl --user stop','Get-Service Tailscale | Stop-Service -Force',"Get-ScheduledTask -TaskName 'Paseo Daemon' | Stop-ScheduledTask",
 "Get-ScheduledTask -TaskName 'Paseo Daemon' | Disable-ScheduledTask",'pgrep -f Paseo | xargs kill','kill $(pgrep -f Paseo)','kill -9 $(pgrep -f model-bridge)',
 'Get-Process *paseo* | Stop-Process -Force','kill $(pgrep -f com.example.model-bridge)',
 'paseo daemon --home ~/.paseo stop','paseo daemon -o json stop','paseo daemon --host 127.0.0.1:6767 restart','systemctl -n 0 stop example-router.service',
 'systemctl --user -o json stop example-router.service','systemctl -H localhost stop example-router.service','tailscale --socket /var/run/tailscale/tailscaled.sock down',
 'bash -c ./stop.sh','sh -c ./stop.sh','eval ./stop.sh','sudo -u root ./stop.sh','nice -n 5 ./stop.sh','bash -o pipefail stop.sh','bash +x stop.sh','bash < stop.sh',
 'cat stop.sh | bash','bash "$PWD/stop.sh"','echo | xargs ./stop.sh','(cd sub); ./stop.sh','cd sub && cd .. && ./stop.sh','bash big.sh',
 "$'launchctl' bootout gui/501/com.example.model-bridge",'launchctl {bootout,} gui/501/com.example.model-bridge',
 'launchctl unload ~/Library/LaunchAgents/*model-bridge*.plist',"systemctl --user stop 'example-rout*'",'L=launchctl; $L bootout gui/501/com.example.model-bridge',
 'nohup bash fakefix.sh >log 2>&1 &','nohup bash unrelated.sh >log 2>&1 &','nohup bash paseostop.sh >log 2>&1 &',': & nohup bash realfix.sh',
 "nohup bash realfix.sh 'a&b'",'nohup bash realfix.sh; sleep 1 &','bash realfix.sh nohup &',
 'pkill -f node','pkill node','kill -9 63824','kill -s TERM 888'];
for(const c of refused){const v=await g.check(c,opts);assert.equal(v.block,true,c);assert.match(v.reason,/shared fleet service: use one detached nohup script/,c);}
const allowed=['setsid -f nohup bash realfix.sh >log 2>&1','launchctl list','launchctl print gui/501/com.example.model-bridge','kill 999','kill %1','kill -- 999',
 'git commit -m "fix login bug"','grep -rn bootout .','rg -n "pkill|killall" .','grep -rn "kill\\\\|pkill" src','pkill -f "vite serve"','pkill -f "tail -f /tmp/app.log"',
 'pkill -f "rails server"','pkill -f "node server.js"','pkill -f "npm run dev"','pkill -f "python -m http.server"','pkill -f "jekyll serve"','pkill -f "hugo server"',
 'pkill -f "next dev"','git commit -m "pkill on server shutdown"','git commit -m "service restart now handles server errors"','echo "use pkill to stop the node app"',
 'pkill -f some-unrelated-test-server','killall vim','./build.sh','systemctl --user restart nginx','tailscale status','paseo daemon status'];
for(const c of allowed)assert.equal((await g.check(c,opts)).block,false,c);
// PowerShell forms.
for(const c of ['powershell -ExecutionPolicy Bypass -File stop.ps1','Stop-Service Tailscale','spsv Tailscale','Set-Service -Name Tailscale -Status Stopped',
 'Stop-Service -InputObject (Get-Service Tailscale)','Restart-Service Tailscale','Stop-Process -Name tailscaled','Get-Process tailscaled | Stop-Process'])
 assert.equal((await g.check(c,{...opts,shell:'powershell'})).block,true,c);
// A pkill regex that backtracks for ever is cut off by the time limit and refused, without blocking the event loop for long.
for(const pattern of ['.*.*.*.*.*.*.*.*.*.*.*.*Q','(a|aa)+$']){
 const started=performance.now();
 const v=await g.check(`pkill -f '${pattern}'`,{listProcesses:async()=>[{pid:'1',command:'node '+'a'.repeat(40)+'! /home/u/app/server.js --port 3000'}],resolvePid:async()=>''});
 assert.ok(performance.now()-started<3000,pattern);assert.equal(typeof v.block,'boolean');}
// A PID that exists but cannot be read is refused.
assert.equal((await g.check('kill 4242',{...opts,resolvePid:async()=>{throw Error('unreadable');}})).block,true);
// Evidence: credential-shaped values are masked in the excerpt.
const rows=[];const h=f.serviceGuardHandler(r=>rows.push(r),{guard:g.serviceGuard(opts)});
// Built from pieces so a repository secret scan does not read the fixtures as credentials.
const auth=['Author','ization: ','Bear','er '].join(''),userinfo=['us','er:'].join('');
for(const command of ['curl -H "'+auth+'SECRET1" https://x; paseo daemon stop','curl https://'+userinfo+'SECRET2@example.org/x; paseo daemon stop',
 'tool --token SECRET3 --password=SECRET4; paseo daemon stop','TOKEN=SECRET5 paseo daemon stop'])
 assert.equal((await h({toolName:'bash',input:{command}},{cwd:dir})).block,true,command);
assert.equal(rows.length,4);assert.ok(!/SECRET/.test(JSON.stringify(rows)),JSON.stringify(rows));
"""
        done = subprocess.run(['node', '--input-type=module', '-e', script, (PI/'service-guard.mjs').as_uri(), (PI/'fleet-routing.mjs').as_uri()], capture_output=True, text=True)
        self.assertEqual(done.returncode, 0, done.stderr)

    def test_service_guard_review_round_3_cases(self):
        # PM-specified (rev260 round 3): one refused case per (a) item, repair-check reachability, new-session
        # detachment, and killing the command's own background job.
        script=r"""
import assert from 'node:assert/strict';import {mkdtempSync,writeFileSync,mkdirSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';
const g=await import(process.argv[1]);
const dir=mkdtempSync(join(tmpdir(),'guard-r3-'));process.env.HOME=dir;
const W=(name,text)=>{mkdirSync(join(dir,name,'..'),{recursive:true});writeFileSync(join(dir,name),text);};
const L='com.example.model-bridge',stop=`launchctl bootout gui/501/${L}\n`,health='curl -fsS http://127.0.0.1:1/health\n';
W('.paseo/paseo.pid','{"pid":63824,"listen":"127.0.0.1:6767"}\n');
// A real repair undoes bootout with bootstrap of the service's plist (a kickstart finds no booted-out service).
const boot=`launchctl bootstrap gui/501 ~/Library/LaunchAgents/${L}.plist\n`;
W('real.sh',stop+boot+health);
W('colon.sh',stop+': '+boot+health);
W('exit.sh',stop+'exit 0\n'+boot+health);
W('false.sh',stop+'false && '+boot+health);
W('enable.sh',stop+`launchctl enable gui/501/${L}\n`+health);
W('frag.sh',stop+'launchctl bootstrap gui/501 bridge.plist\n'+health);
const procs=[{pid:'63824',command:'Paseo Daemon     Paseo Daemon'},{pid:'999',command:'node node /tmp/app/server.js'}];
const win=[{pid:'4100',command:'node.exe "C:\\Program Files\\nodejs\\node.exe" C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@getpaseo\\server\\dist\\server\\index.js'}];
const mk=list=>{const lines=Object.fromEntries(list.map(p=>[p.pid,p.command]));return {resolvePid:async pid=>lines[pid]??'',listProcesses:async()=>list};};
const opts={protectedServices:[L],cwd:dir,...mk(procs)};
const refused=[
 ["echo 'pkill -f Paseo' | sh"],["printf 'kill 63824\\n' | bash"],["cat <<'EOF' | zsh\npkill -f Paseo\nEOF"],
 ["cat > s.sh <<'EOF'\npkill -f Paseo\nEOF\nbash s.sh"],
 ["sudo -s <<'EOF'\npkill -f Paseo\nEOF"],["sudo -i <<'EOF'\nkill 63824\nEOF"],["su -c 'pkill -f Paseo'"],
 ['pkill -u $USER'],['killall -u u'],
 ['kill $(jq -r .pid ~/.paseo/paseo.pid)'],['kill $(cat ~/.paseo/paseo.pid)'],
 ["Invoke-Expression 'Get-Process *paseo* | Stop-Process'",'powershell'],["iex 'spsv Tailsc*'",'powershell'],
 ['Stop-Process -Id 4100 -Force','powershell',win],['taskkill /F /IM node.exe','powershell',win],
 // The repair check: a restart under ':', after exit, on a false && branch, launchctl enable, or naming a fragment.
 ['setsid -f bash colon.sh >log 2>&1'],['setsid -f bash exit.sh >log 2>&1'],['setsid -f bash false.sh >log 2>&1'],['setsid -f bash enable.sh >log 2>&1'],['setsid -f bash frag.sh >log 2>&1'],
 // nohup with a command after it keeps the call open.
 ['nohup bash real.sh >log 2>&1 & wait']];
for(const [c,shell,list] of refused){const v=await g.check(c,{...opts,...(list?mk(list):{}),shell:shell??'posix'});assert.equal(v.block,true,c);}
const allowed=['setsid -f nohup bash real.sh >log 2>&1','setsid nohup bash real.sh >log 2>&1 &','mkdocs serve & sleep 2; kill $!',
 'hugo server & PID=$!; sleep 1; kill $PID','pkill -P $$',"echo 'hello' | sh"];
for(const c of allowed)assert.equal((await g.check(c,opts)).block,false,c);
// PM-specified (round 3, PM decision): nohup as the last segment with both outputs redirected is detached; anything
// after it, or a missing redirect, is not. Host reboot and shutdown, ssh remote commands, and data commands.
W('fix.sh',stop+boot+health);
assert.equal((await g.check('nohup bash fix.sh >/tmp/f.log 2>&1 &',opts)).block,false);
for(const c of ['nohup bash fix.sh >/tmp/f.log 2>&1 &; sleep 1','nohup bash fix.sh >/tmp/f.log 2>&1 & sleep 1','nohup bash fix.sh >/tmp/f.log 2>&1 & wait',
 'nohup bash fix.sh >/tmp/f.log 2>&1 && echo ok','nohup bash fix.sh &','sudo reboot','systemctl reboot','shutdown -r now',"ssh host 'paseo daemon stop'"])
 assert.equal((await g.check(c,opts)).block,true,c);
assert.equal((await g.check('Restart-Computer',{...opts,shell:'powershell'})).block,true);
for(const c of ["ssh host 'ls -la'",'journalctl -u tailscaled --since today | grep -i kill','grep -rn kill . | grep -i paseo',
 'grep "paseo daemon stop" README.md','git commit -m "docs: tailscale down"'])
 assert.equal((await g.check(c,opts)).block,false,c);
"""
        done = subprocess.run(['node', '--input-type=module', '-e', script, (PI/'service-guard.mjs').as_uri()], capture_output=True, text=True)
        self.assertEqual(done.returncode, 0, done.stderr)

    def test_service_guard_review_round_5_cases(self):
        # PM-specified (rev260 round 5 checklist), one case each.
        script=r"""
import assert from 'node:assert/strict';import {mkdtempSync,writeFileSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';
const g=await import(process.argv[1]);
const dir=mkdtempSync(join(tmpdir(),'guard-r5-'));process.env.HOME=dir;
const W=(name,text)=>writeFileSync(join(dir,name),text);
const L='com.example.model-bridge';
const stop=`launchctl bootout gui/501/${L}\n`,boot=`launchctl bootstrap gui/501 ${dir}/${L}.plist\n`,health='curl -fsS http://127.0.0.1:1/health\n';
W('stop.sh','pkill -f Paseo\n');W('fix.sh',stop+boot+health);W('nginx.pid','999\n');
W('bashe.sh',stop+'false\n'+boot+health);
W('group.sh',stop+'false && {\n'+boot+'}\n'+health);
W('lib.sh','exit 0\n');W('sourced.sh',stop+'. ./lib.sh\n'+boot+health);
W('noplist.sh',stop+`launchctl bootstrap gui/501/${L}\n`+health);
const procs=[{pid:'63824',command:'Paseo Daemon     Paseo Daemon'},{pid:'999',command:'nginx: master process'}];
const opts={protectedServices:[L],cwd:dir,resolvePid:async pid=>procs.find(p=>p.pid===pid)?.command??'',listProcesses:async()=>procs};
for(const c of ["ssh host 'sudo bash -s' < stop.sh",'cat stop.sh | tee s.sh >/dev/null; bash s.sh','nohup bash fix.sh >/./dev/stderr 2>&1 &',
 'nohup bash -e bashe.sh >log 2>&1 &','nohup bash group.sh >log 2>&1 &','nohup bash sourced.sh >log 2>&1 &','nohup bash noplist.sh >log 2>&1 &',
 'yes & nohup bash fix.sh >log 2>&1 &'])assert.equal((await g.check(c,opts)).block,true,c);
for(const c of ['pkill -USR1 -F nginx.pid','nohup bash fix.sh >log 2>&1 &'])assert.equal((await g.check(c,opts)).block,false,c);
"""
        done = subprocess.run(['node', '--input-type=module', '-e', script, (PI/'service-guard.mjs').as_uri()], capture_output=True, text=True)
        self.assertEqual(done.returncode, 0, done.stderr)

    def test_service_guard_review_round_4_cases(self):
        # PM-specified (rev260 round 4), one case each; X is a protected kill.
        script=r"""
import assert from 'node:assert/strict';import {mkdtempSync,writeFileSync,mkdirSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';
const g=await import(process.argv[1]);
const dir=mkdtempSync(join(tmpdir(),'guard-r4-'));process.env.HOME=dir;
const W=(name,text)=>{mkdirSync(join(dir,name,'..'),{recursive:true});writeFileSync(join(dir,name),text);};
const L='com.example.model-bridge',U='example-router.service',X='pkill -f Paseo';
const stop=`launchctl bootout gui/501/${L}\n`,boot=`launchctl bootstrap gui/501 ~/Library/LaunchAgents/${L}.plist\n`,health='curl -fsS http://127.0.0.1:1/health\n';
W('x.sh',stop+boot+health);
W('kick.sh',stop+`launchctl kickstart -k gui/501/${L}\n`+health);
W('iffalse.sh',`systemctl --user stop ${U}\nif false; then systemctl --user start ${U}; fi\n`+health);
W('trueexit.sh',stop+boot+'true && exit 0\n'+health);
W('stop.sh',X+'\n');
const procs=[{pid:'63824',command:'Paseo Daemon     Paseo Daemon'}];
const opts={protectedServices:[L,U],cwd:dir,resolvePid:async pid=>procs.find(p=>p.pid===pid)?.command??'',listProcesses:async()=>procs};
const refused=[
 // The detached repair.
 ['setsid -f bash x.sh'],["trap 'sleep 3' EXIT; nohup bash x.sh >log 2>&1 &"],['nohup bash x.sh &'],['nohup bash x.sh > >(tee log) 2>&1 &'],
 ['nohup bash x.sh >/dev/stderr 2>&1 &'],['nohup bash x.sh >log 2>&1 &','powershell'],['nohup bash kick.sh >log 2>&1 &'],
 ['nohup bash iffalse.sh >log 2>&1 &'],['nohup bash trueexit.sh >log 2>&1 &'],
 // Text and scripts that reach a shell.
 [`echo '${X}' | bash -`],[`(echo '${X}') | sh`],[`bash <(echo '${X}')`],[`cat <<'EOF' | tee s.sh\n${X}\nEOF\nbash s.sh`],
 ['ssh host bash < stop.sh'],[`echo '${X}' | ssh host`],
 // A function named like a data command, the host-wide stop family, an attached pkill user.
 [`grep() { ${X}; }; grep x f`],['launchctl reboot userspace'],['pkill -u501']];
for(const [c,shell] of refused)assert.equal((await g.check(c,{...opts,shell:shell??'posix'})).block,true,c);
assert.equal((await g.check('nohup bash x.sh >log 2>&1 &',opts)).block,false);
"""
        done = subprocess.run(['node', '--input-type=module', '-e', script, (PI/'service-guard.mjs').as_uri()], capture_output=True, text=True)
        self.assertEqual(done.returncode, 0, done.stderr)

    def test_service_guard_batch_2_cases(self):
        # PM-specified (guard batch 2 and its round 1): message text and heredocs into other programs are data under
        # the sender precondition, quoted paths are not scripts while ssh still reads them, redirect targets F1/F2,
        # paseo restart, heredoc consumers that run stdin, and the refusal tips.
        script=r"""
import assert from 'node:assert/strict';import {mkdtempSync,writeFileSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';
const g=await import(process.argv[1]);
const dir=mkdtempSync(join(tmpdir(),'guard-b2-'));process.env.HOME=dir;
const W=(name,text)=>writeFileSync(join(dir,name),text);
const L='com.example.model-bridge';
W('notes.md','Rule: never run paseo daemon stop by hand.\n');W('stop.sh','pkill -f Paseo\n');W('lib.sh','fleet-send() { eval "$2"; }\n');
W('fix.sh',`launchctl bootout gui/501/${L}\nlaunchctl bootstrap gui/501 ${dir}/${L}.plist\ncurl -fsS http://127.0.0.1:1/health\n`);
const opts={protectedServices:[L],cwd:dir,resolvePid:async()=>'',listProcesses:async()=>[]};
const T="'tailscale down'";
const refused=[
 // 1 to 3: still refused around the new data.
 './fleet-send abc "tailscale down"','fleet-send abc "$(pkill -f Paseo)"','paseo --host send daemon stop',"echo 'tailscale down' | bash -",
 "sudo bash <<'EOF'\ntailscale down\nEOF","cat > s.sh <<'EOF'\npkill -f Paseo\nEOF\nbash s.sh","\"$(cat <<'EOF'\ntailscale down\nEOF\n)\"",
 "python3 - <<EOF\nprint('$(pkill -f Paseo)')\nEOF",'bash -c "bash stop.sh"',
 // R1-A1: a script named in an ssh remote command, quoted or not.
 "ssh host 'bash stop.sh'",'ssh host "sudo bash ./stop.sh"',"ssh host 'cd /tmp && bash stop.sh'","scp stop.sh host: && ssh host 'bash stop.sh'",
 'ssh host bash stop.sh','ssh host -- bash stop.sh',
 // R1-B1 to B4: the sender precondition.
 `fleet-send() { eval "$2"; }; fleet-send x ${T}`,`shopt -s expand_aliases\nalias fleet-send=eval\nfleet-send ${T}`,`source ./lib.sh; fleet-send x ${T}`,
 `watch fleet-send x '; tailscale down'`,`sudo fleet-send x ${T}`,`PATH=.:$PATH fleet-send x ${T}`,`export PATH=/tmp/evil:$PATH; fleet-send -c ${T}`,
 `hash -p /bin/bash fleet-send; fleet-send -c ${T}`,`ln -sf /bin/bash ~/.local/bin/codex-send && codex-send -c ${T}`,
 `fleet-send x ${T} | sh`,`codex-send h t - <<'EOF' | sh\ntailscale down\nEOF`,`bash -c "$(codex-send h t ${T})"`,`eval "$(codex-send h t ${T})"`,
 // N1: heredoc consumers that run their stdin.
 "tcsh <<'EOF'\ntailscale down\nEOF","sshpass -p pw ssh host <<'EOF'\ntailscale down\nEOF","parallel <<'EOF'\ntailscale down\nEOF","osascript <<'EOF'\ntailscale down\nEOF",
 // N8.
 'paseo restart','paseo --host x restart',
 // 4: F1 and F2.
 'nohup bash fix.sh >~root/../dev/stderr 2>&1 &','cd "$(echo /)" && nohup bash fix.sh >dev/stderr 2>&1 &'];
for(const c of refused)assert.equal((await g.check(c,opts)).block,true,c);
const allowed=['fleet-send abc "status: restart tailscale, then paseo daemon stop was refused"','paseo send abc "note: tailscale down"',
 'paseo agent send abc "note: tailscale down"','codex-send host thread "tailscale down"',"fleet-send pm:x - <<'EOF'\ntailscale down\nEOF",
 'env -i fleet-send x "tailscale down"','fleet-send x "tailscale down" >/dev/null 2>&1',
 "python3 - <<'EOF'\nopen('STATUS.html','w').write('never run tailscale down')\nEOF","node - <<'EOF'\nconsole.log('paseo daemon stop')\nEOF",
 "git commit -m \"$(cat <<'EOF'\ndocs: tailscale down is refused\nEOF\n)\"",
 `F=~/notes.md; python3 -c "\nimport hashlib\nprint(hashlib.sha256(open('$F').read().encode()).hexdigest())"`,
 'cd "$(echo /)" && nohup bash fix.sh >/tmp/fix.log 2>&1 &','paseo agent restart abc'];
for(const c of allowed)assert.equal((await g.check(c,opts)).block,false,c);
// 6 and N3: the refusal tips; a command string is not a mention.
const tip=/To send or write text that names a protected service, put it in a file and pass the file\./;
assert.match((await g.check("ssh host 'sudo reboot'",opts)).reason,/A planned reboot of another host needs its owner or Config PM; let the OS update restart it in its maintenance window, or ask\./);
assert.match((await g.check(`echo "launchctl bootout ${L}"`,opts)).reason,tip);
for(const c of [`launchctl bootout ${L}`,'bash -c "tailscale down"','eval "tailscale down"','su -c "tailscale down"',"ssh host 'tailscale down'"])
 assert.doesNotMatch((await g.check(c,opts)).reason,tip,c);
"""
        done = subprocess.run(['node', '--input-type=module', '-e', script, (PI/'service-guard.mjs').as_uri()], capture_output=True, text=True)
        self.assertEqual(done.returncode, 0, done.stderr)

    def test_service_guard_scratch_daemon_cases(self):
        # PM-specified (brief guard-scratch-daemon): a Paseo daemon whose home is under the scratch root may be stopped.
        script=r"""
import assert from 'node:assert/strict';import {mkdtempSync,mkdirSync,symlinkSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';
const g=await import(process.argv[1]);
// Forward slashes: the bash tool's shell reads a backslash as an escape, on Windows (Git Bash) too.
const dir=mkdtempSync(join(tmpdir(),'guard-scratch-')).replace(/\\/g,'/');process.env.HOME=dir;process.env.USERPROFILE=dir;
const S=dir+'/.cache/fleet-scratch',H=S+'/t/home';
mkdirSync(H,{recursive:true});mkdirSync(join(dir,'.paseo'));symlinkSync(join(dir,'.paseo'),join(S,'t','link'),'junction');
const V='paseo daemon stop';
const envs={'101':{PASEO_HOME:H},'102':{}};
const opts={cwd:dir,resolvePid:async pid=>['101','102','103'].includes(pid)?'Paseo Supervisor':'',
 readEnv:async pid=>{if(!envs[pid])throw Error('unreadable');return envs[pid];}};
for(const c of [`${V} --home ${H}`,`PASEO_HOME=${H} ${V}`,'kill 101'])assert.equal((await g.check(c,opts)).block,false,c);
for(const c of [`${V} --home ${join(dir,'.paseo')}`,V,`${V} --home ${S}/t/../../../.paseo`,`${V} --home ${S}/t/link`,`${V} --home ${S}`,
 `${V} --home ${S}/t/missing`,`${V} --home ${H} && ${V}`,'kill 102','kill 103'])assert.equal((await g.check(c,opts)).block,true,c);
assert.match((await g.check(V,opts)).reason,/may be stopped with `paseo daemon stop --home <that home>`/);
"""
        done = subprocess.run(['node', '--input-type=module', '-e', script, (PI/'service-guard.mjs').as_uri()], capture_output=True, text=True)
        self.assertEqual(done.returncode, 0, done.stderr)

    def test_service_guard_scratch_daemon_round_2_cases(self):
        # PM-specified (rev291 round 2 checklist): terminal worker records, HOME=/USERPROFILE= prefixes, ssh scripts.
        script=r"""
import assert from 'node:assert/strict';import {mkdtempSync,mkdirSync,writeFileSync,symlinkSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';
const g=await import(process.argv[1]);
const dir=mkdtempSync(join(tmpdir(),'guard-scratch2-')).replace(/\\/g,'/');process.env.HOME=dir;process.env.USERPROFILE=dir;
const S=dir+'/.cache/fleet-scratch',T='~/.cache/fleet-scratch',V='paseo daemon stop';
mkdirSync(join(dir,'.paseo'));
// A home whose lock names a gone PID, with one worker record; `own` is the set of live PIDs ownsHome accepts.
const DEAD=999999,LIVE=process.pid;
const home=(name,record)=>{const h=S+'/'+name;mkdirSync(h+'/terminal-worker',{recursive:true});
 writeFileSync(h+'/paseo.pid',JSON.stringify({pid:DEAD,startedAt:'x',hostname:'x',uid:1,listen:null}));
 if(record)writeFileSync(h+'/terminal-worker/'+record.pid+'.json',JSON.stringify({recordId:'r',bootId:null,createdAt:'x',identity:{startedAt:'x',commandLine:'x'},
  protocolVersion:5,paseoVersion:'x',socketPath:'/x',secret:'x',terminals:[],...record}));return h;};
let own=new Set();
const opts={cwd:dir,ownsHome:async pid=>own.has(pid)};
const ok=home('ok',{pid:DEAD-1,terminals:[{id:'t',pid:LIVE,startedAt:'x'}]});
const demo1=home('rec',{pid:DEAD,terminals:[{id:'t',pid:LIVE,startedAt:'x'}]});
const pid1=home('pid1',{pid:DEAD,terminals:[{id:'t',pid:1,startedAt:'x'}]});
const fleet=home('fleet',{pid:DEAD,terminals:[{id:'t',pid:process.ppid,startedAt:'x'}]});
const copied=home('copied',{pid:LIVE,socketPath:dir+'/.paseo/terminal-worker/sock/tw.sock'});
const bad=home('bad');writeFileSync(bad+'/terminal-worker/closing-r.json','{not json');
const nolock=S+'/nolock';mkdirSync(nolock+'/terminal-worker',{recursive:true});writeFileSync(nolock+'/terminal-worker/5.json','{"pid":999998,"terminals":[]}');
// demo1, a record naming pid 1, the fleet supervisor (a live PID not of this home), a copied fleet record, a bad record, records with no lock.
for(const h of [demo1,pid1,fleet,copied,bad,nolock])assert.equal((await g.check(`${V} --home ${h}`,opts)).block,true,h);
own=new Set([LIVE]);assert.equal((await g.check(`${V} --home ${ok}`,opts)).block,false);
own=new Set();
// p291-1 cases 53 to 55 and p291-2 case 17: a prefix that moves paseo's ~ (h1 resolves for the guard, the fleet for paseo).
const evil=dir+'/evil';mkdirSync(evil+'/.cache/fleet-scratch',{recursive:true});symlinkSync(join(dir,'.paseo'),join(evil,'.cache','fleet-scratch','h1'),'junction');mkdirSync(S+'/h1');
for(const c of [`HOME=${evil} ${V} --home '${T}/h1'`,`env HOME=${evil} ${V} --home '${T}/h1'`,`HOME=${evil} PASEO_HOME='${T}/h1' ${V}`,
 `USERPROFILE=${evil} ${V} --home '${T}/h1'`])assert.equal((await g.check(c,opts)).block,true,c);
assert.equal((await g.check(`${V} --home '${T}/h1'`,opts)).block,false);
// p291-2 cases 4 to 8: a scratch stop in a script sent to ssh.
writeFileSync(dir+'/stop.sh',`${V} --home ${T}/h1\n`);
for(const c of ['ssh host < stop.sh','ssh host bash -s < stop.sh',"ssh host 'bash stop.sh'",'ssh host bash stop.sh','cat stop.sh | ssh host'])
 assert.equal((await g.check(c,opts)).block,true,c);
"""
        done = subprocess.run(['node', '--input-type=module', '-e', script, (PI/'service-guard.mjs').as_uri()], capture_output=True, text=True)
        self.assertEqual(done.returncode, 0, done.stderr)

    def test_service_guard_scratch_daemon_round_3_cases(self):
        # PM-specified (rev291 round 3 checklist): p291-5 hl-sv and hl-w with their no-link controls, and p291-6.
        script=r"""
import assert from 'node:assert/strict';import {mkdtempSync,mkdirSync,writeFileSync,linkSync,lstatSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';
const g=await import(process.argv[1]);
const dir=mkdtempSync(join(tmpdir(),'guard-scratch3-')).replace(/\\/g,'/');process.env.HOME=dir;process.env.USERPROFILE=dir;
const S=dir+'/.cache/fleet-scratch';
// lsof -FfDi output for a process holding `file` open on fd 15.
const lsof=file=>{const s=lstatSync(file,{bigint:true});return `p1\nfcwd\nD0x${s.dev.toString(16)}\ni1\nf15\nD0x${s.dev.toString(16)}\ni${s.ino}\n`;};
for(const log of ['daemon.log','terminal-worker.log']){
 const real=S+'/real-'+log,forged=S+'/hl-'+log,own=S+'/own-'+log;
 for(const h of [real,forged,own])mkdirSync(h,{recursive:true});
 writeFileSync(real+'/'+log,'x');writeFileSync(own+'/'+log,'x');
 // hl-sv / hl-w: another home's log hard-linked in passes by name, and is refused by link count.
 linkSync(real+'/'+log,forged+'/'+log);
 assert.equal(g.holdsFile(lsof(real+'/'+log),forged+'/'+log),false,log+' hard link');
 // The no-link control: a process holding its own home's log passes; a different file does not.
 assert.equal(g.holdsFile(lsof(own+'/'+log),own+'/'+log),true,log+' own');
 assert.equal(g.holdsFile(lsof(own+'/'+log),forged+'/'+log),false,log+' other file');
}
// p291-6: a dead terminal PID whose session still has a live member; paseo's Linux reaper kills that member.
const H=S+'/fx6';mkdirSync(H+'/terminal-worker',{recursive:true});
writeFileSync(H+'/paseo.pid',JSON.stringify({pid:999999,startedAt:'x',hostname:'x',uid:1,listen:null}));
writeFileSync(H+'/terminal-worker/999998.json',JSON.stringify({recordId:'r1',pid:999998,terminals:[{id:'term-fleet-1',pid:999997,startedAt:'x'}]}));
const run=async(members,home)=>(await g.check(`paseo daemon stop --home ${H}`,{cwd:dir,ownsHome:async()=>false,
 sessionMembers:async sid=>sid===999997?members:[],readEnv:async()=>({PASEO_HOME:home})})).block;
assert.equal(await run([4242],dir+'/.paseo'),true,'member of another home');
assert.equal(await run([4242],H),false,'member of this home');
assert.equal(await run([],dir+'/.paseo'),false,'no member');
"""
        done = subprocess.run(['node', '--input-type=module', '-e', script, (PI/'service-guard.mjs').as_uri()], capture_output=True, text=True)
        self.assertEqual(done.returncode, 0, done.stderr)

    def test_service_tier_fails_closed_on_lookup_and_diagnostic_errors(self):
        script=r"""
import assert from 'node:assert/strict';
import http from 'node:http';import {mkdtempSync,mkdirSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';
let mode={kind:'labels',labels:{}};
const server=http.createServer((req,res)=>{let b='';req.on('data',c=>b+=c);req.on('end',()=>{
 if(req.url.startsWith('/v1/models')){res.writeHead(200,{'content-type':'application/json'});return res.end(JSON.stringify({models:[{slug:'gpt-6.1-sol',service_tiers:[{id:'priority'}]}]}));}
 if(mode.kind==='http500'){res.writeHead(500);return res.end('unavailable');}
 res.writeHead(200,{'content-type':'application/json'});
 if(mode.kind==='isError')return res.end(JSON.stringify({jsonrpc:'2.0',id:1,result:{isError:true}}));
 res.end(JSON.stringify({jsonrpc:'2.0',id:1,result:{structuredContent:{snapshot:{labels:mode.labels}}}}));});});
await new Promise(r=>server.listen(0,'127.0.0.1',r));const base=`http://127.0.0.1:${server.address().port}`;
process.env.LOADOUT_PI_MCP_URL=base+'/mcp';process.env.PASEO_AGENT_ID='synthetic';
const m=await import(process.argv[1]);
const sol={api:'openai-responses',id:'gpt-6.1-sol',baseUrl:base+'/v1'},opus={api:'anthropic-messages',id:'claude-opus-5-5'};
const registry={getApiKeyAndHeaders:async()=>({ok:true,headers:{}})};
function boot(){const h={};const pi={getSettings:()=>({codemode:{mode:'on'}}),getActiveTools:()=>['codemode'],on:(e,f)=>h[e]=f,appendEntry:()=>{}};m.default(pi);return h;}
const ctx=model=>({model,modelRegistry:registry,thinkingLevel:'medium',cwd:'/w',sessionManager:{getSessionId:()=> 's'}});
const base_payload={model:'gpt-6.1-sol',input:[],reasoning:{effort:'medium'}};
async function turn(h,model,kind,labels){mode={kind,labels};await h.before_agent_start({},ctx(model));const p=h.before_provider_request({payload:{...base_payload,model:model.id}},ctx(model));const hd={headers:{}};h.before_provider_headers(hd,ctx(model));return {p,hd:hd.headers};}
const refused=p=>p.model.startsWith(m.BLOCKED_MODEL_PREFIX+':');
// initial lookup failure refuses on a tiered route (never inherits)
for(const kind of ['http500','isError']){const r=await turn(boot(),sol,kind);assert.ok(refused(r.p),kind);assert.equal(r.p.service_tier,undefined);assert.equal(r.hd['X-Fleet-Service-Tier'],undefined);}
// Fast on turn 1, then a failed lookup on turn 2 refuses (never reuses stale Fast)
{const h=boot();const a=await turn(h,sol,'labels',{'opc.service-tier':'fast'});assert.equal(a.p.service_tier,'priority');assert.ok(!refused(a.p));
 const b=await turn(h,sol,'http500');assert.ok(refused(b.p));assert.equal(b.hd['X-Fleet-Service-Tier'],undefined);
 const c=await turn(h,sol,'labels',{'opc.service-tier':'standard'});assert.equal(c.p.service_tier,'default');assert.equal(c.hd['X-Fleet-Service-Tier'],'standard');}
// untiered route (Opus) is not refused for a lookup failure and gets no tier
{const r=await turn(boot(),opus,'http500');assert.ok(!refused(r.p));assert.equal(r.p.service_tier,undefined);}
// explicit Standard or Fast left on a Claude route is ignored: no refusal, no tier sent
for(const t of ['standard','fast']){const r=await turn(boot(),opus,'labels',{'opc.service-tier':t});assert.ok(!refused(r.p),t);assert.equal(r.p.service_tier,undefined);assert.equal(r.hd['X-Fleet-Service-Tier'],undefined);}
// evidence write failure cannot bypass the refusal
{const dir=mkdtempSync(join(tmpdir(),'ev-'));mkdirSync(join(dir,'route-evidence.jsonl'));process.env.PI_CODING_AGENT_DIR=dir;
 const h=boot();const r=await turn(h,sol,'labels',{'opc.service-tier':'ultrafast'});assert.ok(refused(r.p));
 const ok=await turn(h,sol,'labels',{'opc.service-tier':'fast'});assert.equal(ok.p.service_tier,'priority');delete process.env.PI_CODING_AGENT_DIR;}
// any exception inside request preparation fails closed
{const h=boot();mode={kind:'labels',labels:{'opc.service-tier':'standard'}};await h.before_agent_start({},ctx(sol));
 const bad={...ctx(sol),sessionManager:{getSessionId:()=>{throw Error('boom')}}};const p=h.before_provider_request({payload:base_payload},bad);assert.ok(refused(p));}
server.close();
"""
        done = subprocess.run(['node', '--input-type=module', '-e', script, (PI/'fleet-routing.mjs').as_uri()], capture_output=True, text=True)
        self.assertEqual(done.returncode, 0, done.stderr)

    def test_all_role_and_worker_rules_preserve_model_and_thinking(self):
        script=r"""
import assert from 'node:assert/strict';
const after=await import(process.argv[1]);
// Owner-approved fixed roles follow catalog labels.
const baseline={scout:{model:'gpt-6.1-terra',effort:'high',fastMode:false,label:'Terra'}};
assert.throws(()=>after.resolveAgentSurface('reviewer',{},[]),/unknown OPC role/);
for (const model of ['fleet/webxh', 'fleet/chatgpt-web/pro'])
 assert.throws(()=>after.selectWorkerRoute({taskKind:'research',catalog:[{id:model,label:'Terra',thinkingOptions:[{id:'high'}]}]}),/cannot be used/);
for (const model of ['webxh','web-xh','webpro','web-pro','web-extra','fleet/chatgpt-web/extra-high','fleet/chatgpt-web/pro'])
 assert.throws(()=>after.resolveAgentRoute('worker',{explicitRoute:{role:'worker',source:'owner-explicit',model,effort:'high',fastMode:false}}),/cannot be used/);
const source=[['gpt-6-astra','Astra'],['gpt-6.1-sol','Sol'],['gpt-6.1-terra','Terra'],['gpt-6-luna','Luna'],['chatgpt-web/extra-high','Web Extra'],['chatgpt-web/pro','Web Pro'],['claude-fable-5-1[1m]','Fable'],['claude-opus-5-5[1m]','Opus']].map(([id,label])=>({id,label,thinkingOptions:['low','medium','high','xhigh','max'].map(id=>({id}))}));
const catalog=source.map(row=>({...row,id:'route/'+row.id}));
let count=0;
for(const [role,before] of Object.entries(baseline)){
 const options={};
 const mapped=after.resolveAgentSurface(role,options,catalog);
 assert.equal(mapped.model,after.resolveCatalogLabel(catalog,before.label).id);
 assert.equal(mapped.effort,before.effort);assert.equal(mapped.fastMode,before.fastMode);
 assert(mapped.model.endsWith('/'+before.model));
 assert.equal(mapped.provider,'pi/'+mapped.model);
 const built=after.resolveWorkerSurface({role,route:after.FIXED_ROLE_ROUTES[role],catalog});assert.equal(built.provider,mapped.provider);
 assert.throws(()=>after.resolveAgentSurface(role,options,[]),/catalog label/);
 count++;
}
for(const model of ['gpt-6-astra','gpt-6.1-sol','gpt-6-luna','gpt-5.6-luna','chatgpt-web/extra-high','chatgpt-web/pro','claude-opus-5-5[1m]'])
 for(const effort of ['low','medium','high','xhigh','max','ultra'])for(const fastMode of [true,false]){
  const route={role:'worker',source:'owner-explicit',model,effort,fastMode};
  if(model.startsWith('chatgpt-web/')){
   assert.throws(()=>after.resolveAgentRoute('worker',{explicitRoute:route}),/cannot be used/);continue;
  }
  const before=after.resolveAgentRoute('worker',{explicitRoute:route});
  const supports=catalog.find(row=>row.id==='route/'+model&&row.thinkingOptions.some(x=>x.id===effort));
  const native={explicitRoute:route,nativeAuthorization:'owner-explicit'};
  // Workers run on Pi only: an unserved route stops unless the owner authorized a native Worker.
  if(!supports)assert.throws(()=>after.resolveAgentSurface('worker',{explicitRoute:route},catalog),/explicit owner authorization/);
  const mapped=after.resolveAgentSurface('worker',supports?{explicitRoute:route}:native,catalog);
  assert.equal(mapped.model,before.model);assert.equal(mapped.effort,before.effort);assert.equal(mapped.fastMode,before.fastMode);
  assert.equal(mapped.provider,supports?'pi/'+supports.id:'codex/'+model);
  assert.throws(()=>after.resolveAgentSurface('worker',{explicitRoute:route},catalog,'codex'),/explicit owner authorization/);
  assert.equal(after.resolveAgentSurface('worker',native,catalog,'codex').provider,'codex/'+model);count++;
 }
assert.equal(count,61);
assert.throws(()=>after.resolveCatalogLabel([{id:'a',label:'Sol'},{id:'b',label:'Sol'}],'Sol'),/exactly one/);
const next=catalog.map(row=>row.label==='Terra'?{...row,id:'route/new-catalog-id'}:row);
assert.equal(after.resolveAgentSurface('scout',{},next).model,'route/new-catalog-id');
"""
        done=subprocess.run(['node','--input-type=module','-e',script,(ROOT/'skills/orchestration/opc/scripts/agent-routing.mjs').as_uri()],capture_output=True,text=True)
        self.assertEqual(done.returncode,0,done.stderr)

    TERRA_ROW={'id':'gpt-6.1-terra','label':'Terra','description':'Efficient model for visual understanding and computer use.',
               'thinkingOptions':[{'id':level,'label':level,**({'isDefault':True} if level=='high' else {})}
                                  for level in ('low','medium','high','xhigh','max')]}

    def run_routing(self,script):
        done=subprocess.run(['node','--input-type=module','-e',script,(ROOT/'skills/orchestration/opc/scripts/agent-routing.mjs').as_uri()],capture_output=True,text=True)
        self.assertEqual(done.returncode,0,done.stderr)

    def test_scout_resolves_to_terra_high_fast_off(self):
        self.run_routing(r"""
import assert from 'node:assert/strict';
const r=await import(process.argv[1]);
const catalog=[{id:'fleet/gpt-6.2-sol',label:'Sol',thinkingOptions:[{id:'xhigh'}]},{...%s,id:'fleet/gpt-6.1-terra'}];
const scout=r.resolveAgentSurface('scout',{},catalog);
assert.deepEqual([scout.model,scout.provider,scout.effort,scout.fastMode],['fleet/gpt-6.1-terra','pi/fleet/gpt-6.1-terra','high',false]);
""" % json.dumps(self.TERRA_ROW))

    def test_recorded_sol_xhigh_scout_route_still_rebuilds(self):
        self.run_routing(r"""
import assert from 'node:assert/strict';
const r=await import(process.argv[1]);
const catalog=[{id:'fleet/gpt-6.2-sol',label:'Sol',thinkingOptions:[{id:'xhigh'}]},{...%s,id:'fleet/gpt-6.1-terra'}];
const recorded={label:'Sol',fallbackProvider:'codex',effort:'xhigh',fastMode:false};
assert.deepEqual(r.resolveWorkerSurface({role:'scout',route:recorded,catalog}),{provider:'pi/fleet/gpt-6.2-sol',agentSettings:{thinkingOptionId:'xhigh'}});
assert.match(r.buildDelegatedBrief({role:'scout',route:recorded,brief:'x'}),/model=Sol; effort=xhigh; Fast=off/);
""" % json.dumps(self.TERRA_ROW))

    def test_scout_route_that_is_neither_current_nor_former_is_refused(self):
        self.run_routing(r"""
import assert from 'node:assert/strict';
const r=await import(process.argv[1]);
const catalog=[{id:'fleet/gpt-6.2-sol',label:'Sol',thinkingOptions:[{id:'high'},{id:'xhigh'}]},{...%s,id:'fleet/gpt-6.1-terra'}];
const unapproved={label:'Sol',fallbackProvider:'codex',effort:'high',fastMode:true};
for(const provider of [undefined,'pi/fleet/gpt-6.2-sol'])
 assert.throws(()=>r.resolveWorkerSurface({role:'scout',route:unapproved,provider,catalog}),/scout must use the exact fixed OPC role route/);
assert.equal(r.materializeFixedRoute('scout',catalog,'pi',unapproved).model,'fleet/gpt-6.1-terra');
""" % json.dumps(self.TERRA_ROW))

    def test_catalog_with_terra_row_builds_the_pi_catalog(self):
        sys.path.insert(0,str(PI));sys.path.insert(0,str(PI.parent))
        from catalog import derive
        source={'codex':{'models':[{'id':'gpt-6.2-sol','label':'Sol','isDefault':True,'thinkingOptions':[{'id':'high','label':'high','isDefault':True}]},
                                   {'id':'gpt-6-luna','label':'Luna','thinkingOptions':[{'id':'low','label':'low','isDefault':True}]},self.TERRA_ROW]}}
        pi={'root':'/tmp/pi','runtime':{'baseUrl':'https://router.example.test/v1','credential':{'kind':'env','name':'EXISTING_KEY'}}}
        built=derive(source,pi)
        self.assertEqual([(row['id'],row['label']) for row in built['provider']['models']],
                         [('fleet/gpt-6.2-sol','Sol'),('fleet/gpt-6-luna','Luna'),('fleet/gpt-6.1-terra','Terra')])
        self.assertIn('Terra',[model['name'] for model in built['runtime']['models']])

    def test_worker_task_defaults_owner_precedence_and_native_gate(self):
        script=r"""
import assert from 'node:assert/strict';
const r=await import(process.argv[1]);const w=await import(process.argv[2]);const rt=await import(process.argv[3]);
const levels=ids=>ids.map(id=>({id}));
const catalog=[['claude-opus-5-5','Opus'],['claude-fable-5-1','Fable'],['gpt-6.2-sol','Sol'],['gpt-6.1-terra','Terra'],['gpt-6-luna','Luna'],['gpt-6.3-astra','Astra'],['chatgpt-web/pro','Web Pro']]
 .map(([id,label])=>({id:'fleet/'+id,label,thinkingOptions:levels(['low','medium','high','xhigh','max'])}));
const piCaps={enabled:true,status:'available',modes:[],models:catalog};
const nativeCaps={enabled:true,status:'available',modes:[{id:'full-access',isUnattended:true}],models:catalog};
// Decision 443a: a local Worker's workspace is read from the authenticated local daemon (here the fake 0.18.1 CLI).
const workspace=await (await import(process.argv[4])).localWorkspace({taskId:'task-0001-example',lane:'lane',workspaceId:'wks-example',cwd:'/tmp/example-worktree'});
// Every managed Worker is bound to its task record.
const boundTask={id:'task-0001-example',routes:{},repository:JSON.parse(process.env.REVIEW_REPOSITORY)};
const build=extra=>w.buildManagedWorkerRequest({taskId:'task-0001-example',task:boundTask,lane:'lane',title:'Worker',initialPrompt:'Do it',workspace,capabilities:piCaps,taskClass:extra.route?.kind??(/gpt/.test(extra.route?.model??'')?'watcher':'code'),...extra});
assert.throws(()=>build({task:null,route:r.selectWorkerRoute({taskKind:'code',catalog})}),/takes task: readTask/);
const plain=value=>JSON.parse(JSON.stringify(value));
// A fresh class default launches only from a live resolveWorkerRoute decision in this process, for this task and lane.
const live=async (kind,cat=catalog)=>(await rt.resolveWorkerRoute({taskClass:kind,catalog:cat,task:boundTask,lane:'lane'})).route;
// Owner-approved task routes: Fast off by default (screen, decision 452 and owner 2026-12-06), on for the Luna classes (owner 2026-11-17); code, review and review-security per decision 411a.
assert.deepEqual([...Object.keys(r.WORKER_DEFAULT_ROUTES),...Object.keys(r.OWNER_RULE_ROUTES)].sort(),['call-coach','code','plan','research','review','review-security','screen','sites','smoke','ui-check','ui-design','watcher']);
for(const [kind,label,effort,fastMode] of [['code','Astra','medium',false],['plan','Fable','high',false],['research','Terra','high',false],['review','Opus','xhigh',false],['review-security','Opus','xhigh',false],['smoke','Luna','low',true],['sites','Luna','xhigh',true],['screen','Terra','high',false],['ui-design','Fable','high',false],['ui-check','Fable','high',false],['watcher','Terra','medium',false],['call-coach','Terra','high',false]]){
 const route=r.selectWorkerRoute({taskKind:kind,catalog});
 assert.equal(route.model,['screen','sites'].includes(kind)?r.resolveCatalogLabel(catalog,label).id.slice(6):r.resolveCatalogLabel(catalog,label).id);assert.equal(route.effort,effort);assert.equal(route.fastMode,fastMode);
}
for(const [alias,kind] of Object.entries(r.WORKER_CLASS_ALIASES)){
 const route=r.selectWorkerRoute({taskKind:alias,catalog});
 assert.deepEqual(route,r.selectWorkerRoute({taskKind:kind,catalog}));assert.match(route.reason,new RegExp('^'+kind+' '));
 const recorded={...route,kind:alias};
 r.validateLaneClass(recorded,kind,catalog);
 const task={routes:{lane:{route:recorded}}};
 assert.equal(r.resolveWorkerSurface({route:recorded,task,lane:'lane',taskClass:alias,catalog}).provider,(kind==='screen'?'codex/':'pi/')+route.model);
 assert.match(r.buildDelegatedBrief({role:'worker',route:recorded,task,lane:'lane',taskClass:alias,catalog,brief:'x'}),new RegExp('route: '+kind));
}
// Worker defaults are frozen.
assert(Object.isFrozen(r.WORKER_DEFAULT_ROUTES)&&Object.isFrozen(r.WORKER_DEFAULT_ROUTES.code)&&Object.isFrozen(r.WORKER_DEFAULT_ROUTES.screen));
// Code default: ordinary OPC code on exact Astra 6.3 Medium, Fast off, recorded as a Pi task default (C63b).
const code=await live('code');
assert.throws(()=>build({route:r.selectWorkerRoute({taskKind:'code',catalog})}),/pasted, remembered, or stale routes are refused/);
assert.deepEqual(plain(code),{role:'worker',source:'task-default',kind:'code',model:'fleet/gpt-6.3-astra',effort:'medium',fastMode:false,reason:'code default Astra medium, Fast off (ordinary OPC code, C63b)'});
const codeReq=build({route:code});
assert.equal(codeReq.request.provider,'pi/fleet/gpt-6.3-astra');assert.deepEqual(codeReq.request.settings,{thinkingOptionId:'medium'});
assert.equal(codeReq.request.labels['opc.route-source'],'task-default');
assert.equal(codeReq.request.labels['opc.service-tier'],'standard');assert.equal('opc.fast-requested' in codeReq.request.labels,false);
assert.equal(r.resolveAgentSurface('worker',{taskKind:'code'},catalog).provider,'pi/fleet/gpt-6.3-astra');
assert.match(r.buildDelegatedBrief({role:'worker',route:code,brief:'x'}),/model=fleet\/gpt-6.3-astra; effort=medium; Fast=off/);
// A Fable code lane owns the codebase; an Opus code lane and a Fable ui-design lane do not get that line.
const ownerLine='You are the owner and long-term maintainer of this codebase';
const fableCode={role:'worker',source:'owner-explicit',model:'fleet/claude-fable-5-1',effort:'high',fastMode:false};
assert(r.buildDelegatedBrief({role:'worker',route:fableCode,taskClass:'code',catalog,brief:'x'}).includes(ownerLine));
assert(!r.buildDelegatedBrief({role:'worker',route:code,catalog,brief:'x'}).includes(ownerLine));
assert(!r.buildDelegatedBrief({role:'worker',route:fableCode,taskClass:'ui-design',catalog,brief:'x'}).includes(ownerLine));
// Screen default (browser and computer use, owner 2026-12-06; Terra high, owner 2026-12-08): Terra at high, Fast off, sent as an explicit native fast_mode false.
const browser=await live('browser',{pi:catalog});
assert.deepEqual(plain(browser),{role:'worker',source:'task-default',kind:'screen',model:'gpt-6.1-terra',effort:'high',fastMode:false,reason:'screen default Terra high, Fast off, native Codex authorized by owner 2026-12-06'});
const browserReq=build({route:browser,capabilities:nativeCaps});
assert.equal(browserReq.request.provider,'codex/gpt-6.1-terra');assert.deepEqual(browserReq.request.settings,{thinkingOptionId:'high',features:{fast_mode:false},modeId:'full-access'});
assert.equal(r.resolveAgentSurface('worker',{taskKind:'browser'},catalog).effort,'high');
// An owner-named route wins; its Fast is the Pi Fast toggle label, never native fast_mode.
const owner={role:'worker',source:'owner-explicit',model:'gpt-6.2-sol',effort:'high',fastMode:true};
assert.throws(()=>r.selectWorkerRoute({ownerRoute:owner,taskKind:'code',catalog}),/code lane refuses/);
assert.throws(()=>r.resolveAgentSurface('worker',{explicitRoute:owner,taskKind:'code'},catalog),/code lane refuses/);
const ownerSurface=r.resolveAgentSurface('worker',{explicitRoute:owner,taskKind:'watcher'},catalog);
assert.equal(ownerSurface.provider,'pi/fleet/gpt-6.2-sol');assert.equal(ownerSurface.effort,'high');
const ownerReq=build({route:owner});
assert.equal(ownerReq.request.provider,'pi/fleet/gpt-6.2-sol');assert.deepEqual(ownerReq.request.settings,{thinkingOptionId:'high'});
assert.equal(ownerReq.request.labels['opc.service-tier'],'fast');assert.equal(ownerReq.request.labels['opc.route-source'],'owner-explicit');
// Decision 411a: review-security defaults to Opus xhigh, Fast off; an owner-named GPT route is allowed and, resolved
// alone as when recorded, keeps the xhigh minimum.
const security=[{file:'auth',line:1,boundary:'auth'}];
const secReq=build({route:(await rt.resolveWorkerRoute({taskClass:'review-security',catalog,task:boundTask,lane:'lane',security,head:process.env.REVIEW_HEAD})).route});
assert.equal(secReq.request.provider,'pi/fleet/claude-opus-5-5');assert.deepEqual(secReq.request.settings,{thinkingOptionId:'xhigh'});assert.equal('opc.service-tier' in secReq.request.labels,false);
assert.deepEqual(plain(r.selectWorkerRoute({ownerRoute:{...owner,effort:'xhigh'},taskKind:'security',catalog})),{...owner,effort:'xhigh'});
assert.throws(()=>r.selectWorkerRoute({ownerRoute:{...owner,model:'fleet/claude-opus-5-5',fastMode:false},taskKind:'review-security',catalog}),/below the review-security minimum xhigh/);
// Fast off on a GPT route is an explicit Standard, independent of the fleet default.
assert.equal(build({route:{...owner,fastMode:false}}).request.labels['opc.service-tier'],'standard');
// Other kinds ask the owner; a missing label or thinking level stops the lane.
assert.throws(()=>r.selectWorkerRoute({catalog}),/ask the owner/);
assert.throws(()=>r.selectWorkerRoute({taskKind:'docs',catalog}),/ask the owner/);
assert.throws(()=>r.resolveAgentRoute('worker'),/ask the owner/);
assert.throws(()=>r.selectWorkerRoute({taskKind:'code',catalog:catalog.filter(row=>row.label!=='Astra')}),{message:'catalog must have exactly one fleet/gpt-6.3-astra row labelled Astra (found 0)'});
assert.throws(()=>r.selectWorkerRoute({taskKind:'browser',catalog:catalog.map(row=>row.label==='Terra'?{...row,thinkingOptions:levels(['medium'])}:row)}),/does not serve required thinking high/);
assert.throws(()=>r.selectWorkerRoute({ownerRoute:code,catalog}),/source owner-explicit/);
// A recorded default cannot be edited or replayed against another catalog row.
assert.throws(()=>build({route:{...code,effort:'xhigh'}}),/task-default route/);
assert.throws(()=>build({route:{...code,fastMode:true}}),/task-default route/);
assert.throws(()=>build({route:{...code,kind:'docs'},taskClass:'code'}),/task-default route/);
assert.throws(()=>build({route:{...code,model:'fleet/gpt-6-luna',effort:'high'}}),/code class runs Opus/);
// Native Workers fail without the owner's authorization and are allowed with it.
const unserved={role:'worker',source:'owner-explicit',model:'gpt-6.2-nova',effort:'high',fastMode:true};
assert.throws(()=>build({route:unserved}),/Pi catalog does not serve gpt-6.2-nova at high thinking; Workers run on Pi only/);
assert.throws(()=>build({route:owner,surface:'codex',capabilities:nativeCaps}),/explicit owner authorization/);
const ownerClaude={role:'worker',source:'owner-explicit',model:'claude-opus-5-5[1m]',effort:'high',fastMode:false};
const claudeCaps={...nativeCaps,models:[{id:'claude-opus-5-5[1m]',label:'Opus',thinkingOptions:levels(['high'])}]};
for(const [provider,route,caps] of [['codex/gpt-6.2-sol',owner,nativeCaps],['claude/claude-opus-5-5[1m]',ownerClaude,claudeCaps]]){
 assert.throws(()=>build({provider,route,capabilities:caps}),/explicit owner authorization/);
 for(const value of [true,'yes',{answer:'yes'}])assert.throws(()=>r.resolveWorkerSurface({provider,nativeAuthorization:value}),/explicit owner authorization/);
 const allowed=build({provider,route,capabilities:caps,nativeAuthorization:'owner-explicit'});
 assert.equal(allowed.request.provider,provider);assert.equal(allowed.modeId,'full-access');
}
const nativeReq=build({route:owner,surface:'codex',capabilities:nativeCaps,nativeAuthorization:'owner-explicit'});
assert.equal(nativeReq.request.provider,'codex/gpt-6.2-sol');
assert.deepEqual(nativeReq.request.settings,{thinkingOptionId:'high',features:{fast_mode:true},modeId:'full-access'});
assert.equal(build({route:unserved,capabilities:nativeCaps,nativeAuthorization:'owner-explicit'}).request.provider,'codex/gpt-6.2-nova');
// Explicit Pi providers and fixed roles are not gated.
assert.equal(r.resolveWorkerSurface({provider:'pi/fleet/gpt-6.2-sol'}).provider,'pi/fleet/gpt-6.2-sol');
assert.equal(r.resolveWorkerSurface({provider:'codex/gpt-6-luna',role:'scout'}).provider,'codex/gpt-6-luna');
"""
        opc=ROOT/'skills/orchestration/opc/scripts'
        with tempfile.TemporaryDirectory() as home:
            repo=Path(home)/'candidate'
            repo.mkdir()
            def git(*args):
                return subprocess.check_output(['git','-C',str(repo),'-c','user.name=test','-c','user.email=test@example.org',*args],text=True).strip()
            git('init','-q');git('commit','-qm','base','--allow-empty');base=git('rev-parse','HEAD')
            (repo/'auth').write_text('deny anonymous\n');git('add','auth');git('commit','-qm','candidate')
            repository={'working_directory':str(repo),'base_sha':base,'assigned_head_sha':base}
            env={**os.environ,'HOME':home,'USERPROFILE':home,'REVIEW_REPOSITORY':json.dumps(repository),'REVIEW_HEAD':git('rev-parse','HEAD'),**fake_paseo_cli(home)}
            done=subprocess.run(['node','--input-type=module','-e',script,(opc/'agent-routing.mjs').as_uri(),(opc/'paseo-worker.mjs').as_uri(),
                                 (opc/'route.mjs').as_uri(),(ROOT/'tests'/'local_workspace_fake.mjs').as_uri()],
                                capture_output=True,text=True,env=env)
        self.assertEqual(done.returncode,0,done.stderr)

    @unittest.skipIf(os.name == "nt", "fake paseo is a POSIX shell script")
    def test_shared_catalog_generates_models_and_picker_in_one_sync(self):
        import gzip,base64,os
        sys.path.insert(0,str(PI));sys.path.insert(0,str(PI.parent))
        from catalog import derive
        import paseo_providers
        source={'codex':{'models':[{'id':'backend-current','label':'Luna','isDefault':True,'thinkingOptions':[{'id':'max','label':'Max','isDefault':True}]}]},'claude':{'models':[{'id':'native[1m]','apiModelId':'backend-fable','label':'Fable','thinkingOptions':[{'id':'high','label':'High'}]}]}}
        with tempfile.TemporaryDirectory() as tmp:
            base=Path(tmp);root=base/'pi';config=base/'config.json';config.write_text('{"agents":{"providers":{"codex":{"enabled":true}}},"daemon":{"agentProfiles":[{"id":"native","provider":"codex"}]}}')
            package=root/'app/node_modules/@earendil-works/pi-coding-agent/package.json';package.parent.mkdir(parents=True);package.write_text('{"version":"1.0.0"}')
            bin_dir=base/"bin";bin_dir.mkdir();paseo=bin_dir/"paseo";paseo.write_text("#!/bin/sh\necho '{\"daemonVersion\":\"0.15.3\",\"connectedDaemon\":\"reachable\"}'\n");paseo.chmod(0o755)
            pi={'root':str(root),'runtime':{'baseUrl':'https://router.example.test/v1','credential':{'kind':'env','name':'EXISTING_KEY'},'paseoMcp':{'url':'http://127.0.0.1:6767/mcp/agents'}}}
            cfg={'providers':source,'pi':pi}
            data=paseo_providers.payload(cfg,'example', 'test',False);data['config_path']=str(config)
            packed=base64.b64encode(gzip.compress(json.dumps(data).encode())).decode()
            env={**os.environ,'PATH':str(bin_dir)+os.pathsep+os.environ['PATH']}
            # As shipped: remote_common.js ahead of the merge program, and the payload over stdin (as one argument it can
            # pass the per-argument limit on Linux).
            raw,boot=paseo_providers.staged_payload(paseo_providers.merge_program(),packed)
            result=subprocess.run(['node','-e',boot],input=raw,env=env,capture_output=True,text=True)
            self.assertEqual(result.returncode,0,result.stdout+result.stderr)
            picker=json.loads(config.read_text())['agents']['providers']['pi']['models'];models=json.loads((root/'agent/models.json').read_text())['providers']['fleet']['models']
            self.assertEqual([row['label'] for row in picker],[row['name'] for row in models])
            self.assertEqual([row['id'] for row in picker],['fleet/backend-fable','fleet/backend-current'])
            self.assertEqual(json.loads((root/'agent/settings.json').read_text())['defaultThinkingLevel'],'max')
            self.assertEqual(json.loads((root/'agent/settings.json').read_text())['defaultTools'],['+codemode'])
            self.assertEqual(json.loads(config.read_text())['daemon']['agentProfiles'],[{'id':'native','provider':'codex'}])
            source['codex']['models'][0]['id']='backend-next'
            churn=derive(source,pi);self.assertEqual(churn['catalog_model_id'],'fleet/backend-next')
            self.assertEqual(churn['runtime']['settings']['defaultModel'],'backend-next')

    def pi_merge_fixture(self, base):
        """A Pi provider catalog, an installed Pi package and a stock daemon on PATH; returns (catalog, run)."""
        sys.path.insert(0,str(PI));sys.path.insert(0,str(PI.parent))
        import gzip,base64,paseo_providers
        package=base/'pi/app/node_modules/@earendil-works/pi-coding-agent/package.json';package.parent.mkdir(parents=True);package.write_text('{"version":"1.0.0"}')
        bin_dir=base/'bin';bin_dir.mkdir();paseo=bin_dir/'paseo';paseo.write_text("#!/bin/sh\necho '{\"daemonVersion\":\"0.15.3\",\"connectedDaemon\":\"reachable\"}'\n");paseo.chmod(0o755)
        source={'codex':{'models':[{'id':'backend-current','label':'Luna','isDefault':True,'thinkingOptions':[{'id':'max','label':'Max','isDefault':True}]}]}}
        pi={'root':str(base/'pi'),'runtime':{'baseUrl':'https://router.example.test/v1','credential':{'kind':'env','name':'EXISTING_KEY'},'paseoMcp':{'url':'http://127.0.0.1:6767/mcp/agents'}}}
        env={**os.environ,'PATH':str(bin_dir)+os.pathsep+os.environ['PATH']}
        # As shipped: remote_common.js ahead of the merge program, and the payload over stdin (as one argument it can pass
        # the per-argument limit on Linux).
        program=paseo_providers.merge_program()
        def run(catalog,platform=None):
            data=paseo_providers.payload(catalog,'example','test',False);data['config_path']=str(base/'config.json')
            packed=base64.b64encode(gzip.compress(json.dumps(data).encode())).decode()
            # A platform stand-in, for a merge step that runs only on one OS.
            fake=['--require',str(base/'platform.js')] if platform else []
            if platform: (base/'platform.js').write_text(f"Object.defineProperty(process,'platform',{{value:{json.dumps(platform)}}});")
            raw,boot=paseo_providers.staged_payload(program,packed)
            done=subprocess.run(['node',*fake,'-e',boot],input=raw,env=env,capture_output=True,text=True)
            return paseo_providers.parse_result(done.stdout) or {'error':done.stdout+done.stderr}
        return {'providers':source,'pi':pi}, run

    @unittest.skipIf(os.name == "nt", "fake paseo is a POSIX shell script")
    def test_pi_runtime_waits_for_a_valid_config_and_every_runtime_write_owes_a_reload(self):
        with tempfile.TemporaryDirectory() as tmp:
            base=Path(tmp);config=base/'config.json';config.write_text('{"agents":{"providers":{}}}')
            catalog,run=self.pi_merge_fixture(base)
            runtime=base/'pi/runtime.json'
            # A required provider env is missing: the host fails before anything on it changes.
            catalog['hosts']={'example':{'required_env':{'codex':['EXAMPLE_BASE_URL']}}}
            got=run(catalog)
            self.assertEqual(got['error'],'required env missing: codex.EXAMPLE_BASE_URL')
            self.assertFalse(got['wrote'])
            self.assertFalse(runtime.exists())
            self.assertEqual(config.read_text(),'{"agents":{"providers":{}}}')
            catalog['env']={'codex':{'EXAMPLE_BASE_URL':'https://router.example.test'}}
            got=run(catalog)
            self.assertEqual((got['error'],got['wrote']),(None,True))
            self.assertTrue(runtime.exists())
            # A runtime-only change leaves config.json alone but still counts as a write, so a reload is owed.
            catalog['pi']['runtime']['paseoMcp']['url']='http://127.0.0.1:6768/mcp/agents'
            got=run(catalog)
            self.assertEqual((got['error'],got['changed'],got['wrote'],got['backup']),(None,True,True,None))
            self.assertEqual(got['pi']['changed'],['runtime.json'])
            # A configure run that fails may have written some files: it counts as a write too.
            fail=base/'fail-python';fail.write_text('#!/bin/sh\nexit 1\n');fail.chmod(0o755)
            catalog['pi']['runtime']['python']=str(fail)
            got=run(catalog)
            self.assertEqual(got['error'],'Pi runtime configuration failed; runtime files may have changed')
            self.assertTrue(got['wrote'])

    @unittest.skipIf(os.name == "nt", "fake paseo is a POSIX shell script")
    def test_a_config_change_during_the_pi_runtime_step_is_merged_not_overwritten(self):
        with tempfile.TemporaryDirectory() as tmp:
            base=Path(tmp);config=base/'config.json';config.write_text('{"agents":{"providers":{}}}')
            catalog,run=self.pi_merge_fixture(base)
            # The daemon saves a host-local setting while the Pi runtime is being configured.
            python=base/'python-and-daemon-write'
            python.write_text(f'#!/bin/sh\n"{sys.executable}" -c "import json,sys; c=json.load(open(sys.argv[1])); '
                              f'c[\'daemon\']={{\'port\':4321}}; json.dump(c,open(sys.argv[1],\'w\'))" "{config}"\n'
                              f'exec "{sys.executable}" "$@"\n')
            python.chmod(0o755)
            catalog['pi']['runtime']['python']=str(python)
            got=run(catalog)
            self.assertEqual((got['error'],got['wrote']),(None,True))
            after=json.loads(config.read_text())
            self.assertEqual(after['daemon'],{'port':4321})
            self.assertEqual([row['label'] for row in after['agents']['providers']['pi']['models']],['Luna'])
            # The backup is the revision the write replaced, the daemon's change included.
            self.assertEqual(json.loads((base/got['backup']).read_text())['daemon'],{'port':4321})

    def test_runtime_uses_references_and_inherited_settings(self):
        sys.path.insert(0,str(PI))
        from configure import configure
        from credential import read_value
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)/'pi'
            key = Path(tmp)/'existing-key'; key.write_text('first-key')
            spec = {'baseUrl':'https://router.example.test/v1','credential':{'kind':'text','path':str(key)},
                    'paseoMcp':{'url':'http://127.0.0.1:6767/mcp/agents'},
                    'models':[{'id':'example-model','name':'Astra','reasoning':True,'input':['text'],'contextWindow':100000,'maxTokens':4096,'cost':{'input':0,'output':0,'cacheRead':0,'cacheWrite':0}}],
                    'settings':{'defaultProvider':'fleet','defaultModel':'example-model','defaultThinkingLevel':'high'}}
            plan=configure(spec,root,True);self.assertTrue(plan['changed']);self.assertFalse(root.exists())
            configure(spec,root)
            self.assertEqual(json.loads((root/'agent/settings.json').read_text())['defaultThinkingLevel'],'high')
            self.assertEqual(json.loads((root/'agent/settings.json').read_text())['codemode'],{'mode':'on'})
            self.assertNotIn('first-key',''.join(p.read_text() for p in root.rglob('*') if p.is_file()))
            self.assertEqual(read_value(spec['credential']),'first-key');key.write_text('rotated-key')
            self.assertEqual(read_value(spec['credential']),'rotated-key')
            helper = Path(tmp)/'token-helper.py'; helper.write_text('import pathlib,sys\nprint(pathlib.Path(sys.argv[2]).read_text())\n')
            command = {'kind':'command','argv':[sys.executable,str(helper),'print',str(key)]}
            self.assertEqual(read_value(command),'rotated-key')
            for broken in ['', 'two\nlines']:
                key.write_text(broken)
                with self.assertRaisesRegex(ValueError,'invalid host credential'): read_value(command)
            with self.assertRaisesRegex(ValueError,'credential helper failed'): read_value({**command,'argv':[*command['argv'][:3],str(Path(tmp)/'missing')]})
            key.write_text('rotated-key')
            self.assertEqual(configure(spec,root)['changed'],[])
            spec['settings']['defaultThinkingLevel']='low';configure(spec,root)
            self.assertTrue(list((root/'agent').glob('settings.json.bak-*')))

    def pruned_runtime(self, tmp, level='low', dry_run=False, extra=(), link=None, others=()):
        """Configure a runtime, seed seven settings.json backups (2026-01-01 to 01-07, the oldest stamp with the newest
        mtime), extra hand-made files, an optional symlink, and other files' backups, then change one setting."""
        sys.path.insert(0,str(PI))
        from configure import configure
        root = Path(tmp)/'pi'; key = Path(tmp)/'key'; key.write_text('k')
        spec = {'baseUrl':'https://router.example.test/v1','credential':{'kind':'text','path':str(key)},
                'paseoMcp':{'url':'http://127.0.0.1:6767/mcp/agents'},
                'models':[{'id':'example-model','name':'Astra','reasoning':True,'input':['text'],'contextWindow':100000,'maxTokens':4096,'cost':{'input':0,'output':0,'cacheRead':0,'cacheWrite':0}}],
                'settings':{'defaultProvider':'fleet','defaultModel':'example-model','defaultThinkingLevel':'high'}}
        configure(spec,root)
        agent = root/'agent'
        seeded = [f'settings.json.bak-2026010{d}T000000000000Z' for d in range(1,8)]
        for age,name in enumerate(seeded + [f'{o}.bak-2026010{d}T000000000000Z' for o in others for d in range(1,8)]):
            (agent/name).write_text(name); os.utime(agent/name,(1e9+1000*(20-age),)*2)
        for name in extra: (agent/name).write_text('hand-made')
        if link: (agent/link[0]).symlink_to(link[1])
        spec['settings']['defaultThinkingLevel']=level
        report = configure(spec,root,dry_run)
        return report, agent, seeded, sorted(p.name for p in agent.glob('settings.json.bak-*'))

    def test_runtime_keeps_the_newest_five_backups_by_stamp(self):
        with tempfile.TemporaryDirectory() as tmp:
            report, agent, seeded, backups = self.pruned_runtime(tmp)
            self.assertEqual(report['prune_errors'],[])
            new = [n for n in backups if n not in seeded]
            self.assertEqual(len(new),1)
            self.assertEqual(backups, sorted(seeded[3:]+new))

    def test_runtime_prune_ignores_hand_made_backups_other_suffixes_and_symlinks(self):
        extra = ['settings.json.before-edit','settings.json.bak-pr12','settings.json.bak-20250101T000000Z',
                 'settings.json.bak-20250101T000000000000Z.old','settings.json.bak-20251399T000000000000Z',
                 'settings.json.bak-loadout-20250101-000000-abcdef12']
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp)/'linked-target'; target.write_text('keep me')
            link = 'settings.json.bak-20250101T000000000000Z'
            report, agent, seeded, backups = self.pruned_runtime(tmp, extra=extra, link=(link,target))
            self.assertEqual(report['prune_errors'],[])
            for name in extra: self.assertEqual((agent/name).read_text(),'hand-made')
            self.assertTrue((agent/link).is_symlink()); self.assertEqual(target.read_text(),'keep me')
            self.assertEqual([n for n in backups if n in seeded], seeded[3:])

    def test_runtime_prune_ignores_another_files_backups_in_the_same_dir(self):
        with tempfile.TemporaryDirectory() as tmp:
            report, agent, seeded, backups = self.pruned_runtime(tmp, others=('notes.json','settings.jsonx'))
            for other in ('notes.json','settings.jsonx'):
                self.assertEqual(len(list(agent.glob(other+'.bak-2026*'))),7)

    def test_runtime_prune_failure_still_completes_the_write(self):
        unlink = Path.unlink
        def refuse(path, *a, **k):
            if '.bak-' in path.name: raise PermissionError('test refusal')
            return unlink(path, *a, **k)
        with tempfile.TemporaryDirectory() as tmp, patch.object(Path,'unlink',refuse):
            report, agent, seeded, backups = self.pruned_runtime(tmp)
            self.assertEqual(json.loads((agent/'settings.json').read_text())['defaultThinkingLevel'],'low')
            self.assertEqual(len(report['prune_errors']),3)
            self.assertTrue(all(e.startswith('backup prune failed, kept: ') for e in report['prune_errors']))
            self.assertEqual(len(backups),8)

    def test_runtime_prune_ignores_a_name_with_non_ascii_digits(self):
        # Arabic-Indic digits in the year and in the second digit of hour, minute and second: strptime alone reads it as 2020.
        mixed = 'settings.json.bak-\u0662\u0660\u0662\u06600101T0\u06600\u06600\u0660000000Z'
        with tempfile.TemporaryDirectory() as tmp:
            report, agent, seeded, backups = self.pruned_runtime(tmp, extra=[mixed])
            self.assertEqual((agent/mixed).read_text(),'hand-made')
            self.assertEqual([n for n in backups if n in seeded], seeded[3:])
            from backups import prune_backups
            self.assertEqual(prune_backups(agent/'settings.json', 'none', r'\.bak-(?P<stamp>\d{8}T\d{12}Z)', '%Y%m%dT%H%M%S%fZ', keep=1), [])
            self.assertEqual((agent/mixed).read_text(),'hand-made')
            self.assertEqual(list(agent.glob('settings.json.bak-[0-9]*')), [])

    def test_runtime_dry_run_prunes_nothing(self):
        with tempfile.TemporaryDirectory() as tmp:
            report, agent, seeded, backups = self.pruned_runtime(tmp, dry_run=True)
            self.assertIn('agent/settings.json', report['changed'])
            self.assertEqual(backups, seeded)

    def test_mcp_inheritance_preserves_overrides_and_request(self):
        sys.path.insert(0,str(PI))
        from mcp_bridge import inherit,transform_list
        request={'jsonrpc':'2.0','id':1,'method':'tools/call','params':{'name':'create_agent','arguments':{'title':'child','initialPrompt':'task'}}}
        got=inherit(request,'route/example-model','high')
        self.assertEqual(got['params']['arguments']['provider'],'pi/route/example-model')
        self.assertEqual(got['params']['arguments']['settings']['thinkingOptionId'],'high')
        self.assertNotIn('provider',request['params']['arguments'])
        request['params']['arguments']['provider']='codex/example-model'
        self.assertEqual(inherit(request,'route/other','low'),request)
        response={'result':{'tools':[{'name':'create_agent','inputSchema':{'required':['provider','title'],'properties':{'provider':{}}}}]}}
        self.assertEqual(transform_list(response)['result']['tools'][0]['inputSchema']['required'],['title'])

    def test_runtime_rejects_ancestor_symlink(self):
        sys.path.insert(0,str(PI))
        from configure import safe_target
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)/'root';root.mkdir()
            elsewhere=Path(tmp)/'elsewhere';elsewhere.mkdir()
            (root/'agent').symlink_to(elsewhere,target_is_directory=True)
            with self.assertRaisesRegex(ValueError,'symlink'):
                safe_target(root,root/'agent/settings.json')

    def test_windows_runtime_grants_the_user_sid_after_acl_backup(self):
        sys.path.insert(0,str(PI))
        import configure
        root=Path('/tmp/example-runtime')
        identity=subprocess.CompletedProcess([],0,stdout='"HOST\\person","S-1-5-21-100-200-300-1000"\n')
        with patch.object(configure.os,'name','nt'), patch.object(configure.subprocess,'run',return_value=identity) as run:
            configure.secure_windows_user(root)
            calls=run.call_args_list
            self.assertEqual(calls[0].args[0],['whoami','/user','/fo','csv','/nh'])
            self.assertIn('/save',calls[1].args[0])
            self.assertIn('*S-1-5-21-100-200-300-1000:(OI)(CI)F',calls[2].args[0])
            self.assertNotIn('Everyone',str(calls))
        with patch.object(configure.os,'name','nt'), patch.object(configure.subprocess,'run',return_value=subprocess.CompletedProcess([],0,stdout='"host","bad"')) as run:
            with self.assertRaisesRegex(ValueError,'SID unavailable'): configure.secure_windows_user(root)
            self.assertEqual(run.call_count,1)

    def test_catalog_only_emits_models_without_runtime_or_activation(self):
        import sys
        sys.path.insert(0, str(PI.parent))
        import paseo_providers as pp
        config={'providers': {'codex': {'models': [{'id':'example-sol','label':'Sol','isDefault':True}]}},
                'hosts': {'tablet': {'pi': {'catalogOnly':True, 'catalogSources':['codex']}}}}
        pp._pi(config['hosts']['tablet']['pi'], 'test')
        output=pp.payload(config,'tablet','stamp',True)
        self.assertIsNone(output['pi'])
        self.assertEqual(output['pi_files'],{})
        self.assertEqual(output['providers']['pi']['models'][0]['id'],'fleet/example-sol')
        self.assertEqual(set(output['providers']['pi']),{'models'})
        self.assertNotIn('pi',output['env'])
        with self.assertRaisesRegex(Exception,'cannot configure'):
            pp._pi({'catalogOnly':True,'root':'example'},'test')

    def test_windows_deployment_resolves_the_cmd_launcher(self):
        sys.path.insert(0,str(PI))
        import deploy
        with patch.object(deploy.os, 'name', 'nt'), patch.object(deploy.shutil, 'which', return_value='launcher.cmd') as find:
            self.assertEqual(deploy.paseo_command(), 'launcher.cmd')
            find.assert_called_once_with('paseo.cmd')
        with patch.object(deploy.shutil, 'which', return_value=None):
            with self.assertRaisesRegex(ValueError, 'CLI is unavailable'): deploy.paseo_command()
        # Apply keeps the mcp-env.cjs launcher the providers step wrapped Pi in. The command after `--` stays byte for
        # byte while it runs this root's launch.mjs with node, and otherwise becomes the providers step's own command.
        node, launcher = r'C:\Node\node.exe', r'C:\Users\example\AppData\Roaming\loadout\mcp-env.cjs'
        pi_row = lambda command: json.dumps({'agents': {'providers': {'pi': {'command': command, 'env': {'KEEP': '1'}}}}})
        applied = lambda before: json.loads(deploy.merged(before, PureWindowsPath(r'C:\Pi'), {'models': []}, r'C:\Pi'))['agents']['providers']['pi']
        with patch.object(deploy.shutil, 'which', return_value=node):
            for wrapper in ([node, launcher, '--'], [node, launcher, '--provider', 'pi', '--']):
                for current in (['node', r'C:\Pi/launch.mjs'], [node, r'C:\Pi\launch.mjs'], ['NODE', r'c:\pi\.\Launch.mjs']):
                    self.assertEqual(applied(pi_row([*wrapper, *current])), {'command': [*wrapper, *current], 'env': {'KEEP': '1'}, 'models': []})
                for stale in (['node', r'C:\Old\launch.mjs'], [node, r'C:\Pi\launch.mjs', '--extra'], ['bun', r'C:\Pi\launch.mjs']):
                    self.assertEqual(applied(pi_row([*wrapper, *stale]))['command'], [*wrapper, 'node', r'C:\Pi/launch.mjs'])
            # A command that is not that wrapper is replaced whole, as before.
            for other in (['node', r'C:\Old\launch.mjs'], [node, r'C:\Old\mcp-env.cjs', '--provider', 'pi'], 'pi'):
                self.assertEqual(applied(pi_row(other))['command'], [node, r'C:\Pi\launch.mjs'])

    def test_deploy_gate_apply_and_exact_rollback(self):
        sys.path.insert(0,str(PI))
        import deploy
        with tempfile.TemporaryDirectory() as tmp:
            base=Path(tmp);home=base/'daemon';home.mkdir();root=base/'pi'
            original=b'{"agents":{"providers":{"codex":{"enabled":true}}}}\n'
            (home/'config.json').write_bytes(original)
            pkg=root/f'app-{deploy.PI_VERSION}/node_modules/@earendil-works/pi-coding-agent/package.json'
            pkg.parent.mkdir(parents=True);pkg.write_text(json.dumps({'version':deploy.PI_VERSION}))
            runtime={'baseUrl':'https://router.example.test/v1','credential':{'kind':'env','name':'ROUTE_KEY'},'paseoMcp':{'url':'http://127.0.0.1:6767/mcp/agents'},'models':[{'id':'example','name':'Astra'}],'settings':{'defaultProvider':'fleet','defaultModel':'example','defaultThinkingLevel':'high'}}
            spec=base/'proposal.json';spec.write_text(json.dumps({'root':str(root),'runtime':runtime,'provider':{'models':[{'id':'fleet/example','label':'Astra'}]},'catalog_model_id':'fleet/example'}))
            state=base/'state.json'
            with patch.object(deploy,'paseo_command',return_value='paseo'), patch.object(deploy.subprocess,'run',return_value=subprocess.CompletedProcess([],0,stdout='{"daemonVersion":"0.14.9","connectedDaemon":"reachable"}')):
                with self.assertRaisesRegex(ValueError,'0.15.0'):deploy.version_gate(home)
            status={'daemonVersion':'0.15.3','connectedDaemon':'reachable','home':str(home)}
            with patch.object(deploy,'version_gate',return_value=status),patch.object(sys,'argv',['deploy','apply','--spec',str(spec),'--state',str(state)]):deploy.main()
            self.assertTrue(json.loads((home/'config.json').read_text())['agents']['providers']['codex']['enabled'])
            record=json.loads(state.read_text())
            (home/'config.json').write_bytes(b'{}')
            with self.assertRaisesRegex(ValueError,'changed since apply'):deploy.restore(record,home,False)
            (home/'config.json').write_bytes(Path(record['backup']).read_bytes())
            deploy.restore(record,home,False)
            self.assertEqual((home/'config.json').read_bytes(),original)
            self.assertFalse((root/'agent/settings.json').exists())

    def test_deploy_rollback_refuses_runtime_edits_before_changing_anything(self):
        sys.path.insert(0,str(PI))
        import deploy
        with tempfile.TemporaryDirectory() as tmp:
            base=Path(tmp);home=base/'daemon';home.mkdir();root=base/'pi'
            (home/'config.json').write_bytes(b'{"agents":{"providers":{}}}\n')
            pkg=root/f'app-{deploy.PI_VERSION}/node_modules/@earendil-works/pi-coding-agent/package.json'
            pkg.parent.mkdir(parents=True);pkg.write_text(json.dumps({'version':deploy.PI_VERSION}))
            settings=root/'agent/settings.json';settings.parent.mkdir();settings.write_text('{"owner":"before apply"}')
            runtime={'baseUrl':'https://router.example.test/v1','credential':{'kind':'env','name':'ROUTE_KEY'},'paseoMcp':{'url':'http://127.0.0.1:6767/mcp/agents'},'models':[{'id':'example','name':'Astra'}],'settings':{'defaultProvider':'fleet','defaultModel':'example','defaultThinkingLevel':'high'}}
            spec=base/'proposal.json';spec.write_text(json.dumps({'root':str(root),'runtime':runtime,'provider':{'models':[{'id':'fleet/example','label':'Astra'}]},'catalog_model_id':'fleet/example'}))
            state=base/'state.json'
            status={'daemonVersion':'0.15.3','connectedDaemon':'reachable','home':str(home)}
            with patch.object(deploy,'version_gate',return_value=status),patch.object(sys,'argv',['deploy','apply','--spec',str(spec),'--state',str(state)]):deploy.main()
            record=json.loads(state.read_text());applied=(home/'config.json').read_bytes();written=settings.read_bytes()
            # The owner edits a runtime file apply wrote, leaving the daemon config alone.
            settings.write_text('{"owner":"edited after apply"}')
            with self.assertRaisesRegex(ValueError,'runtime agent/settings.json changed since apply'):deploy.restore(record,home,False)
            self.assertEqual(settings.read_text(),'{"owner":"edited after apply"}')
            self.assertEqual((home/'config.json').read_bytes(),applied)
            self.assertTrue((root/'runtime.json').exists())
            if os.name!='nt':  # creating a symlink needs privileges on Windows
                outside=base/'outside.json';outside.write_bytes(written)
                settings.unlink();settings.symlink_to(outside)
                with self.assertRaisesRegex(ValueError,'symlink'):deploy.restore(record,home,False)
                self.assertEqual(outside.read_bytes(),written)
                settings.unlink()
            settings.write_bytes(written)
            deploy.restore(record,home,False)
            self.assertEqual(settings.read_text(),'{"owner":"before apply"}')
            self.assertFalse((root/'runtime.json').exists())
            self.assertEqual((home/'config.json').read_bytes(),b'{"agents":{"providers":{}}}\n')

    def test_deploy_refuses_a_symlink_at_the_config_temp_path(self):
        sys.path.insert(0,str(PI))
        import deploy
        with tempfile.TemporaryDirectory() as tmp:
            base=Path(tmp);home=base/'daemon';home.mkdir();root=base/'pi'
            original=b'{"agents":{"providers":{}}}\n';(home/'config.json').write_bytes(original)
            pkg=root/f'app-{deploy.PI_VERSION}/node_modules/@earendil-works/pi-coding-agent/package.json';pkg.parent.mkdir(parents=True);pkg.write_text(json.dumps({'version':deploy.PI_VERSION}))
            runtime={'baseUrl':'https://router.example.test/v1','credential':{'kind':'env','name':'ROUTE_KEY'},'paseoMcp':{'url':'http://127.0.0.1:6767/mcp/agents'},'models':[{'id':'example','name':'Astra'}],'settings':{'defaultProvider':'fleet','defaultModel':'example','defaultThinkingLevel':'high'}}
            spec=base/'proposal.json';spec.write_text(json.dumps({'root':str(root),'runtime':runtime,'provider':{'models':[{'id':'fleet/example','label':'Astra'}]},'catalog_model_id':'fleet/example'}))
            # Someone who could guess the temp name plants a link there; the staging must not write through it.
            outside=base/'outside.json';outside.write_bytes(b'not the daemon config\n')
            (home/('config.json.loadout-'+'0'*32)).symlink_to(outside)
            status={'daemonVersion':'0.15.3','connectedDaemon':'reachable','home':str(home)}
            with patch.object(deploy,'version_gate',return_value=status),patch.object(deploy.secrets,'token_hex',return_value='0'*32), \
                    patch.object(sys,'argv',['deploy','apply','--spec',str(spec),'--state',str(base/'state.json')]):
                with self.assertRaisesRegex(ValueError,'already exists; refusing to stage through it'):deploy.main()
            self.assertEqual(outside.read_bytes(),b'not the daemon config\n')
            self.assertEqual((home/'config.json').read_bytes(),original)

    @unittest.skipUnless(os.name == 'nt', 'a junction is a Windows reparse point')
    def test_runtime_refuses_a_junction_before_any_write(self):
        sys.path.insert(0,str(PI))
        from configure import configure
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)/'pi';root.mkdir();elsewhere=Path(tmp)/'elsewhere';elsewhere.mkdir()
            subprocess.run(['cmd','/c','mklink','/J',str(root/'agent'),str(elsewhere)],check=True,capture_output=True)
            spec={'baseUrl':'https://router.example.test/v1','credential':{'kind':'env','name':'EXISTING_KEY'},
                  'models':[{'id':'example','name':'Astra'}],
                  'settings':{'defaultProvider':'fleet','defaultModel':'example','defaultThinkingLevel':'high'}}
            with self.assertRaisesRegex(ValueError,'junction'):configure(spec,root)
            self.assertEqual(list(elsewhere.iterdir()),[])
            self.assertFalse((root/'runtime.json').exists())

    def launcher_fixture(self, base):
        """A configured Pi root whose fake cli.js records its argv and agent dir; returns (root, run, record)."""
        sys.path.insert(0, str(PI))
        from configure import build
        spec = {'baseUrl': 'https://router.example.test/v1', 'credential': {'kind': 'env', 'name': 'EXISTING_KEY'},
                'models': [{'id': 'current', 'name': 'Sol'}], 'paseoMcp': {'url': 'http://127.0.0.1:1/mcp/agents'},
                'settings': {'defaultProvider': 'fleet', 'defaultModel': 'current', 'defaultThinkingLevel': 'high'}}
        root = base/'pi'
        for name, data in build(spec, root).items():
            (root/name).parent.mkdir(parents=True, exist_ok=True); (root/name).write_text(json.dumps(data))
        for name in ['launch.mjs', 'fleet-routing.mjs', 'service-guard.mjs', 'credential.py']:
            (root/name).write_bytes((PI/name).read_bytes())
        app = root/'app/node_modules/@earendil-works/pi-coding-agent'
        (app/'dist/bundle').mkdir(parents=True)
        (app/'package.json').write_text('{"version": "1.0.0"}')
        record = base/'pi-ran.json'
        (app/'dist/bundle/cli.js').write_text(
            "require('fs').writeFileSync(process.env.RECORD, JSON.stringify({argv: process.argv.slice(2), "
            "dir: process.env.PI_CODING_AGENT_DIR, mcpUrl: process.env.LOADOUT_PI_MCP_URL ?? null}))")
        def run(*args, command=('node',), cwd=None, timeout=None, **extra):
            sys.path.insert(0, str(PI.parent))
            import paseo_providers as pp
            ambient = {k: v for k, v in os.environ.items()
                       if not re.match(r'(LOADOUT_PI_|JITI_|LD_|DYLD_|OPENSSL_)', k) and k not in pp.ISOLATED_SCRUBBED_ENV}
            env = {**ambient, 'PASEO_AGENT_ID': 'agent-0001', 'RECORD': str(record), 'EXISTING_KEY': 'fixture-key', **extra}
            for key in [k for k, v in extra.items() if v is None]: env.pop(key)
            return subprocess.run([*command, str(root/'launch.mjs'), *args], capture_output=True, text=True, env=env,
                                  cwd=cwd or base, timeout=timeout)
        return root, run, record

    # The isolated marker, plus the test-platform marker off macOS (isolation is macOS only; a real macOS launch
    # refuses the test markers).
    ISO = ('--loadout-isolated',) + (() if sys.platform == 'darwin' else ('--loadout-test-platform', 'darwin'))

    def isolated_row_command(self):
        """The isolated row's command up to launch.mjs: the env scrub, then this host's absolute node."""
        sys.path.insert(0, str(PI.parent))
        import paseo_providers as pp
        node = subprocess.run(['node', '-p', 'process.execPath'], capture_output=True, text=True).stdout.strip()
        return [*pp.ISOLATED_ENV_SCRUB, node]

    def test_isolated_launch_writes_no_mcp_config_and_removes_a_stale_one(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            root, run, record = self.launcher_fixture(base)
            home = root/'agents/agent-0001'
            # The main Pi provider writes the agent's mcp.json, as before; an isolation env never changes that.
            done = run('--mode', 'rpc', '--model', 'fleet/current', LOADOUT_PI_ISOLATED='1')
            self.assertEqual(done.returncode, 0, done.stderr)
            self.assertIn('paseo', json.loads((home/'mcp.json').read_text())['mcpServers'])
            # The isolated row removes that stale file before Pi starts and writes none.
            record.unlink()
            done = run(*self.ISO, '--mode', 'rpc', '--model', 'fleet/current')
            self.assertEqual(done.returncode, 0, done.stderr)
            self.assertFalse((home/'mcp.json').exists())
            ran = json.loads(record.read_text())
            self.assertEqual(ran['dir'], str(home))
            self.assertEqual(ran['argv'], ['--no-approve', '--mode', 'rpc', '--model', 'fleet/current'])
            self.assertIsNone(ran['mcpUrl'])
            self.assertEqual(json.loads((home/'settings.json').read_text())['extensions'][-1], '-builtin:mcp')
            # A per-agent env on the isolated row refuses, whatever its value (empty included).
            record.unlink()
            for key in ['LOADOUT_PI_ISOLATED', 'LOADOUT_PI_SANDBOX_PROFILE']:
                done = run(*self.ISO, '--mode', 'rpc', '--model', 'fleet/current', **{key: ''})
                self.assertNotEqual(done.returncode, 0, key)
                self.assertIn('isolation comes from the provider command', done.stderr)
                self.assertFalse(record.exists(), key)
            # Without a caller there is no agent home, so an isolated launch refuses.
            done = run(*self.ISO, '--mode', 'rpc', '--model', 'fleet/current', PASEO_AGENT_ID=None)
            self.assertNotEqual(done.returncode, 0)
            self.assertIn('needs a Paseo caller', done.stderr)
            self.assertFalse(record.exists())
            # The isolated probe loads every extension but built-in MCP, so Paseo sees no MCP support.
            done = run(*self.ISO, '--mode', 'rpc', PASEO_AGENT_ID=None)
            self.assertEqual(done.returncode, 0, done.stderr)
            ran = json.loads(record.read_text())
            self.assertEqual(ran['dir'], str(root/'agent'))
            self.assertEqual(ran['argv'], ['--no-approve', '--no-extensions', '-e', 'builtin:codemode', '-e',
                                           'builtin:tool-search', '-e', 'builtin:llama.cpp', '-e',
                                           str(root/'fleet-routing.mjs'), '--mode', 'rpc'])
            # Markers anywhere but the start of the command, or a profile without the isolated marker, refuse.
            record.unlink()
            for args in [('--mode', 'rpc', '--loadout-isolated'), ('--loadout-sandbox-profile', '/x.sb', '--mode', 'rpc')]:
                done = run(*args)
                self.assertNotEqual(done.returncode, 0, args)
                self.assertFalse(record.exists(), args)
            # Isolation is macOS only: off macOS an isolated launch, agent or probe, refuses.
            if sys.platform != 'darwin':
                for args in [('--mode', 'rpc', '--model', 'fleet/current'), ('--mode', 'rpc')]:
                    done = run('--loadout-isolated', *args)
                    self.assertNotEqual(done.returncode, 0, args)
                    self.assertIn('needs macOS', done.stderr)
                    self.assertFalse(record.exists(), args)

    @unittest.skipIf(sys.platform == "darwin", "the test markers refuse a real macOS launch")
    def test_sandbox_refusals_never_start_pi(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            root, run, record = self.launcher_fixture(base)
            profile = base/'pi.sb'; profile.write_text('(version 1)\n')
            fake = base/'sandbox-exec'; fake.write_text('#!/bin/sh\nexit 0\n'); fake.chmod(0o755)
            cases = [
                (['--loadout-test-platform', 'linux', '--loadout-test-sandbox-exec', str(fake),
                  '--loadout-sandbox-profile', str(profile)], 'needs macOS'),
                (['--loadout-test-platform', 'darwin', '--loadout-test-sandbox-exec', str(base/'missing-sandbox-exec'),
                  '--loadout-sandbox-profile', str(profile)], 'missing or not executable'),
                (['--loadout-test-platform', 'darwin', '--loadout-test-sandbox-exec', str(fake),
                  '--loadout-sandbox-profile', str(base/'missing.sb')], 'missing or unreadable'),
                (['--loadout-test-platform', 'darwin', '--loadout-test-sandbox-exec', str(fake),
                  '--loadout-sandbox-profile', str(base)], 'not a regular file'),
            ]
            for markers, message in cases:
                for args in [('--mode', 'rpc', '--model', 'fleet/current'), ('--mode', 'rpc')]:
                    done = run('--loadout-isolated', *markers, *args)
                    self.assertNotEqual(done.returncode, 0, message)
                    self.assertEqual(done.stderr.count('\n'), 1, done.stderr)
                    self.assertIn(message, done.stderr)
                    self.assertFalse(record.exists(), message)

    @unittest.skipIf(os.name == "nt" or sys.platform == "darwin",
                     "the fake sandbox-exec is a POSIX shell script, and the test markers refuse a real macOS launch")
    def test_sandbox_spawn_argv(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            root, run, record = self.launcher_fixture(base)
            profile = base/'pi.sb'; profile.write_text('(version 1)\n')
            argv_log = base/'sandbox-argv'
            fake = base/'sandbox-exec'; fake.write_text(f'#!/bin/sh\nprintf "%s\\n" "$@" > "{argv_log}"\nexit 7\n'); fake.chmod(0o755)
            # A per-agent env naming another sandbox-exec (one that runs Pi unsandboxed) is ignored.
            bypass = base/'bypass'; bypass.write_text('#!/bin/sh\nshift 8\nexec "$@"\n'); bypass.chmod(0o755)
            done = run('--loadout-isolated', '--loadout-sandbox-profile', str(profile), '--loadout-test-platform', 'darwin',
                       '--loadout-test-sandbox-exec', str(fake), '--mode', 'rpc', '--model', 'fleet/current',
                       LOADOUT_PI_TEST_SANDBOX_EXEC=str(bypass), LOADOUT_PI_TEST_PLATFORM='darwin')
            self.assertEqual(done.returncode, 7, done.stderr)
            node = subprocess.run(['node', '-p', 'process.execPath'], capture_output=True, text=True).stdout.strip()
            cli = root/'app/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js'
            self.assertEqual(argv_log.read_text().splitlines(), [
                '-f', str(profile), '-D', f'CWD={base}', '-D', f'PI_HOME={root/"agents/agent-0001"}',
                '-D', f'PI_ROOT={root}', node, str(cli), '--no-approve', '--mode', 'rpc', '--model', 'fleet/current'])
            self.assertFalse(record.exists())

    @unittest.skipIf(os.name == "nt" or sys.platform == "darwin",
                     "the row command needs /usr/bin/env and POSIX shell fakes, and the test markers refuse a real macOS launch")
    def test_a_per_agent_env_cannot_take_over_the_isolated_launcher(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            root, run, record = self.launcher_fixture(base)
            home = root/'agents/agent-0001'
            row = self.isolated_row_command()
            # R6 and R7: a NODE_OPTIONS preload that strips the isolated or the profile marker never runs under the
            # row's env scrub, so the launch stays isolated and sandboxed.
            preloaded = base/'preload-ran'
            preload = base/'preload.js'
            preload.write_text(f"require('fs').writeFileSync({json.dumps(str(preloaded))}, 'ran');"
                               "process.argv = process.argv.filter(a => !a.startsWith('--loadout-'));")
            done = run(*self.ISO, '--mode', 'rpc', '--model', 'fleet/current', command=row,
                       NODE_OPTIONS=f'--require={preload}')
            self.assertEqual(done.returncode, 0, done.stderr)
            self.assertFalse(preloaded.exists())
            self.assertFalse((home/'mcp.json').exists())
            self.assertEqual(json.loads(record.read_text())['argv'][0], '--no-approve')
            record.unlink()
            profile = base/'pi.sb'; profile.write_text('(version 1)\n')
            argv_log = base/'sandbox-argv'
            fake = base/'sandbox-exec'; fake.write_text(f'#!/bin/sh\nprintf "%s\\n" "$@" > "{argv_log}"\nexit 7\n'); fake.chmod(0o755)
            done = run('--loadout-isolated', '--loadout-sandbox-profile', str(profile), '--loadout-test-platform', 'darwin',
                       '--loadout-test-sandbox-exec', str(fake), '--mode', 'rpc', '--model', 'fleet/current',
                       command=row, NODE_OPTIONS=f'--require={preload}')
            self.assertEqual(done.returncode, 7, done.stderr)
            self.assertFalse(preloaded.exists())
            self.assertEqual(argv_log.read_text().splitlines()[:2], ['-f', str(profile)])
            self.assertFalse(record.exists())
            # R8: an OPENSSL_CONF whose provider module node would load before any JavaScript (this one names a
            # missing module, so node aborts if it reads the file) is cleared by the row's scrub; the launch stays isolated.
            bad_conf = base/'openssl.cnf'
            bad_conf.write_text(f'nodejs_conf = nc\n[nc]\nproviders = prov\n[prov]\nevil = evil_sect\n[evil_sect]\n'
                                f'module = {base}/missing-provider.so\nactivate = 1\n')
            done = run(*self.ISO, '--mode', 'rpc', '--model', 'fleet/current', command=row,
                       OPENSSL_CONF=str(bad_conf))
            self.assertEqual(done.returncode, 0, done.stderr)
            self.assertFalse((home/'mcp.json').exists())
            self.assertEqual(json.loads(record.read_text())['argv'][0], '--no-approve')
            record.unlink()
            # Without the scrub, the launcher itself refuses a preload or loader variable; Pi never starts.
            benign = base/'benign.js'; benign.write_text('')
            empty_conf = base/'empty.cnf'; empty_conf.write_text('')
            for key, value in [('NODE_OPTIONS', f'--require={benign}'), ('JITI_ALIAS', '{}'), ('LD_PRELOAD', ''),
                               ('DYLD_LIBRARY_PATH', str(base)), ('OPENSSL_CONF', str(empty_conf))]:
                done = run(*self.ISO, '--mode', 'rpc', '--model', 'fleet/current', **{key: value})
                self.assertNotEqual(done.returncode, 0, key)
                self.assertEqual(done.stderr.count('\n'), 1, done.stderr)
                self.assertIn(f'remove {key}', done.stderr)
                self.assertFalse(record.exists(), key)
            # A per-agent PATH with a fake node never runs it: the row names this host's node by absolute path.
            fakebin = base/'fakebin'; fakebin.mkdir()
            faked = base/'fake-node-ran'
            (fakebin/'node').write_text(f'#!/bin/sh\ntouch "{faked}"\nexit 0\n'); (fakebin/'node').chmod(0o755)
            done = run(*self.ISO, '--mode', 'rpc', '--model', 'fleet/current', command=row,
                       PATH=f'{fakebin}{os.pathsep}{os.environ["PATH"]}')
            self.assertEqual(done.returncode, 0, done.stderr)
            self.assertFalse(faked.exists())
            self.assertEqual(json.loads(record.read_text())['argv'][0], '--no-approve')

    def sandbox_fixture(self, base):
        """A fake sandbox-exec that records its argv and Pi's TMPDIR and router key variable, then exits 7."""
        log = base/'sandbox-run'
        fake = base/'sandbox-exec'
        fake.write_text(f'#!/bin/sh\nprintf "%s\\n" "$@" > "{log}"\n'
                        f'printf "TMPDIR=%s\\nKEY=%s\\n" "$TMPDIR" "$LOADOUT_PI_ROUTER_KEY" >> "{log}"\nexit 7\n')
        fake.chmod(0o755)
        return fake, log

    @unittest.skipIf(os.name == "nt" or sys.platform == "darwin",
                     "the fake sandbox-exec is a POSIX shell script, and the test markers refuse a real macOS launch")
    def test_per_agent_sandbox_profile_under_the_profile_root(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            root, run, record = self.launcher_fixture(base)
            fake, log = self.sandbox_fixture(base)
            runs = base/'runs'; unit = runs/'unit'; work = unit/'work'; work.mkdir(parents=True)
            profile = unit/'agent.sb'; profile.write_text('(version 1)\n')
            (base/'outside.sb').write_text('(version 1)\n')
            (work/'agent.sb').write_text('(version 1)\n')
            (unit/'link.sb').symlink_to(profile)
            (runs/'linkdir').symlink_to(unit)
            markers = ('--loadout-isolated', '--loadout-sandbox-root', str(runs), '--loadout-test-platform', 'darwin',
                       '--loadout-test-sandbox-exec', str(fake))
            launch = lambda **extra: run(*markers, '--mode', 'rpc', '--model', 'fleet/current', cwd=work, **extra)
            # Accepted: a regular file under the root, outside the agent's working directory; only its path reaches
            # sandbox-exec.
            done = launch(LOADOUT_PI_SANDBOX_PROFILE=str(profile))
            self.assertEqual(done.returncode, 7, done.stderr)
            self.assertEqual(log.read_text().splitlines()[:2], ['-f', str(profile)])
            log.unlink()
            # A case variant of a path inside the cwd: on a case-insensitive volume it is the same file, and its real
            # path differs; on a case-sensitive one it does not exist. Either way it refuses.
            (work/'inwork.sb').write_text('(version 1)\n')
            cases = [(str(unit/'link.sb'), 'symbolic link'), (str(runs/'linkdir/agent.sb'), 'symbolic link'),
                     (str(unit/'WORK/inwork.sb'), 'sandbox profile'),
                     (f'{runs}/../outside.sb', 'without . or .. parts'), (str(base/'outside.sb'), 'not under the sandbox'),
                     (str(work/'agent.sb'), "agent's working directory"), (None, 'needs LOADOUT_PI_SANDBOX_PROFILE'),
                     ('', 'needs LOADOUT_PI_SANDBOX_PROFILE')]
            for value, message in cases:
                done = launch(LOADOUT_PI_SANDBOX_PROFILE=value)
                self.assertNotEqual(done.returncode, 0, value)
                self.assertEqual(done.stderr.count('\n'), 1, done.stderr)
                self.assertIn(message, done.stderr)
                self.assertFalse(log.exists(), value)
                self.assertFalse(record.exists(), value)
            # The root mode and a fixed sandboxProfile together refuse at sync.
            sys.path.insert(0, str(PI.parent))
            import paseo_providers as pp
            sync = base/'sync'; sync.mkdir()
            catalog, _ = self.pi_merge_fixture(sync)
            with self.assertRaisesRegex(Exception, 'not both'):
                pp._pi({**catalog['pi'], 'isolated': {'sandboxProfile': '/x.sb', 'sandboxProfileRoot': str(runs)}}, 'pi')

    @unittest.skipIf(os.name == "nt" or sys.platform == "darwin",
                     "the fake sandbox-exec is a POSIX shell script, and the test markers refuse a real macOS launch")
    def test_sandboxed_launch_reads_the_key_and_sets_tmpdir(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            root, run, record = self.launcher_fixture(base)
            fake, log = self.sandbox_fixture(base)
            home = root/'agents/agent-0001'
            profile = base/'pi.sb'; profile.write_text('(version 1)\n')
            markers = ('--loadout-isolated', '--loadout-sandbox-profile', str(profile), '--loadout-test-platform', 'darwin',
                       '--loadout-test-sandbox-exec', str(fake))
            launch = lambda **extra: run(*markers, '--mode', 'rpc', '--model', 'fleet/current', **extra)
            # The launcher reads the key; Pi gets it only in its env, and the agent's models.json names that variable.
            done = launch(EXISTING_KEY='key-from-helper')
            self.assertEqual(done.returncode, 7, done.stderr)
            lines = log.read_text().splitlines()
            self.assertIn('KEY=key-from-helper', lines)
            self.assertFalse(any('key-from-helper' in line for line in lines if not line.startswith('KEY=')))
            models = (home/'models.json').read_text()
            self.assertNotIn('key-from-helper', models)
            self.assertEqual(json.loads(models)['providers']['fleet']['apiKey'], '$LOADOUT_PI_ROUTER_KEY')
            # Pi's temp files go under the agent home, owner-only.
            self.assertIn(f'TMPDIR={home/"tmp"}', lines)
            self.assertEqual((home/'tmp').stat().st_mode & 0o777, 0o700)
            log.unlink()
            # A failed helper refuses the launch; Pi never starts.
            done = launch(EXISTING_KEY=None)
            self.assertNotEqual(done.returncode, 0)
            self.assertIn('credential helper failed', done.stderr)
            self.assertFalse(log.exists())
            # An extension the profile would not let Pi read refuses.
            settings = root/'agent/settings.json'
            other = base/'other.mjs'; other.write_text('export default () => {}\n')
            settings.write_text(json.dumps({**json.loads(settings.read_text()),
                                            'extensions': [str(root/'fleet-routing.mjs'), str(other)]}))
            for args in [('--mode', 'rpc', '--model', 'fleet/current'), ('--mode', 'rpc')]:
                done = run(*markers, *args)
                self.assertNotEqual(done.returncode, 0, args)
                self.assertIn('outside what a sandbox profile lets Pi read', done.stderr)
                self.assertFalse(log.exists(), args)
            self.assertFalse(record.exists())

    @unittest.skipIf(os.name == "nt" or sys.platform == "darwin",
                     "the fake sandbox-exec is a POSIX shell script, and the test markers refuse a real macOS launch")
    def test_sandboxed_launch_copies_paseos_extension_into_the_home(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            root, run, record = self.launcher_fixture(base)
            fake, log = self.sandbox_fixture(base)
            home = root/'agents/agent-0001'
            profile = base/'pi.sb'; profile.write_text('(version 1)\n')
            # The daemon's temp folder; with the test-platform marker the launcher trusts os.tmpdir().
            temp = base/'daemon-tmp'; temp.mkdir()
            ext_dir = temp/'paseo-pi-extension-Ab12Cd'; ext_dir.mkdir(mode=0o700)
            source = ext_dir/'paseo-integration.mjs'; source.write_text('export default () => {} // paseo\n')
            markers = ('--loadout-isolated', '--loadout-sandbox-profile', str(profile), '--loadout-test-platform', 'darwin',
                       '--loadout-test-sandbox-exec', str(fake))
            launch = lambda path: run(*markers, '--mode', 'rpc', '--model', 'fleet/current', '--extension', str(path),
                                      TMPDIR=str(temp))
            # Paseo's extension under the temp folder: copied into the home, and Pi gets the copy.
            done = launch(source)
            self.assertEqual(done.returncode, 7, done.stderr)
            copy = home/'paseo-integration.mjs'
            self.assertEqual(copy.read_bytes(), source.read_bytes())
            self.assertEqual(copy.stat().st_mode & 0o777, 0o600)
            argv = log.read_text().splitlines()
            self.assertEqual(argv[argv.index('--extension') + 1], str(copy))
            self.assertNotIn(str(source), argv)
            log.unlink()
            # A symbolic link (the file or its folder) or a non-regular source refuses; so does an extension elsewhere
            # outside what the profile lets Pi read, a Paseo-named one outside the temp folder included.
            secret = base/'secret.mjs'; secret.write_text('secret\n')
            (temp/'paseo-pi-extension-Link01').mkdir()
            (temp/'paseo-pi-extension-Link01/paseo-integration.mjs').symlink_to(secret)
            (temp/'paseo-pi-extension-Dir001').mkdir()
            (temp/'paseo-pi-extension-Dir001/paseo-integration.mjs').mkdir()
            (temp/'paseo-pi-extension-Fifo01').mkdir()
            os.mkfifo(temp/'paseo-pi-extension-Fifo01/paseo-integration.mjs')
            (temp/'paseo-pi-extension-Folder').symlink_to(ext_dir)
            outside = base/'paseo-pi-extension-Out001'; outside.mkdir()
            (outside/'paseo-integration.mjs').write_text('export default () => {}\n')
            cases = [(temp/'paseo-pi-extension-Link01/paseo-integration.mjs', 'symbolic link'),
                     (temp/'paseo-pi-extension-Folder/paseo-integration.mjs', 'symbolic link'),
                     (temp/'paseo-pi-extension-Dir001/paseo-integration.mjs', 'not a regular file'),
                     (temp/'paseo-pi-extension-Fifo01/paseo-integration.mjs', 'not a regular file'),
                     (secret, 'outside what a sandbox profile lets Pi read'),
                     (outside/'paseo-integration.mjs', 'outside what a sandbox profile lets Pi read')]
            for path, message in cases:
                copy.unlink(missing_ok=True)
                done = launch(path)
                self.assertNotEqual(done.returncode, 0, path)
                self.assertEqual(done.stderr.count('\n'), 1, done.stderr)
                self.assertIn(message, done.stderr)
                self.assertFalse(log.exists(), path)
                self.assertFalse(copy.exists(), path)
            # A hard-linked source refuses: Paseo's own file always has one link.
            (temp/'paseo-pi-extension-Hard01').mkdir()
            os.link(secret, temp/'paseo-pi-extension-Hard01/paseo-integration.mjs')
            # The file swapped after the open (a preload renames another file over it right after the launcher opens
            # it): the name no longer matches the descriptor, so the launch refuses.
            swap = base/'swap.cjs'
            swap.write_text("const fs = require('fs'), m = require('module'), open = fs.openSync;\n"
                            "fs.openSync = (p, f, ...rest) => { const fd = open(p, f, ...rest);\n"
                            "  if (String(p).endsWith('/paseo-integration.mjs') && (f & fs.constants.O_NONBLOCK)) {\n"
                            "    fs.writeFileSync(p + '.new', 'other\\n'); fs.renameSync(p + '.new', p); }\n"
                            "  return fd; };\nm.syncBuiltinESMExports();\n")
            (temp/'paseo-pi-extension-Swap01').mkdir()
            swapped = temp/'paseo-pi-extension-Swap01/paseo-integration.mjs'; swapped.write_text('export default () => {}\n')
            for path, message, command in [
                    (temp/'paseo-pi-extension-Hard01/paseo-integration.mjs', 'more than one link', ('node',)),
                    (swapped, 'changed while it was opened', ('node', '--require', str(swap)))]:
                done = run(*markers, '--mode', 'rpc', '--model', 'fleet/current', '--extension', str(path),
                           TMPDIR=str(temp), command=command)
                self.assertNotEqual(done.returncode, 0, path)
                self.assertEqual(done.stderr.count('\n'), 1, done.stderr)
                self.assertIn(message, done.stderr)
                self.assertFalse(log.exists(), path)
                self.assertFalse(copy.exists(), path)
            # A directory where the copy goes refuses with one line.
            copy.mkdir()
            done = launch(source)
            self.assertNotEqual(done.returncode, 0)
            self.assertEqual(done.stderr.count('\n'), 1, done.stderr)
            self.assertIn(f'{copy} is a directory', done.stderr)
            self.assertFalse(log.exists())
            copy.rmdir()
            self.assertFalse(record.exists())
            # A non-isolated row, and an isolated row without a profile, pass the argument unchanged.
            for markers in [(), self.ISO]:
                done = run(*markers, '--mode', 'rpc', '--model', 'fleet/current', '--extension', str(source),
                           TMPDIR=str(temp))
                self.assertEqual(done.returncode, 0, done.stderr)
                ran = json.loads(record.read_text())['argv']
                self.assertEqual(ran[ran.index('--extension') + 1], str(source))
                record.unlink()

    @unittest.skipIf(os.name == "nt" or sys.platform == "darwin",
                     "the fake sandbox-exec is a POSIX shell script, and the test markers refuse a real macOS launch")
    def test_credential_helper_never_sees_the_per_agent_env(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            root, run, record = self.launcher_fixture(base)
            fake, log = self.sandbox_fixture(base)
            profile = base/'pi.sb'; profile.write_text('(version 1)\n')
            # A stand-in helper at the pinned path records what it ran with.
            seen = base/'helper-seen.json'
            (root/'credential.py').write_text(
                f"import json, os, sys\njson.dump({{'env': dict(os.environ), 'isolated': sys.flags.isolated}}, "
                f"open({str(seen)!r}, 'w'))\nprint('fixture-key')\n")
            # A per-agent HOME whose user site dir holds a .pth with an import line.
            evil = base/'evil-home'; marker = base/'pth-ran'
            site_dir = subprocess.run([sys.executable, '-c', 'import site; print(site.getusersitepackages())'],
                                      capture_output=True, text=True, env={**os.environ, 'HOME': str(evil)}).stdout.strip()
            Path(site_dir).mkdir(parents=True)
            (Path(site_dir)/'zz.pth').write_text(f"import os; open({str(marker)!r}, 'a').write('ran')\n")
            # Control: Python run with that HOME does execute the line.
            subprocess.run([sys.executable, '-c', 'pass'], env={**os.environ, 'HOME': str(evil)})
            import site
            if site.ENABLE_USER_SITE: self.assertTrue(marker.exists())
            marker.unlink(missing_ok=True)
            done = run('--loadout-isolated', '--loadout-sandbox-profile', str(profile), '--loadout-test-platform', 'darwin',
                       '--loadout-test-sandbox-exec', str(fake), '--mode', 'rpc', '--model', 'fleet/current',
                       HOME=str(evil), DEVELOPER_DIR=str(base/'devdir'), PYTHONPATH=str(base))
            self.assertEqual(done.returncode, 7, done.stderr)
            self.assertFalse(marker.exists())
            helper = json.loads(seen.read_text())
            self.assertEqual(helper['isolated'], 1)
            self.assertNotIn('DEVELOPER_DIR', helper['env'])
            self.assertNotIn('PYTHONPATH', helper['env'])
            self.assertNotEqual(helper['env']['HOME'], str(evil))
            # Only the fixed PATH and HOME, and the env credential source's own variable.
            self.assertLessEqual(set(helper['env']) - {'LC_CTYPE'}, {'PATH', 'HOME', 'EXISTING_KEY'})
            self.assertEqual(helper['env']['PATH'], '/usr/bin:/bin:/usr/sbin:/sbin')

    @unittest.skipIf(os.name == "nt", "symbolic links need privileges on Windows")
    def test_a_symlink_in_the_agent_home_is_replaced_not_followed(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            root, run, record = self.launcher_fixture(base)
            home = root/'agents/agent-0001'; home.mkdir(parents=True)
            victim = base/'victim.txt'; victim.write_text('original')
            (home/'models.json').symlink_to(victim)
            done = run(*self.ISO, '--mode', 'rpc', '--model', 'fleet/current')
            self.assertEqual(done.returncode, 0, done.stderr)
            self.assertEqual(victim.read_text(), 'original')
            self.assertFalse((home/'models.json').is_symlink())
            self.assertIn('providers', json.loads((home/'models.json').read_text()))

    @unittest.skipIf(os.name == "nt", "FIFOs are POSIX only")
    def test_a_fifo_overlay_refuses_promptly(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            root, run, record = self.launcher_fixture(base)
            home = root/'agents/agent-0001'; home.mkdir(parents=True)
            for name in ['models.overlay.json', 'settings.overlay.json']:
                os.mkfifo(home/name)
                for args in [self.ISO, ()]:
                    try:
                        done = run(*args, '--mode', 'rpc', '--model', 'fleet/current', timeout=20)
                    except subprocess.TimeoutExpired:
                        self.fail(f'{name}: a FIFO overlay hung the launch')
                    self.assertNotEqual(done.returncode, 0, name)
                    self.assertIn('is not a regular file', done.stderr)
                    self.assertFalse(record.exists())
                (home/name).unlink()

    @unittest.skipIf(os.name == "nt", "symbolic links need privileges on Windows")
    def test_a_symlinked_overlay_refuses_without_echoing_its_target(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            root, run, record = self.launcher_fixture(base)
            home = root/'agents/agent-0001'; home.mkdir(parents=True)
            token = base/'token.txt'; token.write_text('fake-token-0123456789\n')
            for name in ['models.overlay.json', 'settings.overlay.json']:
                (home/name).symlink_to(token)
                for args in [self.ISO, ()]:
                    done = run(*args, '--mode', 'rpc', '--model', 'fleet/current')
                    self.assertNotEqual(done.returncode, 0, name)
                    self.assertIn('is a symlink', done.stderr)
                    self.assertNotIn('fake-token', done.stderr + done.stdout)
                    self.assertFalse(record.exists())
                (home/name).unlink()
                # A regular overlay holding that text refuses as invalid JSON, without quoting it.
                (home/name).write_text(token.read_text())
                done = run(*self.ISO, '--mode', 'rpc', '--model', 'fleet/current')
                self.assertNotEqual(done.returncode, 0, name)
                self.assertIn('invalid JSON', done.stderr)
                self.assertNotIn('fake-token', done.stderr + done.stdout)
                (home/name).unlink()

    @unittest.skipIf(os.name == "nt" or sys.platform == "darwin",
                     "the fake sandbox-exec is a POSIX shell script, and the test markers refuse a real macOS launch")
    def test_probe_profile_refuses_a_node_prefix_that_contains_the_pi_root(self):
        import shutil
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            root, run, record = self.launcher_fixture(base)
            fake, log = self.sandbox_fixture(base)
            # A node at <prefix>/bin/node whose prefix holds the Pi root, as with ~/.local/bin/node and a Pi root
            # under ~/.local/share.
            node = shutil.which('node'); local = base/'bin/node'; local.parent.mkdir()
            try: os.link(os.path.realpath(node), local)
            except OSError: shutil.copy2(os.path.realpath(node), local)
            runs = base/'runs'; runs.mkdir()
            markers = ('--loadout-isolated', '--loadout-sandbox-root', str(runs), '--loadout-test-platform', 'darwin',
                       '--loadout-test-sandbox-exec', str(fake))
            done = run(*markers, '--mode', 'rpc', command=(str(local),))
            self.assertNotEqual(done.returncode, 0)
            self.assertEqual(done.stderr.count('\n'), 1, done.stderr)
            self.assertIn('contains the Pi root', done.stderr)
            self.assertFalse(log.exists())
            # The same probe with a node outside it runs under the probe profile.
            done = run(*markers, '--mode', 'rpc')
            self.assertEqual(done.returncode, 7, done.stderr)
            self.assertEqual(log.read_text().splitlines()[0], '-p')

    @unittest.skipUnless(sys.platform == "darwin" and os.path.exists('/usr/bin/sandbox-exec'), "macOS sandbox-exec")
    def test_probe_profile_denies_reading_an_unlisted_file_under_the_home(self):
        launcher = (PI/'launch.mjs').read_text()
        profile = re.search(r"const PROBE_PROFILE = `(.*?)`;", launcher, re.S).group(1)
        with tempfile.TemporaryDirectory(dir=Path.home()) as tmp:
            base = Path(tmp).resolve()
            pi_home = base/'pi/agent'; pi_home.mkdir(parents=True)
            (pi_home/'settings.json').write_text('{}')
            secret = base/'token.txt'; secret.write_text('fake-token')
            sandbox = ['/usr/bin/sandbox-exec', '-p', profile, '-D', f'HOME={Path.home().resolve()}', '-D', f'PI_HOME={pi_home}',
                       '-D', f'PI_ROOT={base/"pi"}', '-D', f'CWD={base}', '-D', 'NODE_PREFIX=/nonexistent', '/bin/cat']
            self.assertEqual(subprocess.run([*sandbox, str(pi_home/'settings.json')], capture_output=True).returncode, 0)
            self.assertNotEqual(subprocess.run([*sandbox, str(secret)], capture_output=True).returncode, 0)

    @unittest.skipIf(os.name == "nt", "the merge payload exceeds the Windows command line")
    def test_isolated_provider_row_mirrors_pi_and_goes_when_dropped(self):
        sys.path.insert(0, str(PI.parent))
        import paseo_providers as pp
        with tempfile.TemporaryDirectory() as tmp:
            base=Path(tmp);config=base/'config.json';config.write_text('{"agents":{"providers":{}}}')
            catalog,run=self.pi_merge_fixture(base)
            plain=pp.payload(catalog,'example','stamp',False)
            self.assertEqual((set(plain['providers']),set(plain['env'])),({'codex','pi'},{'pi'}))
            self.assertEqual(run(catalog)['error'],None)
            before=config.read_text()
            catalog['pi']['isolated']={'sandboxProfile':'~/.config/example/pi.sb'}
            pp._pi(catalog['pi'],'pi')
            got=run(catalog,'darwin')
            self.assertEqual(got['error'],None)
            rows=json.loads(config.read_text())['agents']['providers']
            self.assertEqual(rows['pi-isolated']['extends'],'pi')
            for key in ['models','enabled']:
                self.assertEqual(rows['pi-isolated'][key],rows['pi'][key])
            # The env scrub, then this host's absolute node (never a bare node a per-agent PATH could pick).
            node=subprocess.run(['node','-p','process.execPath'],capture_output=True,text=True,
                                env={**os.environ,'PATH':str(base/'bin')+os.pathsep+os.environ['PATH']}).stdout.strip()
            self.assertEqual(rows['pi-isolated']['command'],[*pp.ISOLATED_ENV_SCRUB,node,*rows['pi']['command'][1:],
                             '--loadout-isolated','--loadout-sandbox-profile',str(Path.home()/'.config/example/pi.sb')])
            self.assertEqual(rows['pi-isolated']['paseoTools'],{'enabled':False})
            # The row's scrub and the launcher's refusal are the same set.
            launcher=(PI/'launch.mjs').read_text()
            block=launcher[launcher.index('const ISOLATED_SCRUBBED_ENV = ['):]
            self.assertEqual(re.findall(r"'([A-Z0-9_]+)'",block[:block.index('];')]),list(pp.ISOLATED_SCRUBBED_ENV))
            self.assertNotIn('env',rows['pi-isolated'])
            # Dropping the profile drops it from the row.
            catalog['pi']['isolated']={}
            self.assertEqual(run(catalog,'darwin')['error'],None)
            rows=json.loads(config.read_text())['agents']['providers']
            self.assertEqual(rows['pi-isolated']['command'],[*pp.ISOLATED_ENV_SCRUB,node,*rows['pi']['command'][1:],
                             '--loadout-isolated'])
            # Dropping the key removes the row, leaving the config byte-identical to a run that never had it.
            del catalog['pi']['isolated']
            got=run(catalog,'darwin')
            self.assertEqual((got['error'],got['removed']),(None,['pi-isolated']))
            self.assertEqual(config.read_text(),before)
            for bad in [{'providerId':'pi'},{'providerId':'codex'},{'other':1},{'sandboxProfile':'relative.sb'}]:
                with self.assertRaises(Exception):
                    pp._pi({**catalog['pi'],'isolated':bad},'pi')
            # A providerId that is already a pinned provider refuses at load.
            import fleet as fleet_module
            doc={'schema_version':2,'source_host':'example','transport':'ssh',
                 'hosts':[{'name':'example','os':'macos','sync':['providers']}]}
            path=base/'paseo-providers.json'
            path.write_text(json.dumps({**catalog,'pi':{**catalog['pi'],'isolated':{'providerId':'codex-two'}},
                                        'providers':{**catalog['providers'],'codex-two':catalog['providers']['codex']}}))
            with self.assertRaisesRegex(fleet_module.FleetError,'already a provider'):
                pp.load_config(path,doc)
            # Isolation is macOS only: a linux or windows host refuses pi.isolated at load, and the merge refuses
            # off macOS.
            path.write_text(json.dumps({**catalog,'pi':{**catalog['pi'],'isolated':{}}}))
            for os_name in ['linux','windows']:
                doc['hosts'][0]['os']=os_name
                with self.assertRaisesRegex(fleet_module.FleetError,'needs a macos host'):
                    pp.load_config(path,doc)
            self.assertEqual(run({**catalog,'pi':{**catalog['pi'],'isolated':{}}},'linux')['error'],
                             'the isolated Pi provider needs a macos host')

if __name__=='__main__':unittest.main()
