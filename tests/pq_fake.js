function meters(left = {}, ms = Date.now()) {
  const seconds = Math.floor(ms / 1000), providers = ['claude', 'codex'];
  return {
    schemaVersion: 1, snapshotStale: false, snapshotWrittenAt: ms,
    pools: providers.map(provider => ({provider, accounts: 1, staleAccounts: 0})),
    accounts: providers.map(provider => ({provider, plan: 'test', fresh: true,
      windows: (provider === 'claude' ? ['seven_day', 'seven_day_fable'] : ['seven_day']).map(id => ({
        id, state: 'live', fresh: true, observedAt: seconds, resetAt: seconds + 3600, measuredLeftPct: left[provider] ?? 50,
      })),
    })),
    quota: ['3p-5h', '3p-weekly', 'gemini-5h', 'gemini-weekly'].map(window => ({
      provider: 'agy', window, status: 'ok', used_pct: window.endsWith('5h') ? 50 : 100 - (left[window.startsWith('3p') ? 'agy' : 'gemini'] ?? 50),
      observed_at: ms, resets_at: ms + 3600000,
    })),
  };
}
