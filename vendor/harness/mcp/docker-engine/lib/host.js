import { run } from './exec.js';
import { createCache } from './cache.js';

const cache = createCache(60000);

/**
 * Host disk usage, optional and Windows-only. The dashboard still works without
 * it, so every failure resolves to null.
 */
export function hostInfo() {
  return cache.get(async () => {
    if (process.platform !== 'win32') return null;

    const script = [
      '$disk = Get-PSDrive -Name C',
      '[pscustomobject]@{',
      '  free = [double]$disk.Free',
      '  total = [double]($disk.Free + $disk.Used)',
      '} | ConvertTo-Json -Compress',
    ].join('\n');

    const result = await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 8000 });
    if (!result.ok) return null;

    let parsed;
    try {
      parsed = JSON.parse(result.stdout.trim() || '{}');
    } catch {
      return null;
    }

    const free = Number(parsed.free);
    const total = Number(parsed.total);
    if (!Number.isFinite(free) || !Number.isFinite(total) || total <= 0) return null;

    return { disk: { free, total } };
  });
}
