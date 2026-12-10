const routes = new Map([
  ['GET', /^\/api\/p0\/(?:workspace|network|applications)$/],
  ['POST', /^\/api\/p0\/(?:session|scenarios|maintenance|applications\/objective|agents(?:\/(?:[a-f0-9-]{36}\/)?versions(?:\/[0-9]{1,4}\.[0-9]{1,4}\/transition)?)?|incidents\/[a-f0-9-]{36}\/(?:acknowledge|investigate|resolve|triage)|remediations|remediations\/[a-f0-9-]{36}\/(?:approve|execute|cancel|escalate))$/i],
]);

export function createPulseProxy(baseUrl, viewerKey) {
  if (!baseUrl && !viewerKey) return null;
  if (!baseUrl || !viewerKey) throw new Error('Set both PULSE_API_URL and PULSE_VIEWER_KEY.');
  const base = new URL(baseUrl);
  if (base.protocol !== 'http:' || base.hostname !== '127.0.0.1' || base.username || base.password) {
    throw new Error('The P0 operations API must bind to local HTTP on 127.0.0.1.');
  }

  return async (request, url, port) => {
    if (!routes.get(request.method)?.test(url.pathname)) {
      return { status: 404, data: { detail: 'This local operations route was not found.' } };
    }
    const headers = {};
    let body;
    if (request.method === 'POST') {
      const origin = request.headers.origin;
      if (origin !== `http://127.0.0.1:${port}` && origin !== `http://localhost:${port}`) {
        return { status: 403, data: { detail: 'Open Signal on localhost to change the sandbox.' } };
      }
      if (request.headers['content-type'] !== 'application/json') {
        return { status: 415, data: { detail: 'The operations API accepts JSON only.' } };
      }
      body = '';
      for await (const chunk of request) {
        body += chunk;
        if (Buffer.byteLength(body) > 4096) {
          return { status: 413, data: { detail: 'The request is too large.' } };
        }
      }
      headers['Content-Type'] = 'application/json';
    }
    if (request.headers.authorization) headers.Authorization = request.headers.authorization;
    else if (request.method === 'GET') headers.Authorization = `Bearer ${viewerKey}`;

    const endpoint = new URL(url.pathname.replace('/api/p0', '/api/v1/p0') + url.search, base);
    try {
      const response = await fetch(endpoint, {
        method: request.method, headers, body, redirect: 'error', signal: AbortSignal.timeout(8000),
      });
      return { status: response.status, data: await response.json() };
    } catch {
      return { status: 503, data: { detail: 'The local Network Pulse API is unavailable.' } };
    }
  };
}
