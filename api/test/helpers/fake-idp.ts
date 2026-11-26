import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { exportJWK, generateKeyPair, SignJWT, type JWTPayload, type KeyLike } from 'jose';

export type TokenRequest = { path: string; form: URLSearchParams };

// Local stand-in for a Google/Apple identity provider: serves a JWKS made with jose and a token endpoint
// whose reply the test sets. Listens on 127.0.0.1 only.
export class FakeIdp {
  requests: TokenRequest[] = [];
  tokenReply: { status: number; body: unknown } = { status: 200, body: {} };
  private server!: Server;
  private key!: KeyLike;
  readonly kid = 'test-kid-1';
  base = '';

  async start(): Promise<void> {
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    this.key = privateKey;
    const jwk = { ...(await exportJWK(publicKey)), kid: this.kid, alg: 'RS256', use: 'sig' };
    this.server = createServer(async (req, res) => {
      if (req.method === 'GET' && req.url === '/jwks') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ keys: [jwk] }));
        return;
      }
      if (req.method === 'POST' && (req.url === '/token' || req.url === '/revoke')) {
        this.requests.push({ path: req.url, form: new URLSearchParams(await readBody(req)) });
        res.writeHead(this.tokenReply.status, { 'content-type': 'application/json' }).end(JSON.stringify(this.tokenReply.body));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  // signs with the served key unless `foreignKey` is set (key the JWKS does not know)
  async idToken(claims: JWTPayload & { iss: string; aud: string; sub: string }, opts: { expiresIn?: string | number; foreignKey?: boolean } = {}): Promise<string> {
    const key = opts.foreignKey ? (await generateKeyPair('RS256')).privateKey : this.key;
    return new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256', kid: this.kid })
      .setIssuedAt()
      .setExpirationTime(opts.expiresIn ?? '10m')
      .sign(key);
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let s = '';
    req.setEncoding('utf8');
    req.on('data', (c: string) => (s += c));
    req.on('end', () => resolve(s));
    req.on('error', reject);
  });
}
