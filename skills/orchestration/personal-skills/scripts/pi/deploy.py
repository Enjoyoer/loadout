"""Per-host Pi deployment with a stock Paseo 0.15.x, 0.18.x, 0.19.x, 0.20.1, 0.20.2, 0.20.3 or >=0.21.0 version gate and guarded rollback.

Default action is plan. Apply/rollback are for an explicitly approved host only.
"""
import argparse, base64, hashlib, json, ntpath, os, posixpath, re, secrets, shutil, stat, subprocess, sys
from datetime import datetime, timezone
from pathlib import Path, PureWindowsPath
from backups import prune_backups
from catalog import PI_COMMAND
from configure import configure, link_like, runtime_contents, safe_target
from credential import expand


def sha(data): return hashlib.sha256(data).hexdigest()


PASEO_RELEASE = re.compile(r"0\.(?:(?:15|18|19)\.\d+|20\.[123]|(?:2[1-9]|[3-9]\d|[1-9]\d{2,})\.\d+)|[1-9]\d*\.\d+\.\d+", re.ASCII)
# The runtime files apply writes and rollback restores, relative to the runtime root. Rollback touches no other path.
PI_VERSION = '1.10.0'
RUNTIME = ('runtime.json','persistent.mjs','credential.py','launch.mjs','fleet-routing.mjs','agent/models.json','agent/settings.json','agent/mcp.json')


def supported_paseo(version):
    return isinstance(version, str) and PASEO_RELEASE.fullmatch(version) is not None


def daemon_env(home):
    env = {k:v for k,v in os.environ.items() if k not in {'PASEO_HOST','PASEO_HOME','PASEO_AGENT_ID','PASEO_AGENT_CWD'}}
    if home is not None: env['PASEO_HOME'] = str(home)
    return env


def paseo_command():
    command = shutil.which('paseo.cmd' if os.name == 'nt' else 'paseo')
    if not command: raise ValueError('Paseo CLI is unavailable on this host')
    return command


def version_gate(home):
    result = subprocess.run([paseo_command(),'daemon','status','--json'], env=daemon_env(home), capture_output=True, text=True, check=True)
    status = json.loads(result.stdout)
    if not supported_paseo(status.get('daemonVersion')) or status.get('connectedDaemon') != 'reachable':
        raise ValueError('a reachable stock Paseo >=0.15.0 <0.16.0 or >=0.18.0 <0.20.0 or 0.20.1 or 0.20.2 or 0.20.3 or >=0.21.0 daemon is required')
    return status


def new_file(path, data):
    """Create path owner-only and exclusively, never over an existing file."""
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, 'O_BINARY', 0), 0o600), 'wb') as handle:
        handle.write(data)


def stage(path, data):
    """data in an unpredictable, exclusively created owner-only temp beside path, so a file or link planted at a
    guessable name is never written through."""
    temp = path.with_name(path.name + '.loadout-' + secrets.token_hex(16))
    try: new_file(temp, data)
    except FileExistsError: raise ValueError(str(temp) + ' already exists; refusing to stage through it')
    return temp


def regular(path):
    """Refuse a path that is a link, a reparse point, or anything but a regular file."""
    if link_like(path) or not stat.S_ISREG(os.lstat(path).st_mode):
        raise ValueError(str(path) + ' is not a regular file; refusing to replace it')


def replace(path, data):
    """Replace path atomically with owner-only data, through a temp file no other run uses."""
    stage(path, data).replace(path)


def providers_root(text):
    """pi.root as the providers step's merge expands it into ${LOADOUT_PI_ROOT}: a leading ~ becomes the home directory
    and each %NAME% that environment variable, nothing else, so both writers build the same string."""
    text = re.sub(r'^~(?=[/\\]|$)', lambda _: os.path.expanduser('~'), text)
    return re.sub(r'%([^%]+)%', lambda match: os.environ.get(match.group(1), match.group(0)), text)


def launch_command(previous, root, root_text):
    """The Pi provider command apply writes over the row's `previous` command.

    Unwrapped, it is `<node> <root>/launch.mjs`. The providers step (paseo_providers_merge.js) may have wrapped the
    command as `<node> <dir>/mcp-env.cjs -- <command>` or `<node> <dir>/mcp-env.cjs --provider pi -- <command>`, so MCP
    tokens and launch token files load at each launch. That wrapper, recognized by the same shape (the launcher
    second, matched by file name, then `--` or `--provider <id> --`), is always kept. So is the command after `--`,
    byte for byte, when it already runs this root's launch.mjs with node. Any other command after `--` becomes the one
    the providers step builds: PI_COMMAND with ${LOADOUT_PI_ROOT} replaced by root_text, the expanded pi.root, with
    its `/launch.mjs` separator. Either way the next providers step finds the same command and writes nothing.
    """
    direct = [shutil.which('node') or 'node', str(root / 'launch.mjs')]
    if not (isinstance(previous, list) and len(previous) > 2 and all(isinstance(arg, str) for arg in previous)
            and ntpath.basename(previous[1]) == 'mcp-env.cjs'):
        return direct
    if previous[2] == '--': wrapper = previous[:3]
    elif previous[2] == '--provider' and len(previous) > 4 and previous[4] == '--': wrapper = previous[:5]
    else: return direct
    inner = previous[len(wrapper):]
    paths = ntpath if isinstance(root, PureWindowsPath) else posixpath
    same = lambda a, b: paths.normcase(paths.normpath(a)) == paths.normcase(paths.normpath(b))
    if len(inner) == 2 and ntpath.basename(inner[0]).lower() in {'node', 'node.exe'} and same(inner[1], str(root / 'launch.mjs')):
        return previous
    return wrapper + [arg.replace('${LOADOUT_PI_ROOT}', root_text) for arg in PI_COMMAND]


def merged(before, root, pi, root_text):
    """The daemon config revision `before` with the Pi provider and daemon MCP applied. root_text is pi.root as the
    providers step expands it (providers_root)."""
    cfg = json.loads(before)
    providers = cfg.setdefault('agents', {}).setdefault('providers', {})
    previous = providers.get('pi', {})
    providers['pi'] = {**previous, **pi, 'command':launch_command(previous.get('command'), root, root_text)}
    daemon = cfg.setdefault('daemon', {})
    daemon['mcp'] = {**daemon.get('mcp', {}), 'enabled':True, 'injectIntoAgents':True}
    return (json.dumps(cfg, indent=2)+'\n').encode()


def back_up(config, data):
    """An owner-only copy of the config revision about to be replaced, under a name no earlier backup has."""
    backup = config.with_name(config.name + '.before-pi-' + datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%S%fZ'))
    new_file(backup, data)
    if backup.read_bytes() != data: raise ValueError('backup readback failed')
    return backup


def runtime_restores(record):
    """The (path, prior bytes or None) rollback writes back, once every runtime file is checked.

    Each RUNTIME file must be a regular file (or absent) with no symlink or junction up to the root, holding what
    apply found there or what it wrote. Anything else is an edit made since apply, so rollback refuses, including
    for a file it would delete, before changing anything.
    """
    root = Path(record['root'])
    applied = record.get('runtime_applied')
    if 'runtime_backup' in record:
        data = Path(record['runtime_backup']).read_bytes()
        if sha(data) != record['runtime_sha256']: raise ValueError('runtime rollback backup changed')
        before = json.loads(data)
    else:
        before = record['runtime_before']  # existing deployment states
    if set(before) != set(RUNTIME) or not isinstance(applied, dict) or set(applied) != set(RUNTIME):
        raise ValueError('state has no per-file runtime hashes; check the runtime files and restore them by hand')
    restores = []
    for name in RUNTIME:
        target = root / name
        safe_target(root, target)
        if target.exists() and not target.is_file(): raise ValueError('runtime ' + name + ' is not a regular file')
        prior = None if before[name] is None else base64.b64decode(before[name])
        current, wanted = (sha(target.read_bytes()) if target.exists() else None), (None if prior is None else sha(prior))
        if current not in {wanted, applied[name]}:
            raise ValueError('runtime ' + name + ' changed since apply; preserve it and reconcile by hand')
        if current != wanted: restores.append((target, prior))
    return restores


def restore(record, home, activate):
    path = Path(record['config'])
    if sha(path.read_bytes()) not in {record['after_sha256'], record['before_sha256']}:
        raise ValueError('daemon config changed since apply; preserve it and reconcile the backup')
    backup = Path(record['backup'])
    if sha(backup.read_bytes()) != record['before_sha256']: raise ValueError('rollback backup changed')
    # The runtime is checked whole, then restored and verified, before the daemon config changes or reloads.
    restores = runtime_restores(record)
    for target, prior in restores:
        if prior is None: target.unlink()
        else: replace(target, prior)
    for target, prior in restores:
        if (target.read_bytes() if target.exists() else None) != prior: raise ValueError('runtime readback failed: ' + str(target))
    # Ownership again, right before the config changes: still apply's revision or the original one, the backup intact.
    regular(path)
    if sha(path.read_bytes()) not in {record['after_sha256'], record['before_sha256']}:
        raise ValueError('daemon config changed during rollback; the runtime is restored, the config left as is')
    data = backup.read_bytes()
    if sha(data) != record['before_sha256']: raise ValueError('rollback backup changed')
    stage(path, data).replace(path)
    if activate: subprocess.run([paseo_command(),'reload'], env=daemon_env(home), check=True)
    if sha(path.read_bytes()) != record['before_sha256']: raise ValueError('rollback readback failed')
    print(json.dumps({'rollback':'verified', 'runtime_install_retained':True, 'config':str(path)}))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['plan','apply','rollback'])
    parser.add_argument('--spec'); parser.add_argument('--state', required=True)
    parser.add_argument('--paseo-home'); parser.add_argument('--activate', action='store_true')
    args = parser.parse_args()
    home = expand(args.paseo_home) if args.paseo_home else None
    status = version_gate(home)
    state = expand(args.state)
    if args.action == 'rollback':
        restore(json.loads(state.read_text()), home, args.activate); return
    proposal = json.loads(expand(args.spec).read_text())
    if 'agentProfiles' in proposal: raise ValueError('Pi deployment does not manage agent profiles')
    root = expand(proposal['root']); spec = proposal['runtime']
    config = (home or Path(status['home'])) / 'config.json'
    before = config.read_bytes()
    pi = proposal['provider']
    if proposal['catalog_model_id'] not in {row['id'] for row in pi.get('models', [])}:
        raise ValueError('proposal must use the catalog model ID verbatim')
    spec['catalogModelIds'] = [row['id'] for row in pi.get('models', []) if row.get('isSelectable') is not False]
    after = merged(before, root, pi, providers_root(proposal['root']))
    plan = configure(spec, root, dry_run=True)
    if args.action == 'plan':
        print(json.dumps({'daemonVersion':status['daemonVersion'], 'config_changed':before != after,
            'pi':plan})); return
    if state.exists(): raise ValueError('state already exists; use a new state path')
    backup = back_up(config, before)
    contents = runtime_contents(spec, root)
    if set(contents) != set(RUNTIME): raise ValueError('runtime files differ from the rollback record')
    runtime_before = {}
    for name in RUNTIME:
        target = root / name
        safe_target(root, target)
        runtime_before[name] = base64.b64encode(target.read_bytes()).decode() if target.exists() else None
    # Caller-selected state files can live anywhere. Keep prior bytes only in managed siblings.
    runtime = backup.with_name(backup.name + '.runtime')
    data = json.dumps(runtime_before).encode()
    new_file(runtime, data)
    if runtime.read_bytes() != data: raise ValueError('runtime backup readback failed')
    record = {'config':str(config), 'backup':str(backup), 'before_sha256':sha(before),
        'after_sha256':sha(after), 'root':str(root), 'runtime_backup':str(runtime), 'runtime_sha256':sha(data),
        'runtime_applied':{name: sha(contents[name]) for name in RUNTIME}}
    state.parent.mkdir(parents=True, exist_ok=True)
    new_file(state, (json.dumps(record,indent=2)+'\n').encode())
    # The current Pi goes into its own app-<version> folder beside <root>/app (Pi 1.0.0), from the lockfile in pi-app/,
    # so every host gets the same tree. Apply never selects it: the per-host switch writes <root>/pi-app, and a running
    # agent keeps the install it started with.
    app = root / f'app-{PI_VERSION}'; pkg = app / 'node_modules/@earendil-works/pi-coding-agent/package.json'
    if not pkg.exists():
        app.mkdir(parents=True, exist_ok=True)
        for name in ('package.json', 'package-lock.json'):
            (app / name).write_bytes((Path(__file__).resolve().parent / 'pi-app' / name).read_bytes())
        # Run inside the app folder: `npm ci --prefix` can resolve the project from the caller's directory instead.
        subprocess.run(['npm.cmd' if os.name=='nt' else 'npm','ci','--ignore-scripts','--no-audit','--no-fund'],
                       cwd=str(app),check=True)
    if json.loads(pkg.read_text()).get('version') != PI_VERSION: raise ValueError('official Pi version differs')
    configure(spec, root)
    # Another controller may have written the config during the install and configure: merge onto that revision
    # instead, back it up and record it, so its change survives and rollback restores it. Replace only while the
    # config still holds the revision merged.
    for _ in range(3):
        regular(config)
        current = config.read_bytes()
        if current != before:
            before, after = current, merged(current, root, pi, providers_root(proposal['root']))
            record.update(backup=str(back_up(config, before)), before_sha256=sha(before), after_sha256=sha(after))
            replace(state, (json.dumps(record,indent=2)+'\n').encode())
        temp = stage(config, after)
        if config.read_bytes() == before:
            regular(config); temp.replace(config); break
        temp.unlink()
    else:
        raise ValueError('daemon config kept changing during apply; it was not replaced')
    # The installed config is a regular file holding exactly the merged bytes.
    regular(config)
    if sha(config.read_bytes()) != sha(after): raise ValueError('config readback failed')
    if args.activate: subprocess.run([paseo_command(),'reload'], env=daemon_env(home),check=True)
    for written, suffix in ((record['backup'], ''), (runtime, r'\.runtime')):
        for error in prune_backups(config, written, r'\.before-pi-(?P<stamp>[0-9]{8}T[0-9]{12}Z)' + suffix,
                                   '%Y%m%dT%H%M%S%fZ'):
            print(error, file=sys.stderr)
    print(json.dumps({'apply':'verified','state':str(state),'rollback':'use rollback --state with this same file',
                      'ui_preferences':'not applied by daemon config; apply in each UI client'}))

if __name__ == '__main__':
    try: main()
    except Exception as error:
        print('Pi deployment stopped: '+str(error),file=sys.stderr);sys.exit(1)
