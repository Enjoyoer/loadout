// Test stand-in for Config's route-inputs publisher (decision 443a): builds ~/.config/opc/route-inputs.json (schema 1) from
// the raw producer files under HOME with the raw exported readers, the way the contract describes, and writes it owner-only.
// Tests call publishRouteInputs() after changing a raw file, as the publisher's next run would.
import { chmodSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { localServerId, readOwnerJson } from '../skills/orchestration/opc/scripts/agent-routing.mjs';
import {
  agyQuotaPath, devinReadyPath, evaluateAgyQuotaProjection, readModelHolds,
} from '../skills/orchestration/opc/scripts/agy-holds.mjs';
import { readRemoteTargets } from '../skills/orchestration/opc/scripts/remote-target.mjs';
import { parseRouteInputs, routeInputsPath } from '../skills/orchestration/opc/scripts/route-inputs.mjs';

const iso = ms => new Date(ms).toISOString();
const DEVIN_KEYS = ['as_of', 'expires_at', 'ready', 'retry_at'];

// The bundle object for these raw files at now; each section that does not validate on its own is published as null.
export function buildRouteInputs({ now = Date.now(), mainPmHoldTarget = localServerId() } = {}) {
  const routingDoc = readOwnerJson(join(homedir(), '.config', 'opc', 'routing.json'));
  const routing = routingDoc == null ? null : {
    antigravityFallback: routingDoc.antigravityFallback ?? null,
    replacementExcludedLaunchers: routingDoc.replacementExcludedLaunchers ?? null,
    cursorExcludedProjects: routingDoc.cursorExcludedProjects ?? null,
  };
  const devinDoc = readOwnerJson(devinReadyPath());
  const devin = devinDoc && JSON.stringify(Object.keys(devinDoc).sort()) === JSON.stringify(DEVIN_KEYS)
    ? { ready: devinDoc.ready, as_of: devinDoc.as_of, expires_at: devinDoc.expires_at } : null;
  const quotaDoc = readOwnerJson(agyQuotaPath());
  const quotaFresh = quotaDoc?.ok === true && Date.parse(quotaDoc.as_of) <= now && now < Date.parse(quotaDoc.expires_at);
  const agyQuota = quotaFresh ? { as_of: quotaDoc.as_of, expires_at: quotaDoc.expires_at,
    held: { ...evaluateAgyQuotaProjection(quotaDoc, now) } } : null;
  const holdsDoc = readModelHolds();
  const bundle = {
    schema: 1, published_at: iso(now - 1000), expires_at: iso(now + 299_000),
    routing, devin, agy_quota: agyQuota, agy_holds: holdsDoc ? { schema: holdsDoc.schema, holds: holdsDoc.holds } : null,
    main_pm_hold_target: mainPmHoldTarget ?? null, remote_targets: readRemoteTargets(),
  };
  const parsed = parseRouteInputs(JSON.stringify(bundle));
  for (const key of Object.keys(bundle)) if (parsed[key] === null) bundle[key] = null;
  return bundle;
}

// Writes the bundle (or the given text) atomically, owner-only, at the reader's path.
export function writeRouteInputs(content, path = routeInputsPath()) {
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, typeof content === 'string' ? content : JSON.stringify(content, null, 2) + '\n', { mode: 0o600 });
  chmodSync(temporary, 0o600);
  renameSync(temporary, path);
}

export const publishRouteInputs = options => {
  const bundle = buildRouteInputs(options);
  writeRouteInputs(bundle);
  return bundle;
};
