import type { FastifyInstance } from 'fastify';

// fetch 호출을 app.inject로 바꿔 주는 시험용 fetch. 호스트는 무시하고 path+query만 쓴다.
export function injectFetch(app: FastifyInstance): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : undefined;
    const u = new URL(req ? req.url : String(input));
    const method = ((init?.method ?? req?.method ?? 'GET') as string).toUpperCase();
    const headers: Record<string, string> = {};
    new Headers(init?.headers ?? req?.headers).forEach((v, k) => {
      headers[k] = v;
    });
    let payload: string | Buffer | undefined;
    const b = init?.body;
    if (typeof b === 'string') payload = b;
    else if (b instanceof Uint8Array) payload = Buffer.from(b);
    else if (b != null) payload = Buffer.from(await new Response(b as BodyInit).arrayBuffer());
    const res = await app.inject({ method: method as 'GET', url: u.pathname + u.search, headers, payload });
    const out = new Headers();
    Object.entries(res.headers).forEach(([k, v]) => {
      if (Array.isArray(v)) v.forEach((x) => out.append(k, x));
      else if (v !== undefined) out.set(k, String(v));
    });
    const nullBody = res.statusCode === 204 || res.statusCode === 304;
    return new Response(nullBody ? null : res.rawPayload, { status: res.statusCode, headers: out });
  }) as typeof fetch;
}
