import { getJson, post } from './client.js';
import { composeProject, containerName } from './normalize.js';

const INFRA_RE = /(postgres|mysql|mariadb|mongo|redis|valkey|rabbit|minio|elastic|memcached|pgbouncer)/i;

const isInfra = (container) => INFRA_RE.test(
  container.Labels?.['com.docker.compose.service'] || containerName(container),
);

/**
 * Start/stop/restart every container that belongs to a compose project.
 * Ordering is best-effort: dependencies start first, app containers stop first.
 *
 * `engine` is injectable ({ getJson, post }) so tests can drive this with a
 * fake engine; production callers use the real client. This module never
 * touches the snapshot cache; the caller invalidates it (invalidateState)
 * after a successful mutation.
 */
export async function projectAction(name, action, engine = { getJson, post }) {
  const all = await engine.getJson('/containers/json?all=1', { timeout: 10000 });
  const targets = all.filter((container) => composeProject(container) === name);
  if (!targets.length) return { ok: false, status: 404, error: `unknown project: ${name}` };

  let selected;
  if (action === 'start') selected = targets.filter((c) => c.State !== 'running');
  else if (action === 'stop') selected = targets.filter((c) => c.State === 'running' || c.State === 'paused');
  else if (action === 'restart') selected = targets.filter((c) => c.State === 'running');
  else return { ok: false, status: 400, error: `unknown action: ${action}` };

  if (!selected.length) {
    return { ok: true, status: 200, action, done: [], errors: [], skipped: targets.length };
  }

  const infra = selected.filter(isInfra);
  const apps = selected.filter((container) => !isInfra(container));
  const phases = action === 'stop' ? [apps, infra] : [infra, apps];

  const endpoint = (container) => {
    const id = encodeURIComponent(container.Id);
    if (action === 'start') return `/containers/${id}/start`;
    if (action === 'stop') return `/containers/${id}/stop?t=10`;
    return `/containers/${id}/restart?t=10`;
  };

  const done = [];
  const errors = [];

  for (const phase of phases) {
    if (!phase.length) continue;
    const results = await Promise.allSettled(
      phase.map((container) => engine.post(endpoint(container), { timeout: 60000 }).then(() => containerName(container))),
    );
    results.forEach((result) => {
      if (result.status === 'fulfilled') done.push(result.value);
      else errors.push(result.reason.message);
    });
  }

  return {
    ok: errors.length === 0,
    status: errors.length && !done.length ? 502 : 200,
    action,
    done,
    errors,
    skipped: targets.length - selected.length,
  };
}
