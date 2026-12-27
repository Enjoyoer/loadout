const { readdir, stat } = await import('node:fs/promises');

export async function chromeClient(root) {
  const versions = (await readdir(root, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && /^\d+(\.\d+)*$/.test(entry.name))
    .map(entry => entry.name)
    .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
  let pluginPath;
  for (const version of versions) {
    const client = new URL([version, 'scripts', 'browser-client.mjs'].join('/'), root);
    const file = await stat(client).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (file?.isFile()) { pluginPath = client.href; break; }
  }
  if (!pluginPath) throw new Error('No installed Codex chrome client; no browser list available');
  return pluginPath;
}
