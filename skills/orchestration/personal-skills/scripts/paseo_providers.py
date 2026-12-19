#!/usr/bin/env python3
"""Sync pinned Paseo provider-picker rows to every fleet host in the providers scope.

Reads <fleet>/paseo-providers.json, merges its pinned provider fields into each
host's ~/.paseo/config.json (every other provider and host-local field is kept,
a change another writer made during the merge is merged again rather than
overwritten, and the revision replaced is backed up in place), then reloads the
daemon. Write and reload are reported separately. A write that may have changed
the config or a Pi runtime file leaves a reload owed to that host, recorded on
the source host until a reload succeeds, so the next run retries it and a
failed retry is a failure. A reload failure after an unchanged write with
nothing owed is only a warning.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import re
import secrets
import signal
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable, Optional

if os.name == "nt":
    import msvcrt
else:
    import fcntl

import fleet

MERGE_JS = Path(__file__).resolve().parent / "paseo_providers_merge.js"
RELOAD_JS = Path(__file__).resolve().parent / "paseo_reload_remote.js"
pack = fleet.pack
parse_result = fleet.parse_result
CONFIG_KEYS = {"providers", "env", "hosts", "pi", "disabledProviders", "launch", "advisor"}
HOST_KEYS = {"env", "inherit_env", "required_env", "providers", "pi", "disabledProviders", "retireProviders", "retireAntigravityModels", "launch", "disabledBundledSkills"}
# Providers the launcher wraps; only these take launch settings.
LAUNCH_PROVIDERS = {"claude", "codex", "pi"}
# Providers the fleet itself runs on; disabledProviders never turns these off.
PROTECTED_PROVIDERS = {"pi", "claude", "codex"}
# Paseo's built-in provider ids and its provider id alphabet; a derived provider takes neither a built-in id nor
# another character.
PASEO_BUILTIN_PROVIDERS = {"claude", "codex", "copilot", "opencode", "pi", "omp"}
PROVIDER_ID = re.compile(r"[a-z][a-z0-9-]{0,63}")
ISOLATED_DEFAULT_ID = "pi-isolated"
# Variables the isolated row clears before Node starts, so a per-agent env cannot load code, modules, config or data
# files, or change module resolution, in the launcher or Pi. launch.mjs refuses the same set (ISOLATED_SCRUBBED_ENV).
ISOLATED_SCRUBBED_ENV = (
    # Node.js 24 and 26 (doc/api/cli.md, Environment variables): code, module resolution, ICU data, compile cache, CA files.
    "NODE_OPTIONS", "NODE_PATH", "NODE_REPL_EXTERNAL_MODULE", "NODE_ICU_DATA", "NODE_COMPILE_CACHE",
    "NODE_COMPILE_CACHE_PORTABLE", "NODE_COMPILE_CACHE_READONLY", "NODE_EXTRA_CA_CERTS", "NODE_PRESERVE_SYMLINKS",
    # ICU, which Node embeds: its time-zone data override.
    "ICU_TIMEZONE_FILES_DIR",
    # OpenSSL 3.5 (openssl-env(7)), which Node reads at startup: config, providers, engines, data files.
    "OPENSSL_CONF", "OPENSSL_CONF_INCLUDE", "OPENSSL_CONFIG", "OPENSSL_ENGINES", "OPENSSL_MODULES", "CTLOG_FILE",
    "RANDFILE", "SSL_CERT_DIR", "SSL_CERT_FILE",
    # glibc ld.so(8), every LD_* it reads, and glibc's module, tunable, locale and resolver files.
    "LD_ASSUME_KERNEL", "LD_AUDIT", "LD_BIND_NOT", "LD_BIND_NOW", "LD_DEBUG", "LD_DEBUG_OUTPUT", "LD_DYNAMIC_WEAK",
    "LD_HWCAP_MASK", "LD_LIBRARY_PATH", "LD_ORIGIN_PATH", "LD_POINTER_GUARD", "LD_PREFER_MAP_32BIT_EXEC",
    "LD_PRELOAD", "LD_PROFILE", "LD_PROFILE_OUTPUT", "LD_SHOW_AUXV", "LD_TRACE_LOADED_OBJECTS",
    "LD_TRACE_PRELINKING", "LD_USE_LOAD_BIAS", "LD_VERBOSE", "LD_WARN", "GCONV_PATH", "GLIBC_TUNABLES", "LOCPATH",
    "NLSPATH", "HOSTALIASES",
    # macOS dyld(1) library and framework loading (running through /usr/bin/env also purges every DYLD_*).
    "DYLD_INSERT_LIBRARIES", "DYLD_LIBRARY_PATH", "DYLD_FRAMEWORK_PATH", "DYLD_FALLBACK_LIBRARY_PATH",
    "DYLD_FALLBACK_FRAMEWORK_PATH", "DYLD_VERSIONED_LIBRARY_PATH", "DYLD_VERSIONED_FRAMEWORK_PATH",
    "DYLD_IMAGE_SUFFIX", "DYLD_SHARED_CACHE_DIR", "DYLD_SHARED_REGION", "DYLD_ROOT_PATH",
    # jiti, Pi's extension loader: every JITI_* in Pi 1.0.0's installed packages.
    "JITI_ALIAS", "JITI_CACHE", "JITI_DEBUG", "JITI_ESM_EVAL_TEMP_FILE", "JITI_EXTENSIONS", "JITI_FS_CACHE",
    "JITI_INTEROP_DEFAULT", "JITI_JSX", "JITI_MODULE_CACHE", "JITI_NATIVE_MODULES", "JITI_REBUILD_FS_CACHE",
    "JITI_REQUIRE_CACHE", "JITI_RESPECT_TMPDIR_ENV", "JITI_SOURCE_MAPS", "JITI_TRANSFORM_MODULES",
    "JITI_TRY_NATIVE", "JITI_TSCONFIG_PATHS",
    # Pi 1.0.0 (docs/environment-variables.md): its package and session directories.
    "PI_PACKAGE_DIR", "PI_CODING_AGENT_SESSION_DIR",
)
# The isolated row starts its command with this env scrub (on macOS, running through /usr/bin/env also drops every
# DYLD_* variable). The merge puts the host's absolute node path after it, so a per-agent PATH cannot pick another node.
ISOLATED_ENV_SCRUB = ("/usr/bin/env", *(arg for name in ISOLATED_SCRUBBED_ENV for arg in ("-u", name)))
# argv prefix for every paseo call made here; tests replace it with their fake (production always runs bare "paseo").
# An ssh host reloads through RELOAD_JS instead, which runs that host's own paseo.
PASEO_COMMAND = ("paseo",)
RELOAD_TIMEOUT_SECONDS = 90
WRITE_TIMEOUT_SECONDS = 300
# Beside the config fleet directory, never inside a fleet directory, so the fleet push never carries it.
RELOADS_FILE = "provider-reloads.json"
# Every read-modify-write of the record holds an OS lock on this file, waiting at most this long for another
# sync. The file is never deleted, and the OS drops the lock when its holder exits, so it cannot go stale.
RELOADS_LOCK = RELOADS_FILE + ".lock"
# Beside it, under the same lock: the provider settings each host last activated, which gate the client-config
# step's removal of terminal routing keys.
ACTIVATIONS_FILE = "provider-activations.json"
RELOADS_LOCK_SECONDS = 15
# A debt still marked running this long after its operation started was left by a killed run.
RELOADS_STALE_SECONDS = 24 * 3600
# A write whose result never came back may still land: only a reload starting more than this long after it
# failed pays its debt.
UNCERTAIN_SECONDS = 2 * WRITE_TIMEOUT_SECONDS


class ReloadRecordError(fleet.FleetError):
    """The owed-reload record could not be read, locked, or written."""


def reloads_path() -> Path:
    """The source host's record of reloads owed: by host name, every operation that may owe one."""
    windows = os.name == "nt"
    fleet_dir = fleet.config_fleet_dir(os.environ, windows) or Path.home() / "AppData" / "Roaming" / "loadout" / "fleet"
    return fleet_dir.parent / RELOADS_FILE


def now() -> float:
    """The record's clock; tests replace it."""
    return time.time()


def owed_reloads() -> dict:
    """{host: {operation id: {"since": run stamp, then "running": start time while the operation runs, or, once it
    ended owing a reload, "ended": the time it ended, or "uncertain": the time a write whose result never came
    back failed}}}."""
    path = reloads_path()
    try:
        owed = json.loads(path.read_text(encoding="utf-8")) if path.is_file() else {}
    except (OSError, ValueError) as error:
        raise ReloadRecordError(f"unreadable reload record {path}: {error}") from error
    # A record from before operation ids held one finished run stamp per host.
    return {host: {debts: {"since": debts}} if isinstance(debts, str) else debts for host, debts in owed.items()}


def owed_since(debts: dict) -> Optional[str]:
    """The earliest run stamp among a host's debts; None when it owes nothing."""
    return min((debt["since"] for debt in debts.values()), default=None)


def in_flight(debt: dict) -> bool:
    """Whether a debt's operation is still running; one left by a killed run counts as ended."""
    return "running" in debt and now() - debt["running"] <= RELOADS_STALE_SECONDS


def paid_by(debt: dict, reload_started: float) -> bool:
    """Whether a successful reload that started at reload_started covers this debt's write.

    Only a write that ended before the reload started, never a running operation's: a completed write that
    ended before it, and an uncertain one only when the reload started more than UNCERTAIN_SECONDS after it
    failed. A debt with no end time (from before end times, or left by a killed run) ended long ago.
    """
    if in_flight(debt):
        return False
    if "uncertain" in debt:
        return reload_started - debt["uncertain"] > UNCERTAIN_SECONDS
    return debt.get("ended", 0) < reload_started


def lock_file(fd: int) -> None:
    """Take the OS lock on the open lock file without waiting; OSError while another process holds it."""
    if os.name == "nt":
        os.lseek(fd, 0, os.SEEK_SET)
        msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
    else:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)


def unlock_file(fd: int) -> None:
    if os.name == "nt":
        os.lseek(fd, 0, os.SEEK_SET)
        msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
    else:
        fcntl.flock(fd, fcntl.LOCK_UN)


def write_record(path: Path, data: dict) -> None:
    """Replace a record file whole, through a temp file."""
    tmp = path.with_name(f"{path.name}.{os.getpid()}-{secrets.token_hex(4)}.tmp")
    tmp.write_text(json.dumps(data, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    os.replace(tmp, path)


def update_owed(host: str, change: Callable[[dict], object]) -> dict:
    """Apply change to host's debts in place, as one read-modify-write under the record's lock; returns them as they were."""
    def transaction(path: Path) -> dict:
        owed = owed_reloads()
        debts = owed.setdefault(host, {})
        before = json.loads(json.dumps(debts))
        change(debts)
        if debts != before:
            if not debts:
                owed.pop(host)
            write_record(path, owed)
        return before
    return locked(transaction)


def activations_path() -> Path:
    """The source host's record of the provider settings each host last activated: written and reloaded."""
    return reloads_path().with_name(ACTIVATIONS_FILE)


def activations() -> dict:
    """{host: digest of the provider settings its daemon last ran after a successful write and reload}."""
    path = activations_path()
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {}
    except (OSError, ValueError) as error:
        raise ReloadRecordError(f"unreadable activation record {path}: {error}") from error


def record_activation(host: str, digest: Optional[str]) -> None:
    """Record, or with None forget, the provider settings a host's daemon now runs."""
    def transaction(_path: Path) -> None:
        done = activations()
        if done.get(host) != digest:
            if digest is None:
                done.pop(host, None)
            else:
                done[host] = digest
            write_record(activations_path(), done)
    locked(transaction)


def activation_digest(config: dict, host: str, paseo_home: Optional[str] = None) -> str:
    """What a host's provider settings are, as its payload carries them, without the run's stamp and mode."""
    data = {k: v for k, v in payload(config, host, "", False, paseo_home).items() if k not in {"stamp", "dry_run"}}
    return hashlib.sha256(json.dumps(data, sort_keys=True).encode()).hexdigest()


def activation_problem(config: dict, host: dict) -> Optional[str]:
    """None when the host's daemon runs these provider settings: activated after a successful write and reload,
    with no reload owed or in flight since; else why not."""
    if owed_reloads().get(host["name"]):
        return "a provider reload is owed or in flight"
    if activations().get(host["name"]) != activation_digest(config, host["name"], host.get("paseo_home")):
        return "these provider settings have not been written and reloaded"
    return None


def locked(transaction: Callable[[Path], object]):
    """Run transaction(reload record path) as one read-modify-write under the records' lock; returns its result.

    Another sync holding the lock is waited for at most RELOADS_LOCK_SECONDS. Any failure, that timeout and the
    release included, is a ReloadRecordError; a failed release never replaces the transaction's own error, and
    closing the lock file releases the lock regardless.
    """
    path = reloads_path()
    lock = path.with_name(RELOADS_LOCK)
    deadline = time.monotonic() + RELOADS_LOCK_SECONDS
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        fd = os.open(lock, os.O_RDWR | os.O_CREAT, 0o600)
    except OSError as error:
        raise ReloadRecordError(f"cannot open the reload record lock {lock}: {error}") from error
    failed = True  # until the transaction completes; then a release error is this call's error
    try:
        while True:
            try:
                lock_file(fd)
                break
            except OSError as error:
                if time.monotonic() >= deadline:
                    raise ReloadRecordError(f"the reload record stayed locked for {RELOADS_LOCK_SECONDS}s by another "
                                            f"provider sync ({error.strerror}): {lock}") from error
                time.sleep(0.05)
        try:
            out = transaction(path)
        except OSError as error:
            raise ReloadRecordError(f"cannot write the provider records beside {path}: {error}") from error
        failed = False
    finally:
        # Unlock, then close, which releases the lock even when unlocking fails. A release error never
        # replaces an error already on its way out.
        release_error = None
        for release in (lambda: unlock_file(fd), lambda: os.close(fd)):
            try:
                release()
            except OSError as error:
                release_error = release_error or error
        if release_error and not failed:
            raise ReloadRecordError(f"cannot release the reload record lock {lock} ({release_error.strerror})"
                                    ) from release_error
    return out


def staged_payload(program: str, data: str) -> tuple[str, str]:
    """ASCII envelope and a short, cmd.exe-safe stdin reader with integrity gate.

    The reader holds no '!', which cmd.exe strips when delayed expansion is on, so the gate is a
    positive equality with the failure in its else branch.
    """
    raw = base64.b64encode(json.dumps([program, data]).encode()).decode()
    digest = hashlib.sha256(raw.encode()).hexdigest()
    boot = ("const r=require('fs').readFileSync(0,'utf8');"
            f"if(require('crypto').createHash('sha256').update(r).digest('hex')==='{digest}'){{"
            "const p=JSON.parse(Buffer.from(r,'base64').toString());"
            "process.argv[2]=p[1];"
            "eval(require('zlib').gunzipSync(Buffer.from(p[0],'base64')).toString())"
            "}else throw Error('provider transfer digest mismatch')")
    return raw, boot


def _env_map(value, where):
    if not isinstance(value, dict) or not all(
        isinstance(env, dict) and all(isinstance(k, str) and isinstance(v, str) for k, v in env.items())
        for env in value.values()
    ):
        raise fleet.FleetError(f"{where} must map provider names to string env objects")
    return value


def _providers(providers, where):
    if not isinstance(providers, dict):
        raise fleet.FleetError(f"{where} must be an object")
    for name, block in providers.items():
        models = block.get("models") if isinstance(block, dict) else None
        if name == 'antigravity' and isinstance(block, dict) and 'models' in block and models is None and block.get('enabled') is True:
            if any('model' in k.lower() and k != 'models' for k in block):
                raise fleet.FleetError('native antigravity cannot have other model overrides')
            continue
        if not isinstance(models, list) or not models:
            raise fleet.FleetError(f"providers.{name}.models must be a non-empty list")
        ids = set()
        for model in models:
            if not isinstance(model, dict): raise fleet.FleetError("model must be an object")
            model_id, label = model.get("id"), model.get("label")
            if not isinstance(model_id, str) or not model_id or model_id in ids:
                raise fleet.FleetError(f"providers.{name}: model ids must be unique non-empty strings")
            ids.add(model_id)
            # Picker labels are names only: no model IDs or version numbers.
            if not isinstance(label, str) or not label.strip() or re.search(r"\d", label) \
                    or model_id.lower() in label.lower():
                raise fleet.FleetError(f"providers.{name}.{model_id}: label {label!r} must be a name only")


def _advisor(value, where):
    """advisor: the fleet-wide switch for the Pi advisor tool, {"enabled": true|false}."""
    if not isinstance(value, dict) or set(value) != {"enabled"} or not isinstance(value["enabled"], bool):
        raise fleet.FleetError(f'{where} must be {{"enabled": true}} or {{"enabled": false}}')
    return value


def _disabled(value, where):
    """disabledProviders: distinct non-empty provider ids, none of them protected."""
    fleet._strings(value, where)
    if not all(value):
        raise fleet.FleetError(f"{where} must hold non-empty provider ids")
    protected = sorted(PROTECTED_PROVIDERS & set(value))
    if protected:
        raise fleet.FleetError(f"{where} cannot disable {protected}")
    return value


def _launch(value, where):
    """launch: per provider `tokenFiles` (env name to an owner-only file on the host) and `args` (leading flags)."""
    if not isinstance(value, dict):
        raise fleet.FleetError(f"{where} must be an object")
    fleet._keys(value, LAUNCH_PROVIDERS, where)
    for provider, settings in value.items():
        at = f"{where}.{provider}"
        if not isinstance(settings, dict):
            raise fleet.FleetError(f"{at} must be an object")
        fleet._keys(settings, {"tokenFiles", "args"}, at)
        token_files = settings.get("tokenFiles", {})
        if not isinstance(token_files, dict):
            raise fleet.FleetError(f"{at}.tokenFiles must map env names to files")
        for key, path in token_files.items():
            if not re.fullmatch(r"[A-Z_][A-Z0-9_]*", key):
                raise fleet.FleetError(f"{at}.tokenFiles: {key!r} must be an env name")
            if not isinstance(path, str) or not re.match(r"~[\\/]|/|[A-Za-z]:[\\/]", path) \
                    or re.search(r"[\x00-\x1f]", path):
                raise fleet.FleetError(f"{at}.tokenFiles.{key} must be an absolute path or start with ~/ or ~\\")
        args = settings.get("args", [])
        if not isinstance(args, list) or not all(isinstance(a, str) and a and not re.search(r"[\x00-\x1f]", a)
                                                 for a in args):
            raise fleet.FleetError(f"{at}.args must be a list of non-empty strings")


def launch_for(config: dict, host: str) -> dict:
    """A host's launch settings: a host provider entry replaces the default one; empty entries are dropped."""
    merged = {**config.get("launch", {}), **config.get("hosts", {}).get(host, {}).get("launch", {})}
    return {provider: {k: v for k, v in settings.items() if v} for provider, settings in merged.items()
            if any(settings.values())}


def effective(config: dict, host: str) -> tuple[dict, list]:
    """A host's provider blocks and disabled ids: host providers overlay the default, a host list replaces it."""
    settings = config.get("hosts", {}).get(host, {})
    return ({**config["providers"], **settings.get("providers", {})},
            list(settings.get("disabledProviders", config.get("disabledProviders", []))))


def _isolated(value, where):
    """pi.isolated: an opt-in second Pi provider with no MCP, optionally under a macOS sandbox profile."""
    if not isinstance(value, dict):
        raise fleet.FleetError(f"{where} must be an object")
    fleet._keys(value, {"providerId", "sandboxProfile", "sandboxProfileRoot"}, where)
    provider_id = value.get("providerId", ISOLATED_DEFAULT_ID)
    if not isinstance(provider_id, str) or not PROVIDER_ID.fullmatch(provider_id) \
            or provider_id in PASEO_BUILTIN_PROVIDERS:
        raise fleet.FleetError(f"{where}.providerId must be a lowercase provider id other than the main Pi "
                               f"provider and every Paseo built-in ({', '.join(sorted(PASEO_BUILTIN_PROVIDERS))})")
    if "sandboxProfile" in value and "sandboxProfileRoot" in value:
        raise fleet.FleetError(f"{where} takes sandboxProfile or sandboxProfileRoot, not both")
    for key in ("sandboxProfile", "sandboxProfileRoot"):
        path = value.get(key)
        if key in value and (not isinstance(path, str) or not re.match(r"/|~/", path) or re.search(r"[\x00-\x1f%]", path)):
            raise fleet.FleetError(f"{where}.{key} must be an absolute path or start with ~/")


def isolated_id(pi: Optional[dict]) -> Optional[str]:
    """The isolated Pi provider id a host's effective pi block asks for, or None."""
    if not pi or "isolated" not in pi:
        return None
    return pi["isolated"].get("providerId", ISOLATED_DEFAULT_ID)


def _pi(value, where):
    if not isinstance(value, dict): raise fleet.FleetError(f"{where} must be an object")
    fleet._keys(value, {"root", "runtime", "catalogSources", "defaultSourceProvider", "catalogOnly", "claudeApiKeyRoute", "labelOrder", "contextWindows", "maxTokens", "options", "isolated", "excludeDirectPickerIds"}, where)
    if "isolated" in value:
        if value.get("catalogOnly") is True:
            raise fleet.FleetError(f"{where}.isolated needs a Pi runtime, not catalogOnly")
        _isolated(value["isolated"], f"{where}.isolated")
    # Paseo's provider options for the generated Pi row (agents.providers.pi.options); Paseo validates the fields.
    if "options" in value and not isinstance(value["options"], dict): raise fleet.FleetError(f"{where}.options must be an object")
    if value.get('catalogOnly') is True:
        if 'root' in value or 'runtime' in value: raise fleet.FleetError('catalogOnly cannot configure a Pi runtime')
        fleet._strings(value.get('catalogSources', ['claude', 'codex']), f'{where}.catalogSources')
        return
    if 'catalogOnly' in value and not isinstance(value['catalogOnly'], bool): raise fleet.FleetError('catalogOnly must be boolean')
    if not isinstance(value.get("root"), str) or not isinstance(value.get("runtime"), dict):
        raise fleet.FleetError(f"{where} requires root and runtime")
    if "models" in value["runtime"]: raise fleet.FleetError("Pi models must derive from the shared catalog")
    fleet._strings(value.get("catalogSources", ["claude", "codex"]), f"{where}.catalogSources")


def load_config(path: Path, fleet_doc: dict) -> dict:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        raise fleet.FleetError(f"cannot read {path}: {error}") from error
    fleet._keys(data, CONFIG_KEYS, path.name)
    providers = data.get("providers")
    if not isinstance(providers, dict) or not providers:
        raise fleet.FleetError("providers must be a non-empty object")
    _providers(providers, "providers")
    if "pi" in data: _pi(data["pi"], "pi")
    if "advisor" in data: _advisor(data["advisor"], "advisor")
    if "disabledProviders" in data: _disabled(data["disabledProviders"], "disabledProviders")
    _env_map(data.get("env", {}), "env")
    if "launch" in data: _launch(data["launch"], "launch")
    scoped = {host["name"] for host in fleet.hosts_for(fleet_doc, "providers")}
    for name, settings in data.get("hosts", {}).items():
        if name not in scoped:
            raise fleet.FleetError(f"hosts.{name} is not a fleet host with the providers scope")
        fleet._keys(settings, HOST_KEYS, f"hosts.{name}")
        if "pi" in settings: _pi(settings["pi"], f"hosts.{name}.pi")
        if "disabledProviders" in settings:
            _disabled(settings["disabledProviders"], f"hosts.{name}.disabledProviders")
        fleet._strings(settings.get("disabledBundledSkills", []), f"hosts.{name}.disabledBundledSkills")
        _providers(settings.get("providers", {}), f"hosts.{name}.providers")
        _env_map(settings.get("env", {}), f"hosts.{name}.env")
        if "launch" in settings: _launch(settings["launch"], f"hosts.{name}.launch")
        if not isinstance(settings.get("inherit_env", True), bool):
            raise fleet.FleetError(f"hosts.{name}.inherit_env must be true or false")
        required = settings.get("required_env", {})
        if not isinstance(required, dict) or not all(
            isinstance(keys, list) and all(isinstance(k, str) for k in keys) for keys in required.values()
        ):
            raise fleet.FleetError(f"hosts.{name}.required_env must map providers to lists of env names")
    os_by_host = {host["name"]: host.get("os") for host in fleet_doc["hosts"]}
    for name in sorted(scoped):
        providers, disabled = effective(data, name)
        both = sorted(set(providers) & set(disabled))
        if both:
            raise fleet.FleetError(f"{name}: {both} both pinned in providers and listed in disabledProviders")
        pi = data.get("hosts", {}).get(name, {}).get("pi", data.get("pi"))
        iso = isolated_id(pi)
        settings = data.get('hosts', {}).get(name, {})
        if 'retireAntigravityModels' in settings:
            digest = settings['retireAntigravityModels']
            if not isinstance(digest, str) or not re.fullmatch('[0-9a-f]{64}', digest) or \
                    providers.get('antigravity', {}).get('models', []) is not None:
                raise fleet.FleetError(f'{name}: retireAntigravityModels needs SHA-256 and native antigravity models:null')
        retire = settings.get('retireProviders', {})
        if not isinstance(retire, dict):
            raise fleet.FleetError(f'{name}: retireProviders must be an object')
        for key, digest in retire.items():
            if not PROVIDER_ID.fullmatch(key) or key in PASEO_BUILTIN_PROVIDERS | {'antigravity', 'cursor', 'acp'} or \
                    not isinstance(digest, str) or not re.fullmatch('[0-9a-f]{64}', digest):
                raise fleet.FleetError(f'{name}: retireProviders requires custom provider IDs and lowercase SHA-256 digests')
            if key in providers or key == iso or key in disabled or key in settings.get('required_env', {}) or \
                    key in settings.get('env', {}) or settings.get('inherit_env', True) and key in data.get('env', {}) or \
                    key in data.get('launch', {}) or key in settings.get('launch', {}):
                raise fleet.FleetError(f'{name}: cannot retire configured provider {key}')
        if iso and (iso in providers or iso in disabled):
            raise fleet.FleetError(f"{name}: pi.isolated.providerId {iso!r} is already a provider in providers "
                                   "or disabledProviders")
        if iso and os_by_host.get(name) != "macos":
            raise fleet.FleetError(f"{name}: pi.isolated needs a macos host: elsewhere /usr/bin/env is dynamically linked, so "
                                   "a per-agent LD_PRELOAD runs before its env scrub, and the sandbox is macOS only")
    return data


def payload(config: dict, host: str, stamp: str, dry_run: bool, paseo_home: Optional[str] = None) -> dict:
    settings = config.get("hosts", {}).get(host, {})
    env = {k: dict(v) for k, v in config.get("env", {}).items()} if settings.get("inherit_env", True) else {}
    for provider, values in settings.get("env", {}).items():
        env.setdefault(provider, {}).update(values)
    providers, disabled = effective(config, host)
    pi = settings.get("pi", config.get("pi"))
    if pi and not pi.get('catalogOnly') and 'advisor' in config and 'advisor' not in pi['runtime']:
        # The fleet-wide advisor switch goes into every Pi runtime.json; a host's own pi.runtime.advisor wins.
        pi = {**pi, 'runtime': {**pi['runtime'], 'advisor': config['advisor']}}
    generated = None
    mcp_servers = config.get('_mcpHosts', {}).get(host, [])
    strip = config.get('_stripBearerEnv', {}).get(host, [])
    launch = launch_for(config, host)
    # Codex reads an HTTP bearer only from its environment, so only its launch gets the MCP tokens; Claude Code and Pi
    # read each one when they connect (the Pi entries come from the merge, which knows this host's paths).
    if any(server['enabled'] for server in mcp_servers):
        launch['codex'] = {**launch.get('codex', {}), 'mcpTokens': True}
    if pi:
        sys.path.insert(0, str(Path(__file__).parent / 'pi'))
        from catalog import derive
        if pi.get('catalogOnly'):
            catalog = derive(providers, {**pi, 'root': 'catalog-only', 'runtime': {}})
            providers['pi'] = {'models': catalog['provider']['models']}
        else:
            generated = derive(providers, pi)
            providers['pi'] = generated['provider']
            env.setdefault('pi', {})['LOADOUT_PI_ROOT'] = pi['root']
        # Picker-only policy stays out of the Pi runtime and its shipped source payload.
        if 'excludeDirectPickerIds' in pi:
            excluded = pi['excludeDirectPickerIds']
            direct = {name + '/' + model['id'] for name, cfg in pi.get('runtime', {}).get('directProviders', {}).items()
                      for model in cfg['models']}
            if not isinstance(excluded, list) or not all(isinstance(k, str) and k in direct for k in excluded) or \
                    len(set(excluded)) != len(excluded):
                raise ValueError('excludeDirectPickerIds must list distinct qualified direct model IDs')
            providers['pi']['models'] = [row for row in providers['pi']['models'] if row['id'] not in excluded]
        if 'options' in pi: providers['pi']['options'] = pi['options']
        iso = isolated_id(pi)
        if iso:
            # A second provider derived from Pi: no Persistent shim or picker option, and the same command plus the
            # isolation markers. They live in the command, not the env, because Paseo lets a per-agent request override
            # a provider's env but never its command. The merge never wraps this row in the MCP env launcher, so no
            # MCP bearer env or launch.pi setting reaches it, and Paseo's own tools are off for it.
            profile, profile_root = pi['isolated'].get('sandboxProfile'), pi['isolated'].get('sandboxProfileRoot')
            providers[iso] = {'extends': 'pi', 'label': 'Pi isolated', 'description': 'Pi with no MCP servers',
                              **providers['pi'], 'paseoTools': {'enabled': False},
                              'models': [{**row, 'thinkingOptions': [option for option in row['thinkingOptions']
                                                                    if option['id'] != 'persistent']}
                                         if row['id'] == 'fleet/gpt-6.3-astra' else row for row in providers['pi']['models']],
                              'command': [*ISOLATED_ENV_SCRUB, *providers['pi']['command'], '--loadout-isolated',
                                          *(['--loadout-sandbox-profile', profile] if profile else []),
                                          *(['--loadout-sandbox-root', profile_root] if profile_root else [])]}
    return {
        "pi": generated,
        "mcpServers": mcp_servers,
        "stripBearerEnv": strip,
        "mcp_env_launcher": (Path(__file__).parent / 'mcp_env.cjs').read_text() if mcp_servers or strip or launch else None,
        "launch": launch,
        "pi_files": ({f.name: f.read_text() for f in (Path(__file__).parent / 'pi').glob('*') if f.suffix in {'.py', '.mjs'}} if generated else {}),
        "host": host,
        "providers": providers,
        "disabled": disabled,
        **({"retireProviders": settings["retireProviders"]} if settings.get("retireProviders") else {}),
        **({"retireAntigravityModels": settings["retireAntigravityModels"]} if "retireAntigravityModels" in settings else {}),
        "env": env,
        "required_env": settings.get("required_env", {}),
        "stamp": stamp,
        "dry_run": dry_run,
        "config_path": None,
        # The host's paseo_home from hosts.json, or None for the default home; an inherited PASEO_HOME never counts.
        "paseo_home": paseo_home,
    }


class Runner:
    """Runs the merge program and the daemon reload on one host."""

    def __init__(self, host: dict, source_host: str, fleet_dir: Path):
        self.host = host
        self.name = host["name"]
        self.local = self.name == source_host
        offer = host.get("paseo_offer")
        self.offer_path = (fleet_dir / Path(offer).expanduser()) if offer else None
        self.mode = "local" if self.local else "ssh"
        self.paseo_home: Optional[str] = host.get("paseo_home")

    def base_env(self) -> dict:
        """No inherited daemon target: a local write and reload address this host's own daemon, never the one an
        agent session or a scratch daemon's PASEO_HOST names, so a reload elsewhere cannot pay this host's debt. The
        merge finds the host's paseo_home in its payload."""
        return fleet.daemon_env()

    def offer_env(self) -> dict:
        if self.offer_path is None or not self.offer_path.is_file():
            raise RuntimeError(f"missing pairing offer {self.offer_path}")
        return {**self.base_env(), "PASEO_HOST": self.offer_path.read_text(encoding="utf-8").strip()}

    def write(self, program: str, data: str) -> str:
        raw, boot = staged_payload(program, data)
        command = (["node", "-e", boot] if self.mode == "local" else
                   [*fleet.SSH_COMMAND, *fleet.SSH_OPTIONS, "--", self.name, f'node -e "{boot}"'])
        # Without the agent session's PASEO_HOME, the merge finds the host's own Paseo home.
        try:
            done = subprocess.run(command, input=raw, capture_output=True, text=True, env=self.base_env(),
                                  timeout=WRITE_TIMEOUT_SECONDS)
        except subprocess.TimeoutExpired:
            raise RuntimeError(f"timed out after {WRITE_TIMEOUT_SECONDS}s")
        if done.returncode and "@@LOADOUT-RESULT" not in done.stdout:
            raise RuntimeError(f"provider transport failed (exit {done.returncode})")
        return done.stdout + done.stderr

    def reload(self) -> str:
        """Reload the daemon the merge wrote for: the one the host's paseo_home names, or the default home's, or the
        one its pairing offer names."""
        if self.mode == "local":
            command = [*PASEO_COMMAND, "reload"]
            env = fleet.daemon_env(self.paseo_home)
        elif self.offer_path is not None:
            command = [*PASEO_COMMAND, "reload"]
            env = self.offer_env()
        else:
            result, output = fleet.run_node(self.name, False, RELOAD_JS, {}, RELOAD_TIMEOUT_SECONDS, self.paseo_home)
            error = output if result is None else result["error"]
            if error:
                raise RuntimeError(error.strip()[-300:] + "; the write above still stands")
            return "ok"
        try:
            done = subprocess.run(command, env=env, capture_output=True, text=True, timeout=RELOAD_TIMEOUT_SECONDS)
        except subprocess.TimeoutExpired:
            raise RuntimeError(f"timed out after {RELOAD_TIMEOUT_SECONDS}s; the write above still stands")
        if done.returncode != 0:
            raise RuntimeError((done.stderr.strip() or done.stdout.strip() or f"exit {done.returncode}")
                               + "; the write above still stands")
        return "ok"


def sync_host(runner: Runner, config: dict, program: str, stamp: str, dry_run: bool,
              emit: Callable[[str], None]) -> str:
    """Returns "same", "updated", "would update", or "FAILED".

    One provider operation runs per host at a time: its id stays marked running from before the write until
    its final record update after the reload decision, and a second operation that finds an id still running
    writes nothing. The final update removes the id when the operation owes nothing (a successful reload, or a
    write that changed nothing) or marks it ended, and a successful reload also removes the debts it pays (see
    paid_by). Every record change is its own short transaction, never held across the write or the reload,
    and a record error at any of them fails this host only.
    """
    name = f"{runner.name} ({runner.mode})"
    op = secrets.token_hex(16)
    mine = None  # this operation's id, while the record holds it marked running
    result = None
    write, reload = "did not run", "did not run"

    def claim(debts: dict) -> None:
        if not any(in_flight(debt) for debt in debts.values()):
            debts[op] = {"since": stamp, "running": now()}

    def settle(reload_started: Optional[float] = None) -> None:
        """The operation's final record update; reload_started is set after a successful reload."""
        nonlocal mine
        if not mine:
            return
        ended_at, key = now(), mine

        def change(debts: dict) -> None:
            if reload_started is not None:
                for other in [k for k in debts if k != key and paid_by(debts[k], reload_started)]:
                    debts.pop(other)
                debts.pop(key, None)
            elif result is not None and not result["wrote"]:
                debts.pop(key, None)  # nothing was written, so nothing is owed
            elif key in debts:
                # Owed until a later reload: an uncertain write (its result never came back) may still land.
                debts[key] = {"since": debts[key]["since"], ("uncertain" if result is None else "ended"): ended_at}
        update_owed(runner.name, change)
        mine = None

    try:
        if dry_run:
            owed = owed_since(owed_reloads().get(runner.name, {}))
        else:
            # Owed from before the write: it can land even when its result never comes back.
            before = update_owed(runner.name, claim)
            busy = [debt["since"] for debt in before.values() if in_flight(debt)]
            if busy:
                emit(f"{name}: FAILED, nothing written: another provider sync is in flight on {runner.name} "
                     f"(since {min(busy)}); an entry left by a killed run expires after "
                     f"{RELOADS_STALE_SECONDS // 3600} hours")
                return "FAILED"
            mine, owed = op, owed_since(before)
        try:
            data = payload(config, runner.name, stamp, dry_run, runner.paseo_home)
            output = runner.write(program, pack(json.dumps(data).encode()))
            result = parse_result(output)
        except (RuntimeError, OSError, ValueError, subprocess.SubprocessError) as error:
            write = "failed, though it may have landed"
            emit(f"{name}: write FAILED: {error}")
            settle()
            return "FAILED"
        write = ("may have landed (no result)" if result is None
                 else "changed the config" if result["wrote"] else "left the config unchanged")
        if result is None:
            emit(f"{name}: write FAILED: no result from the merge program: {output.strip()[-300:]}")
        elif result["error"]:
            emit(f"{name}: write FAILED: {result['error']}")
        else:
            state = "CHANGED" if result["changed"] else "unchanged"
            if dry_run and result["changed"]:
                state = "would change (dry run)"
            backup = f"; backup {result['backup']}" if result["backup"] else ""
            # Only the ids this run turns off; none, and no line part, when every listed row is already off.
            disabled = result.get("disabled") or []
            off = (f"; {'would disable' if dry_run else 'disabled'} [{', '.join(disabled)}]" if disabled else "")
            if result.get("removed"):
                off += f"; {'would remove' if dry_run else 'removed'} [{', '.join(result['removed'])}]"
            emit(f"{name}: write {state}; labels {'verified' if result['verified'] else 'MISMATCH'}; "
                 f"preserved [{', '.join(result['preserved'])}]{off}{backup}")
        if result and result.get('mcp'):
            emit(f"{name}: MCP " + '; '.join(result['mcp']))
        if result and result.get('launch'):
            emit(f"{name}: launch " + '; '.join(result['launch']))
        for error in (result or {}).get('prune_errors') or []:
            emit(f"{name}: {error}")
        if result is None or result["error"] or not result["verified"]:
            settle()
            return "FAILED"
        # Every sync checks selection, so a failed attempt needs no separate retry record.
        disabled_skills = config.get("hosts", {}).get(runner.name, {}).get("disabledBundledSkills")
        skills_changed = skills_owed = False
        if disabled_skills is not None:
            try:
                selection, error = fleet.run_node(runner.name, runner.local, RELOAD_JS,
                                                  {"disabledBundledSkills": disabled_skills, "dryRun": dry_run},
                                                  RELOAD_TIMEOUT_SECONDS, runner.paseo_home)
                if selection is None or selection.get("error"):
                    raise RuntimeError(error if selection is None else selection["error"])
                skills_changed = selection["changed"]
                emit(f"{name}: Paseo skills {selection['state']}; selected {selection['skills']}")
                if selection.get("skipped"):
                    emit(f"{name}: skipped unknown Paseo skills {selection['skipped']}")
            except (RuntimeError, OSError, ValueError, subprocess.SubprocessError) as error:
                skills_owed = True
                emit(f"{name}: Paseo skills owed: {error}; the next run retries selection")
        retry = f" (owed since {owed})" if owed else ""
        if dry_run:
            emit(f"{name}: reload{retry} skipped (dry run)" + ("; the real run retries it" if owed else ""))
            return "would update" if result["changed"] or skills_changed or skills_owed or owed else "same"
        digest = activation_digest(config, runner.name, runner.paseo_home)
        reload_started = now()
        try:
            reload = "failed"
            emit(f"{name}: reload{retry} {runner.reload()}")
            reload = "succeeded"
        except (RuntimeError, OSError, subprocess.SubprocessError) as error:
            # Decided on the record as it is now: any id but this operation's means a reload is still owed.
            others = [key for key in update_owed(runner.name, lambda debts: None) if key != mine]
            settle()
            if not result["changed"] and not others:
                # Nothing was written and no other debt waits on a reload, so the daemon's config is current.
                # An unchanged file is no proof of what the daemon loaded, so no activation is recorded: an
                # earlier one for these settings stands, and without one routing removal stays held.
                emit(f"{name}: reload warning (config unchanged, not a failure): {error}")
                if skills_owed:
                    return "FAILED"
                return "updated" if skills_changed else "same"
            emit(f"{name}: reload{retry} FAILED: {error}; the next run retries it")
            return "FAILED"
        settle(reload_started)
        record_activation(runner.name, digest)
        if skills_owed:
            return "FAILED"
        return "updated" if result["changed"] or skills_changed or owed else "same"
    except (KeyboardInterrupt, SystemExit):
        # Interrupted (SIGTERM and SIGHUP arrive as SystemExit): keep the debt, marked ended, for the next run.
        try:
            settle()
        except ReloadRecordError:
            pass
        raise
    except ReloadRecordError as error:
        if write == "did not run":
            emit(f"{name}: FAILED, nothing written: {error}")
        else:
            emit(f"{name}: FAILED on the reload record: {error}; the write {write} and the reload {reload}, "
                 "so a reload may still be owed to this host")
        return "FAILED"


def merge_program() -> str:
    """The merge program, with remote_common.js ahead of it, packed."""
    return pack((fleet.COMMON_JS.read_text(encoding='utf-8') + '\n' + MERGE_JS.read_text(encoding='utf-8')).encode())


def load_for_hosts(fleet_doc: dict, fleet_dir: Path) -> dict:
    """The provider config with each host's MCP servers from client-config.json, as payload reads it."""
    config = load_config(fleet_dir / 'paseo-providers.json', fleet_doc)
    client_path = fleet_dir / 'client-config.json'
    if client_path.exists():
        import client_config
        import mcp_config
        clients = client_config.load_catalog(client_path, fleet_doc)
        config['_stripBearerEnv'] = {h['name']: clients.get('stripBearerEnv', [])
                                     for h in fleet.hosts_for(fleet_doc, 'client-config')}
        config['_mcpHosts'] = {h['name']: mcp_config.for_host(clients.get('mcpServers', {}), h)
                               for h in fleet_doc['hosts']}
    return config


def preflight(fleet_doc: dict, fleet_dir: Path, dry_run: bool) -> dict:
    """Load the provider config and the merge program once per sync."""
    config = load_for_hosts(fleet_doc, fleet_dir)
    return {"fleet_doc": fleet_doc, "fleet_dir": fleet_dir, "dry_run": dry_run,
            "config": config,
            "program": merge_program(), "stamp": datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")}


def run_host(state: dict, host: dict, emit: Callable[[str], None]) -> str:
    return sync_host(Runner(host, state["fleet_doc"]["source_host"], state["fleet_dir"]), state["config"],
                     state["program"], state["stamp"], state["dry_run"], emit)


def run(fleet_doc: dict, fleet_dir: Path, targets: list, dry_run: bool, emit: Callable[[str], None]) -> dict:
    state = preflight(fleet_doc, fleet_dir, dry_run)
    return {host["name"]: run_host(state, host, emit) for host in targets}


def main(argv: Optional[list] = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--dry-run", action="store_true", help="report changes without writing or reloading")
    parser.add_argument("--host", help="sync only this fleet host")
    args = parser.parse_args(argv)

    source = fleet.resolve()
    print(fleet.describe(source))
    if source.path is None:
        print("no fleet directory; nothing to sync", file=sys.stderr)
        return 1
    # Turn SIGTERM and SIGHUP into exits so an interrupted run still records the reload it may owe.
    for sig in (signal.SIGTERM, getattr(signal, "SIGHUP", None)):
        if sig is not None:
            signal.signal(sig, lambda number, _frame: sys.exit(128 + number))
    try:
        fleet_doc = fleet.load(source.path)
        targets = fleet.select(fleet_doc, "providers", args.host)
        print(f"providers: {source.path / 'paseo-providers.json'}")
        skipped = [host["name"] for host in fleet_doc["hosts"] if "providers" not in host["sync"]]
        if skipped and not args.host:
            print(f"skipped (no providers scope): {', '.join(skipped)}")
        statuses = run(fleet_doc, source.path, targets, args.dry_run, lambda line: print("  " + line, flush=True))
    except fleet.FleetError as error:
        print(f"invalid: {error}", file=sys.stderr)
        return 2 if isinstance(error, fleet.HostSelectionError) else 1
    return 1 if "FAILED" in statuses.values() else 0


if __name__ == "__main__":
    sys.exit(main())
