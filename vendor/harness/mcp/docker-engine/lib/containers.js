import { getJson, getJsonStatus, postJson } from './client.js';

/**
 * Container mutation service.
 *
 * All engine access goes through the injected `engine`:
 *   { getJson(path, opts), getJsonStatus(path, opts), postJson(path, opts) }
 *
 * `getJsonStatus`/`postJson` resolve `{ status, body }` for 4xx/5xx (they only
 * reject on transport/timeout errors), so expected engine outcomes are mapped
 * to plain result objects instead of exceptions.
 *
 * Result shape:
 *   { ok, status, action, id?, name?, previousName?, changed?, state?,
 *     warnings?, error?, code? }
 */

const SIX_MIB = 6 * 1024 * 1024;

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

const RESTART_POLICY_NAMES = new Set(['no', 'always', 'unless-stopped', 'on-failure']);

const PATCH_FIELDS = {
  memory: 'Memory',
  memorySwap: 'MemorySwap',
  memoryReservation: 'MemoryReservation',
  nanoCpus: 'NanoCpus',
  cpuShares: 'CpuShares',
  cpuPeriod: 'CpuPeriod',
  cpuQuota: 'CpuQuota',
  cpusetCpus: 'CpusetCpus',
  pidsLimit: 'PidsLimit',
};

const ALLOWED_PATCH_KEYS = new Set([...Object.keys(PATCH_FIELDS), 'restartPolicy']);

/** Docker inspect names come back with a leading slash. */
function cleanName(name) {
  return String(name || '').replace(/^\//, '');
}

function bodyMessage(body) {
  if (!body) return '';
  if (typeof body === 'string') return body;
  if (typeof body.raw === 'string') return body.raw;
  if (typeof body.message === 'string') return body.message;
  try {
    return JSON.stringify(body);
  } catch {
    return '';
  }
}

function isTimeout(error) {
  if (!error) return false;
  if (error.code === 'ETIMEDOUT' || error.name === 'TimeoutError') return true;
  return /timeout|timed out/i.test(String(error.message || error));
}

/**
 * Validate and normalise a container name.
 * Returns { ok, name? , error? }; `name` is the trimmed value.
 */
export function validateContainerName(name) {
  if (typeof name !== 'string') return { ok: false, error: 'name must be a string' };

  const trimmed = name.trim();
  if (trimmed.length < 2 || trimmed.length > 128) {
    return { ok: false, error: 'name must be between 2 and 128 characters' };
  }
  if (!NAME_RE.test(trimmed)) {
    return { ok: false, error: 'name may contain only letters, digits, "_", "." and "-"' };
  }
  if (trimmed.includes('..')) {
    return { ok: false, error: 'name must not contain ".."' };
  }

  return { ok: true, name: trimmed };
}

/**
 * Validate a partial container update and map it to Docker Engine field names.
 * Returns { ok, body?, error? }. Only the allowlisted fields are accepted.
 */
export function validateUpdate(patch, current = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return { ok: false, error: 'patch must be an object' };
  }

  for (const key of Object.keys(patch)) {
    if (!ALLOWED_PATCH_KEYS.has(key)) {
      return { ok: false, error: `unknown field: ${key}` };
    }
  }

  const body = {};
  const invalid = (error) => ({ ok: false, error });
  const isInt = (value) => Number.isInteger(value);

  if ('memory' in patch) {
    const value = patch.memory;
    if (!isInt(value) || value < 0) return invalid('memory must be a non-negative integer');
    if (value !== 0 && value < SIX_MIB) {
      return invalid(`memory must be 0 or at least ${SIX_MIB} bytes (6 MiB)`);
    }
    body.Memory = value;
  }

  if ('memorySwap' in patch) {
    const value = patch.memorySwap;
    if (!isInt(value)) return invalid('memorySwap must be an integer');
    const memory = body.Memory;
    const valid = value === 0
      || value === -1
      || (memory !== undefined ? value >= memory : value >= 0);
    if (!valid) return invalid('memorySwap must be 0, -1, or at least memory');
    body.MemorySwap = value;
  }

  // Docker rejects raising Memory above a container's existing MemorySwap (0 on
  // containers created without limits) unless the same request also sends a swap
  // limit. Mirror Docker's own default of 2x memory so a memory-only update is
  // accepted; an explicit memorySwap in the patch always wins.
  if (body.Memory !== undefined && body.MemorySwap === undefined && body.Memory > 0) {
    body.MemorySwap = body.Memory * 2;
  }

  if ('memoryReservation' in patch) {
    const value = patch.memoryReservation;
    if (!isInt(value) || value < 0) {
      return invalid('memoryReservation must be a non-negative integer');
    }
    body.MemoryReservation = value;
  }

  if ('nanoCpus' in patch) {
    const value = patch.nanoCpus;
    if (!isInt(value) || value < 1e8) return invalid('nanoCpus must be an integer >= 100000000');
    body.NanoCpus = value;
  }

  if ('cpuShares' in patch) {
    const value = patch.cpuShares;
    if (!isInt(value) || value < 0 || value > 262144) {
      return invalid('cpuShares must be an integer between 0 and 262144');
    }
    body.CpuShares = value;
  }

  if ('cpuPeriod' in patch) {
    const value = patch.cpuPeriod;
    if (!isInt(value) || value < 0) return invalid('cpuPeriod must be a non-negative integer');
    body.CpuPeriod = value;
  }

  if ('cpuQuota' in patch) {
    const value = patch.cpuQuota;
    if (!isInt(value)) return invalid('cpuQuota must be an integer');
    body.CpuQuota = value;
  }

  if ('cpusetCpus' in patch) {
    const value = patch.cpusetCpus;
    if (typeof value !== 'string') return invalid('cpusetCpus must be a string');
    if (!/^[0-9,-]*$/.test(value.trim())) {
      return invalid('cpusetCpus may contain only digits, "," and "-"');
    }
    body.CpusetCpus = value.trim();
  }

  if ('pidsLimit' in patch) {
    const value = patch.pidsLimit;
    if (!isInt(value)) return invalid('pidsLimit must be an integer');
    if (value !== -1 && value < 0) return invalid('pidsLimit must be -1 or a non-negative integer');
    body.PidsLimit = value;
  }

  if ('restartPolicy' in patch) {
    const policy = patch.restartPolicy;
    if (!policy || typeof policy !== 'object' || Array.isArray(policy)) {
      return invalid('restartPolicy must be an object');
    }
    if (!RESTART_POLICY_NAMES.has(policy.name)) {
      return invalid('restartPolicy.name must be one of: no, always, unless-stopped, on-failure');
    }
    const retries = policy.MaximumRetryCount ?? policy.maximumRetryCount ?? 0;
    if (!isInt(retries) || retries < 0 || retries > 1000) {
      return invalid('restartPolicy.MaximumRetryCount must be between 0 and 1000');
    }
    body.RestartPolicy = { Name: policy.name, MaximumRetryCount: retries };
  }

  return { ok: true, body };
}

function clampStopTimeout(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 10;
  return Math.min(60, Math.max(1, Math.trunc(number)));
}

export function createContainerService(engine) {
  const failure = (action, status, code, error, extra = {}) => ({
    ok: false,
    status,
    action,
    ...(code ? { code } : {}),
    ...(error ? { error } : {}),
    ...extra,
  });

  const success = (action, extra = {}) => ({ ok: true, status: 200, action, ...extra });

  const inspect = async (ref) => {
    try {
      const response = await engine.getJsonStatus(
        `/containers/${encodeURIComponent(ref)}/json`,
        { timeout: 10000 },
      );

      if (response.status === 200 && response.body && typeof response.body.Id === 'string') {
        const state = response.body.State;
        return {
          ok: true,
          id: response.body.Id,
          name: cleanName(response.body.Name),
          state: typeof state === 'string' ? state : state && state.Status,
        };
      }
      if (response.status === 404) {
        return { ok: false, status: 404, code: 'container_not_found', error: 'container not found' };
      }
      return {
        ok: false,
        status: 502,
        code: 'engine_error',
        error: `inspect failed with status ${response.status}`,
      };
    } catch (error) {
      if (isTimeout(error)) {
        return { ok: false, status: 504, code: 'timeout', error: 'engine timeout' };
      }
      return {
        ok: false,
        status: 502,
        code: 'engine_error',
        error: String(error && error.message ? error.message : error),
      };
    }
  };

  const send = async (pathname, { timeout, body } = {}) => {
    try {
      const options = { timeout };
      if (body !== undefined) options.body = body;
      const response = await engine.postJson(pathname, options);
      return { status: response.status, body: response.body };
    } catch (error) {
      if (isTimeout(error)) {
        return { error: { status: 504, code: 'timeout', error: 'engine timeout' } };
      }
      return {
        error: {
          status: 502,
          code: 'engine_error',
          error: String(error && error.message ? error.message : error),
        },
      };
    }
  };

  const findNameConflict = async (id, name) => {
    try {
      const response = await engine.getJsonStatus('/containers/json?all=1', { timeout: 10000 });
      if (response.status !== 200 || !Array.isArray(response.body)) return null;

      const hit = response.body.find((container) => {
        if (!container || container.Id === id) return false;
        if (!Array.isArray(container.Names)) return false;
        return container.Names.some((candidate) => cleanName(candidate) === name);
      });
      return hit ? name : null;
    } catch {
      // A failed conflict lookup should not block the rename; the engine is
      // authoritative and will answer 409 if the name really is taken.
      return null;
    }
  };

  async function resolve(ref) {
    const current = await inspect(ref);
    if (!current.ok) {
      return failure('resolve', current.status, current.code, current.error);
    }
    return {
      ok: true,
      status: 200,
      action: 'resolve',
      id: current.id,
      name: current.name,
      state: current.state,
    };
  }

  async function rename(ref, name) {
    const validation = validateContainerName(name);
    if (!validation.ok) {
      return failure('rename', 400, 'invalid_name', validation.error);
    }
    const target = validation.name;

    const current = await inspect(ref);
    if (!current.ok) {
      return failure('rename', current.status, current.code, current.error);
    }
    if (target === current.name) {
      return failure('rename', 400, 'invalid_name', 'name is unchanged');
    }

    const conflict = await findNameConflict(current.id, target);
    if (conflict) {
      return failure('rename', 409, 'name_conflict', `name already in use: ${target}`, {
        existing: conflict,
      });
    }

    // NOTE: renaming a container does not rewrite Compose labels. The compose
    // project/service labels still point at the old name, so a later
    // `docker compose up` can create a second container with the old name.
    const sent = await send(
      `/containers/${encodeURIComponent(current.id)}/rename?name=${encodeURIComponent(target)}`,
      { timeout: 10000 },
    );
    if (sent.error) {
      return failure('rename', sent.error.status, sent.error.code, sent.error.error);
    }

    if (sent.status === 204) {
      return success('rename', {
        id: current.id,
        name: target,
        previousName: current.name,
        changed: true,
      });
    }
    if (sent.status === 409) {
      return failure('rename', 409, 'name_conflict', 'name already in use', { existing: target });
    }
    if (sent.status === 400) {
      return failure('rename', 400, 'invalid_name', bodyMessage(sent.body) || 'engine rejected the name');
    }
    if (sent.status === 404) {
      return failure('rename', 404, 'container_not_found', 'container not found');
    }
    return failure('rename', 502, 'engine_error', `rename failed with status ${sent.status}`);
  }

  async function start(ref) {
    const sent = await send(`/containers/${encodeURIComponent(ref)}/start`, { timeout: 60000 });
    if (sent.error) return failure('start', sent.error.status, sent.error.code, sent.error.error);

    if (sent.status === 204) return success('start', { changed: true });
    if (sent.status === 304) return success('start', { changed: false });
    if (sent.status === 409) {
      return failure('start', 409, 'invalid_state', bodyMessage(sent.body) || 'container is paused or being removed');
    }
    if (sent.status === 404) return failure('start', 404, 'container_not_found', 'container not found');
    if (sent.status === 500) {
      return failure('start', 502, 'engine_error', bodyMessage(sent.body) || 'engine error');
    }
    return failure('start', 502, 'engine_error', bodyMessage(sent.body) || `start failed with status ${sent.status}`);
  }

  async function stopOrRestart(action, ref, t) {
    const seconds = clampStopTimeout(t);
    const sent = await send(
      `/containers/${encodeURIComponent(ref)}/${action}?t=${seconds}`,
      { timeout: seconds * 1000 + 25000 },
    );
    if (sent.error) return failure(action, sent.error.status, sent.error.code, sent.error.error);

    if (sent.status === 204) return success(action, { changed: true });
    if (sent.status === 304) return success(action, { changed: false });
    if (sent.status === 404) return failure(action, 404, 'container_not_found', 'container not found');
    if (sent.status === 409) {
      return failure(action, 409, 'invalid_state', bodyMessage(sent.body) || 'invalid state');
    }
    if (sent.status === 500) {
      return failure(action, 502, 'engine_error', bodyMessage(sent.body) || 'engine error');
    }
    return failure(action, 502, 'engine_error', bodyMessage(sent.body) || `${action} failed with status ${sent.status}`);
  }

  const stop = (ref, t) => stopOrRestart('stop', ref, t);
  const restart = (ref, t) => stopOrRestart('restart', ref, t);

  async function pause(ref) {
    const current = await inspect(ref);
    if (!current.ok) return failure('pause', current.status, current.code, current.error);
    if (current.state !== 'running') {
      return failure('pause', 409, 'invalid_state', `container is ${current.state || 'not running'}`);
    }

    const sent = await send(`/containers/${encodeURIComponent(ref)}/pause`, { timeout: 10000 });
    if (sent.error) return failure('pause', sent.error.status, sent.error.code, sent.error.error);

    if (sent.status === 204) return success('pause', { changed: true });
    if (sent.status === 409) {
      return failure('pause', 409, 'invalid_state', bodyMessage(sent.body) || 'invalid state');
    }
    if (sent.status === 404) return failure('pause', 404, 'container_not_found', 'container not found');
    return failure('pause', 502, 'engine_error', bodyMessage(sent.body) || `pause failed with status ${sent.status}`);
  }

  async function unpause(ref) {
    const current = await inspect(ref);
    if (!current.ok) return failure('unpause', current.status, current.code, current.error);
    if (current.state !== 'paused') {
      return failure('unpause', 409, 'invalid_state', `container is ${current.state || 'not paused'}`);
    }

    const sent = await send(`/containers/${encodeURIComponent(ref)}/unpause`, { timeout: 10000 });
    if (sent.error) return failure('unpause', sent.error.status, sent.error.code, sent.error.error);

    if (sent.status === 204) return success('unpause', { changed: true });
    if (sent.status === 500 && /is not paused/i.test(bodyMessage(sent.body))) {
      // Docker reports an already-running container this way on some versions.
      return success('unpause', { changed: false, note: 'already_running' });
    }
    if (sent.status === 500) {
      return failure('unpause', 502, 'engine_error', bodyMessage(sent.body) || 'engine error');
    }
    if (sent.status === 409) {
      return failure('unpause', 409, 'invalid_state', bodyMessage(sent.body) || 'invalid state');
    }
    if (sent.status === 404) return failure('unpause', 404, 'container_not_found', 'container not found');
    return failure('unpause', 502, 'engine_error', bodyMessage(sent.body) || `unpause failed with status ${sent.status}`);
  }

  async function update(ref, patch) {
    const validation = validateUpdate(patch);
    if (!validation.ok) {
      return failure('update', 400, 'invalid_patch', validation.error);
    }

    const sent = await send(`/containers/${encodeURIComponent(ref)}/update`, {
      timeout: 15000,
      body: validation.body,
    });
    if (sent.error) return failure('update', sent.error.status, sent.error.code, sent.error.error);

    if (sent.status === 200 || sent.status === 201) {
      const raw = sent.body && (sent.body.Warnings ?? sent.body.warnings);
      const warnings = Array.isArray(raw) ? raw : [];
      return success('update', { changed: true, warnings });
    }
    if (sent.status === 400) {
      return failure('update', 400, 'invalid_patch', bodyMessage(sent.body) || 'engine rejected the patch');
    }
    if (sent.status === 404) return failure('update', 404, 'container_not_found', 'container not found');
    if (sent.status === 409) {
      return failure('update', 409, 'conflict', bodyMessage(sent.body) || 'update conflict');
    }
    return failure('update', 502, 'engine_error', bodyMessage(sent.body) || `update failed with status ${sent.status}`);
  }

  return { resolve, rename, start, stop, restart, pause, unpause, update };
}

export const containerService = createContainerService({ getJson, getJsonStatus, postJson });
