// Apply a bundled skill selection or reload the provider config on this host’s Paseo daemon.
// Shipped by paseo_providers.py through fleet.run_node, whose prelude has already set that daemon target.
async function selectSkills(disabled, dryRun) {
  const fs = require('node:fs');
  const path = require('node:path');
  const { pathToFileURL } = require('node:url');
  const win = process.platform === 'win32';
  const cli = require('node:child_process').execFileSync(win ? 'where.exe' : 'which',
    [win ? 'paseo.cmd' : 'paseo'], { encoding: 'utf8' }).trim().split(/\r?\n/)[0];
  // Windows npm shims and pinned launchers both point at the CLI's bin script.
  let entry = fs.realpathSync(cli);
  if (win) {
    const bin = fs.readFileSync(cli, 'utf8').match(/"([^"\r\n]*node_modules[\\/]@getpaseo[\\/]cli[\\/]bin[\\/]paseo)"/i);
    if (!bin) throw Error('Cannot locate Paseo SDK from CLI');
    entry = bin[1].replace(/^%(?:~dp0|dp0%)/i, () => path.dirname(cli) + path.sep);
  }
  const sdk = require('node:module').createRequire(entry);
  const load = name => import(pathToFileURL(sdk.resolve(name)).href);
  const { createHostClient } = await load('@getpaseo/client/node');
  const control = await load('@getpaseo/server/daemon-control');
  const home = control.resolvePaseoHome(process.env);
  const { listen } = await control.waitForDaemonReady(home, { timeoutMs: 10000 });
  const client = createHostClient(listen, {
    clientId: 'cid_' + require('node:crypto').randomUUID().replaceAll('-', ''), clientType: 'cli',
    appVersion: sdk('../package.json').version, reconnect: { enabled: false },
    localCredential: () => control.readLocalCredentialForTarget(home, listen) ?? undefined,
  });
  try {
    await client.connect();
    const current = await client.getAgentSkillsStatus();
    if (!current.available.length) throw Error('Empty Paseo skill catalog');
    const skipped = disabled.filter(name => !current.available.includes(name));
    const removals = disabled.filter(name => current.available.includes(name));
    const skills = current.available.filter(name => !disabled.includes(name)).sort();
    const matches = status => status.selection.mode === 'custom' &&
      JSON.stringify(status.selection.skills) === JSON.stringify(skills) && status.ops.length === 0;
    const changed = !matches(current);
    if (changed && !dryRun) {
      // Startup maintenance intentionally never removes unselected installed copies.
      const saved = await client.saveAgentSkillsSelection({ mode: 'custom', skills }, removals);
      if (saved.confirmationRequired || !matches(await client.getAgentSkillsStatus()))
        throw Error('Paseo skill selection not confirmed or not converged');
    }
    return { changed, skills, skipped, state: !changed ? 'unchanged' : dryRun ? 'would change' : 'updated' };
  } finally {
    await client.close();
  }
}

const request = JSON.parse(require('zlib').gunzipSync(Buffer.from(process.argv[2], 'base64')));
if (request.disabledBundledSkills) {
  selectSkills(request.disabledBundledSkills, request.dryRun)
    .catch(error => ({ error: 'Cannot verify bundled skill selection: ' + (error.message || error) }))
    .then(result => process.stdout.write('\n@@LOADOUT-RESULT ' + JSON.stringify(result) + ' @@END\n'));
} else {
  const { spawnSync } = require("child_process");
  // Test-only hook: LOADOUT_TEST_PASEO is a JSON [interpreter, fake script] run in place of paseo, as argv without a
  // shell. It is never set outside tests.
  const testPaseo = process.env.LOADOUT_TEST_PASEO;
  const options = { encoding: "utf8", timeout: 85000 };
  // Windows ships the CLI as an npm .cmd shim, which only runs through a shell; the command is a constant.
  const done = testPaseo ? spawnSync(JSON.parse(testPaseo)[0], [JSON.parse(testPaseo)[1], "reload"], options)
    : process.platform === "win32" ? spawnSync("paseo reload", { ...options, shell: true })
    : spawnSync("paseo", ["reload"], options);
  const error = done.status === 0 ? null : String(done.stderr || "").trim() || String(done.stdout || "").trim()
    || String(done.error || "exit " + done.status);
  process.stdout.write("\n@@LOADOUT-RESULT " + JSON.stringify({ error }) + " @@END\n");
}
