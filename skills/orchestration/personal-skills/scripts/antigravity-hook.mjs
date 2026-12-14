// Native PreToolUse protocol only. Never echo input, exception text or guard findings.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [root, pin] = process.argv.slice(2);
const deny = reason => process.stdout.write(JSON.stringify({ decision: 'deny', reason }));
try {
  const event = JSON.parse(readFileSync(0, 'utf8'));
  const command = event.toolCall?.args?.CommandLine;
  const file = join(root, 'service-guard.mjs');
  if (event.toolCall?.name !== 'run_command' || typeof command !== 'string' ||
      createHash('sha256').update(readFileSync(file)).digest('hex') !== pin) throw Error();
  const { loadGuardConfig, check } = await import(pathToFileURL(file));
  const config = loadGuardConfig(join(root, 'runtime.json'));
  if (config.warning) throw Error();
  const verdict = await check(command, { protectedServices: config.protectedServices,
    cwd: event.toolCall.args.Cwd || event.cwd, shell: process.platform === 'win32' ? 'powershell' : 'posix' });
  if (verdict.block) deny('Refused by the fleet service guard.');
  else process.stdout.write(JSON.stringify({ decision: 'allow' }));
} catch {
  deny('Fleet service guard unavailable or invalid hook input.');
}
