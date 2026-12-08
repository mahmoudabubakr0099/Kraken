import http from 'node:http';

/**
 * The dashboard talks to the Docker Engine API directly, never by scraping the
 * CLI. Transport is resolved once at startup:
 *
 *   - no DOCKER_HOST            -> Docker Desktop named pipe (Windows) or unix socket
 *   - DOCKER_HOST=tcp://h:p     -> remote/local engine over TCP
 *   - DOCKER_HOST=unix:///path  -> unix socket (e.g. when running inside WSL)
 *   - DOCKER_HOST=npipe:////./pipe/docker_engine
 *
 * That is what keeps the UI working if Docker Desktop is replaced by a plain
 * engine running inside WSL.
 */
export function resolveTransport() {
  const raw = process.env.DOCKER_HOST;
  if (!raw) {
    if (process.platform === 'win32') return { kind: 'pipe', socketPath: '\\\\.\\pipe\\docker_engine' };
    return { kind: 'unix', socketPath: '/var/run/docker.sock' };
  }
  if (raw.startsWith('tcp://')) {
    const url = new URL(raw);
    return { kind: 'tcp', host: url.hostname, port: Number(url.port || 2375) };
  }
  if (raw.startsWith('unix://')) {
    return { kind: 'unix', socketPath: raw.slice('unix://'.length) };
  }
  if (raw.startsWith('npipe://')) {
    const target = raw.slice('npipe://'.length).replace(/\//g, '\\');
    return { kind: 'pipe', socketPath: target };
  }
  throw new Error(`unsupported DOCKER_HOST: ${raw}`);
}

const transport = resolveTransport();

function request(method, pathname, { timeout = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    const options = { method, path: pathname, timeout };
    if (transport.kind === 'tcp') {
      options.host = transport.host;
      options.port = transport.port;
    } else {
      options.socketPath = transport.socketPath;
    }

    const req = http.request(options, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode >= 400) {
          reject(new Error(`docker ${res.statusCode} ${method} ${pathname}: ${body.slice(0, 240)}`));
          return;
        }
        resolve(body);
      });
    });

    req.on('timeout', () => req.destroy(new Error(`docker timeout: ${pathname}`)));
    req.on('error', reject);
    req.end();
  });
}

export async function getJson(pathname, options) {
  const body = await request('GET', pathname, options);
  return body ? JSON.parse(body) : null;
}

export function post(pathname, options) {
  return request('POST', pathname, options);
}

/**
 * Parse an engine response body. Docker returns JSON for almost everything,
 * but plain-text errors (and empty 204 bodies) are common too. Callers that
 * need the status code use the *Status helpers below so a 404/409 is data,
 * not an exception.
 */
function parseBody(raw) {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return { raw };
  }
}

/**
 * Same transport as request(), but resolves `{ status, body }` for every HTTP
 * status instead of rejecting on 4xx/5xx. Network and timeout errors still
 * reject so callers can map them to a 502/504.
 */
function requestRaw(method, pathname, { timeout = 15000, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined
      ? null
      : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');

    const options = { method, path: pathname, timeout };
    if (transport.kind === 'tcp') {
      options.host = transport.host;
      options.port = transport.port;
    } else {
      options.socketPath = transport.socketPath;
    }
    if (payload) {
      options.headers = {
        'content-type': 'application/json',
        'content-length': payload.length,
      };
    }

    const req = http.request(options, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        resolve({ status: res.statusCode, body: parseBody(Buffer.concat(chunks).toString('utf8')) });
      });
    });

    req.on('timeout', () => req.destroy(new Error(`docker timeout: ${pathname}`)));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/** GET returning `{ status, body }`; does not throw on 4xx/5xx. */
export function getJsonStatus(pathname, options) {
  return requestRaw('GET', pathname, options);
}

/** POST returning `{ status, body }`; does not throw on 4xx/5xx. */
export function postJson(pathname, options) {
  return requestRaw('POST', pathname, options);
}

export function describeTransport() {
  if (transport.kind === 'tcp') {
    return { kind: 'tcp', target: `tcp://${transport.host}:${transport.port}` };
  }
  return { kind: transport.kind, target: transport.socketPath };
}
