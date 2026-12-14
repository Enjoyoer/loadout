// Pi validates --thinking and clamps it before extensions run. Only an explicit
// Persistent launch loads this shim. Leave the ordinary effort ladder untouched.
import { registerHooks } from 'node:module';
import { dirname } from 'node:path';
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const chunks = pathToFileURL(dirname(realpathSync(process.argv[1])) + '/chunks/').href;
registerHooks({ load(url, context, next) {
  const result = next(url, context);
  if (!url.startsWith(chunks + 'chunk-')) return result;
  const source = Buffer.from(result.source).toString()
    .replace('VALID_THINKING_LEVELS=["off"', 'VALID_THINKING_LEVELS=["persistent","off"')
    .replace('function clampThinkingLevel(model2,level){', `$&if(level==="persistent"){
      if(model2.provider!=="fleet"||model2.id!=="gpt-6.3-astra")throw Error("Persistent requires Astra");
      return level
    }`);
  return { ...result, source };
} });
