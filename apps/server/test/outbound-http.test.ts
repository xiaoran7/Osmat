/**
 * Outbound HTTP/HTTPS Proxy CONNECT TLS & Redirect Handling Tests (`outbound-http.test.ts`).
 * Author: Tanner
 */
import { createSign, generateKeyPairSync, randomBytes } from 'node:crypto';
import { getEventListeners } from 'node:events';
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { connect as netConnect, type AddressInfo } from 'node:net';
import { getCACertificates, setDefaultCACertificates, type TLSSocket } from 'node:tls';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createProxyAwareServerFetch, requestViaFreshNodeHttp } from '../src/outbound-http.js';

function derLen(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  const bytes: number[] = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}

function derSeq(...items: Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items));
}

function derSet(...items: Buffer[]): Buffer {
  return derTag(0x31, Buffer.concat(items));
}

function derOid(oid: string): Buffer {
  const parts = oid.split('.').map((p) => Number.parseInt(p, 10));
  const out: number[] = [parts[0]! * 40 + parts[1]!];
  for (let i = 2; i < parts.length; i += 1) {
    let val = parts[i]!;
    const enc = [val & 0x7f];
    val >>>= 7;
    while (val > 0) {
      enc.unshift((val & 0x7f) | 0x80);
      val >>>= 7;
    }
    out.push(...enc);
  }
  return derTag(0x06, Buffer.from(out));
}

function derInt(bytes: Buffer): Buffer {
  const padded = (bytes[0]! & 0x80) !== 0 ? Buffer.concat([Buffer.from([0x00]), bytes]) : bytes;
  return derTag(0x02, padded);
}

function derBitString(bytes: Buffer): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([0x00]), bytes]));
}

function derUtcTime(date: Date): Buffer {
  const pad = (n: number) => String(n).padStart(2, '0');
  const s =
    pad(date.getUTCFullYear() % 100) +
    pad(date.getUTCMonth() + 1) +
    pad(date.getUTCDate()) +
    pad(date.getUTCHours()) +
    pad(date.getUTCMinutes()) +
    pad(date.getUTCSeconds()) +
    'Z';
  return derTag(0x17, Buffer.from(s, 'ascii'));
}

function generateSelfSignedIpCert(ipBytesList: Buffer[]): { certPem: string; keyPem: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;

  const sigAlg = derSeq(derOid('1.2.840.10045.4.3.2')); // ecdsa-with-SHA256
  const serial = derInt(Buffer.concat([Buffer.from([0x01]), randomBytes(8)]));
  const name = derSeq(derSet(derSeq(derOid('2.5.4.3'), derTag(0x0c, Buffer.from('203.0.113.10', 'utf8')))));
  const now = new Date();
  const validity = derSeq(
    derUtcTime(new Date(now.getTime() - 60_000)),
    derUtcTime(new Date(now.getTime() + 86_400_000)),
  );
  const sanExt = derSeq(
    derOid('2.5.29.17'),
    derTag(0x04, derSeq(...ipBytesList.map((ip) => derTag(0x87, ip)))),
  );
  const basicConstraintsExt = derSeq(
    derOid('2.5.29.19'),
    derTag(0x01, Buffer.from([0xff])),
    derTag(0x04, derSeq(derTag(0x01, Buffer.from([0xff])))),
  );
  const extensions = derTag(0xa3, derSeq(basicConstraintsExt, sanExt));
  const tbs = derSeq(derTag(0xa0, derInt(Buffer.from([0x02]))), serial, sigAlg, name, validity, name, spki, extensions);

  const signer = createSign('sha256');
  signer.update(tbs);
  const sig = signer.sign(privateKey);
  const certDer = derSeq(tbs, sigAlg, derBitString(sig));
  const b64 = certDer.toString('base64').replace(/(.{64})/g, '$1\n').trim();
  return { certPem: `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`, keyPem };
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

describe('outbound-http: CONNECT TLS host verification and proxy redirect handling', () => {
  const originalDefaultCas = getCACertificates('default');
  const savedEnv: Record<string, string | undefined> = {};
  const cleanups: Array<() => Promise<void>> = [];

  let tlsPort = 0;
  let proxyPort = 0;
  let directPort = 0;
  let observedSni: Array<string | false | undefined> = [];
  let proxyLog: Array<{ method: string; url: string; headers: Record<string, string | string[] | undefined>; body: string }> = [];
  let directHits = 0;
  let streamRedirectAbortedCount = 0;
  const streamRedirectCloseWaiters: Array<() => void> = [];
  const waitForStreamRedirectAborts = async (expectedCount: number): Promise<void> => {
    while (streamRedirectAbortedCount < expectedCount) {
      await new Promise<void>((resolve) => {
        streamRedirectCloseWaiters.push(resolve);
      });
    }
  };

  beforeAll(async () => {
    // IPv4 203.0.113.10 + IPv6 2001:db8::1 (RFC 5737 / RFC 3849 documentation IPs, not bypassed by shouldBypassProxy)
    const ipv4 = Buffer.from([203, 0, 113, 10]);
    const ipv6 = Buffer.from([0x20, 0x01, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
    const { certPem, keyPem } = generateSelfSignedIpCert([ipv4, ipv6]);
    setDefaultCACertificates([...originalDefaultCas, certPem]);

    const tlsServer = createHttpsServer({ cert: certPem, key: keyPem }, (req, res) => {
      const tlsSocket = req.socket as TLSSocket;
      observedSni.push(tlsSocket.servername);
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(req.url === '/ipv6-ok' ? 'TLS_IPV6_OK' : 'TLS_IP_OK');
    });
    await new Promise<void>((r) => tlsServer.listen(0, '127.0.0.1', () => r()));
    tlsPort = (tlsServer.address() as AddressInfo).port;
    cleanups.push(() => {
      tlsServer.closeAllConnections();
      return new Promise<void>((r) => tlsServer.close(() => r()));
    });

    const directServer = createHttpServer((req, res) => {
      directHits += 1;
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(`DIRECT_OK:${req.url}`);
    });
    await new Promise<void>((r) => directServer.listen(0, '127.0.0.1', () => r()));
    directPort = (directServer.address() as AddressInfo).port;
    cleanups.push(() => {
      directServer.closeAllConnections();
      return new Promise<void>((r) => directServer.close(() => r()));
    });

    const proxyServer = createHttpServer(async (req: IncomingMessage, res: ServerResponse) => {
      const body = await readBody(req);
      const fullUrl = req.url ?? '';
      proxyLog.push({ method: req.method ?? 'GET', url: fullUrl, headers: { ...req.headers }, body });
      const parsed = new URL(fullUrl);

      if (parsed.pathname === '/start') {
        res.writeHead(302, { Location: '/final' });
        res.end('redirecting');
        return;
      }
      if (parsed.pathname === '/stream-redirect' || parsed.pathname === '/stream-redirect-bad-scheme') {
        const targetLocation = parsed.pathname === '/stream-redirect' ? '/final' : 'file:///etc/passwd';
        res.writeHead(302, { Location: targetLocation, 'Transfer-Encoding': 'chunked' });
        res.write('still-open-redirect-body');
        // Intentionally leave the response open to verify cancel() destroys the stream and socket immediately
        res.once('close', () => {
          if (!res.writableEnded) {
            streamRedirectAbortedCount += 1;
            const waiters = streamRedirectCloseWaiters.splice(0);
            for (const wake of waiters) wake();
          }
        });
        return;
      }
      if (parsed.pathname === '/final') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('PROXY_REDIRECT_OK');
        return;
      }
      if (parsed.pathname.startsWith('/loop-20/')) {
        const step = Number.parseInt(parsed.pathname.slice('/loop-20/'.length), 10);
        if (step < 20) {
          res.writeHead(302, { Location: `/loop-20/${step + 1}` });
          res.end();
        } else {
          res.writeHead(200, { 'Content-Type': 'text/plain' });
          res.end('LOOP_20_OK');
        }
        return;
      }
      if (parsed.pathname.startsWith('/loop-21/')) {
        const step = Number.parseInt(parsed.pathname.slice('/loop-21/'.length), 10);
        res.writeHead(302, { Location: `/loop-21/${step + 1}` });
        res.end();
        return;
      }
      if (parsed.pathname === '/bad-scheme-file') {
        res.writeHead(302, { Location: 'file:///etc/passwd' });
        res.end();
        return;
      }
      if (parsed.pathname === '/bad-scheme-ftp') {
        res.writeHead(302, { Location: 'ftp://origin-a.test/file' });
        res.end();
        return;
      }
      if (parsed.pathname === '/auth-same') {
        res.writeHead(302, { Location: 'http://origin-a.test/echo' });
        res.end();
        return;
      }
      if (parsed.pathname === '/auth-cross') {
        res.writeHead(302, { Location: 'http://origin-b.test/echo' });
        res.end();
        return;
      }
      if (parsed.pathname === '/to-direct') {
        res.writeHead(302, { Location: `http://127.0.0.1:${directPort}/direct-hop` });
        res.end();
        return;
      }
      if (parsed.pathname === '/redirect-301') {
        res.writeHead(301, { Location: '/echo' });
        res.end();
        return;
      }
      if (parsed.pathname === '/redirect-302') {
        res.writeHead(302, { Location: '/echo' });
        res.end();
        return;
      }
      if (parsed.pathname === '/redirect-303') {
        res.writeHead(303, { Location: '/echo' });
        res.end();
        return;
      }
      if (parsed.pathname === '/redirect-307') {
        res.writeHead(307, { Location: '/echo' });
        res.end();
        return;
      }
      if (parsed.pathname === '/redirect-308') {
        res.writeHead(308, { Location: '/echo' });
        res.end();
        return;
      }
      if (parsed.pathname === '/echo') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ method: req.method, headers: req.headers, body }));
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });

    const tunnelSockets = new Set<import('node:net').Socket>();
    proxyServer.on('connect', (_req, clientSocket, head) => {
      tunnelSockets.add(clientSocket);
      clientSocket.once('close', () => tunnelSockets.delete(clientSocket));
      const upstream = netConnect(tlsPort, '127.0.0.1', () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      tunnelSockets.add(upstream);
      upstream.once('close', () => tunnelSockets.delete(upstream));
      upstream.on('error', () => clientSocket.destroy());
      clientSocket.on('error', () => upstream.destroy());
    });

    await new Promise<void>((r) => proxyServer.listen(0, '127.0.0.1', () => r()));
    proxyPort = (proxyServer.address() as AddressInfo).port;
    cleanups.push(() => {
      for (const sock of tunnelSockets) sock.destroy();
      const closed = new Promise<void>((r) => proxyServer.close(() => r()));
      proxyServer.closeAllConnections();
      return closed;
    });

    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy']) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    process.env.HTTP_PROXY = `http://127.0.0.1:${proxyPort}`;
    process.env.HTTPS_PROXY = `http://127.0.0.1:${proxyPort}`;
  });

  afterEach(() => {
    observedSni = [];
    proxyLog = [];
    directHits = 0;
    streamRedirectAbortedCount = 0;
    streamRedirectCloseWaiters.length = 0;
  });

  afterAll(async () => {
    for (const [key, val] of Object.entries(savedEnv)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
    setDefaultCACertificates(originalDefaultCas);
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('verifies IPv4 and IPv6 literal TLS certificates over HTTPS CONNECT without sending IP in SNI', async () => {
    const serverFetch = createProxyAwareServerFetch();

    const ipv4Res = await serverFetch('https://203.0.113.10:443/ip-ok');
    expect(ipv4Res.status).toBe(200);
    expect(await ipv4Res.text()).toBe('TLS_IP_OK');

    const ipv6Res = await serverFetch('https://[2001:db8::1]:443/ipv6-ok');
    expect(ipv6Res.status).toBe(200);
    expect(await ipv6Res.text()).toBe('TLS_IPV6_OK');

    // RFC 6066: IP literals must not be sent as TLS SNI
    expect(observedSni).toHaveLength(2);
    expect(observedSni.every((sni) => !sni)).toBe(true);

    // Mismatched IP literal must still fail certificate identity check
    await expect(serverFetch('https://203.0.113.99:443/wrong-ip')).rejects.toMatchObject({
      code: 'ERR_TLS_CERT_ALTNAME_INVALID',
    });
  });

  it('follows redirects through proxy when redirect is omitted or explicitly set to follow', async () => {
    const serverFetch = createProxyAwareServerFetch();

    const omittedRes = await serverFetch('http://origin-a.test/start');
    expect(omittedRes.status).toBe(200);
    expect(await omittedRes.text()).toBe('PROXY_REDIRECT_OK');
    expect(proxyLog.map((e) => e.url)).toEqual(['http://origin-a.test/start', 'http://origin-a.test/final']);

    proxyLog = [];
    const followRes = await serverFetch('http://origin-a.test/start', { redirect: 'follow' });
    expect(followRes.status).toBe(200);
    expect(await followRes.text()).toBe('PROXY_REDIRECT_OK');
    expect(proxyLog.map((e) => e.url)).toEqual(['http://origin-a.test/start', 'http://origin-a.test/final']);
  });

  it('supports redirect manual and error modes', async () => {
    const serverFetch = createProxyAwareServerFetch();

    const manualRes = await serverFetch('http://origin-a.test/start', { redirect: 'manual' });
    expect(manualRes.status).toBe(302);
    expect(manualRes.headers.get('location')).toBe('/final');
    expect(await manualRes.text()).toBe('redirecting');
    expect(proxyLog).toHaveLength(1);

    await expect(serverFetch('http://origin-a.test/start', { redirect: 'error' })).rejects.toThrow(TypeError);
    await expect(serverFetch(new Request('http://origin-a.test/start', { redirect: 'error' }))).rejects.toThrow(TypeError);
  });

  it('enforces the 20-hop redirect limit and rejects non-HTTP(S) redirect targets', async () => {
    const serverFetch = createProxyAwareServerFetch();

    const ok20 = await serverFetch('http://origin-a.test/loop-20/0');
    expect(ok20.status).toBe(200);
    expect(await ok20.text()).toBe('LOOP_20_OK');

    await expect(serverFetch('http://origin-a.test/loop-21/0')).rejects.toThrow(TypeError);
    await expect(serverFetch('http://origin-a.test/bad-scheme-file')).rejects.toThrow(TypeError);
    await expect(serverFetch('http://origin-a.test/bad-scheme-ftp')).rejects.toThrow(TypeError);
  });

  it('strips sensitive headers on cross-origin redirects and recomputes proxy routing per hop', async () => {
    const serverFetch = createProxyAwareServerFetch();

    const sameOriginRes = await serverFetch('http://origin-a.test/auth-same', {
      headers: {
        Authorization: 'Bearer secret-token',
        Cookie: 'sid=abc',
        'X-Custom': 'keep-me',
      },
    });
    const sameEcho = (await sameOriginRes.json()) as { headers: Record<string, string> };
    expect(sameEcho.headers.authorization).toBe('Bearer secret-token');
    expect(sameEcho.headers.cookie).toBe('sid=abc');
    expect(sameEcho.headers['x-custom']).toBe('keep-me');

    const crossOriginRes = await serverFetch('http://origin-a.test/auth-cross', {
      headers: {
        Authorization: 'Bearer secret-token',
        Cookie: 'sid=abc',
        'Proxy-Authorization': 'Basic dXNlcjpwYXNz',
        'X-Custom': 'keep-me',
      },
    });
    const crossEcho = (await crossOriginRes.json()) as { headers: Record<string, string> };
    expect(crossEcho.headers.authorization).toBeUndefined();
    expect(crossEcho.headers.cookie).toBeUndefined();
    expect(crossEcho.headers['proxy-authorization']).toBeUndefined();
    expect(crossEcho.headers['x-custom']).toBe('keep-me');

    // Redirecting from proxied host to loopback bypasses proxy on the second hop
    proxyLog = [];
    const directRes = await serverFetch('http://origin-a.test/to-direct');
    expect(directRes.status).toBe(200);
    expect(await directRes.text()).toBe('DIRECT_OK:/direct-hop');
    expect(proxyLog.map((e) => e.url)).toEqual(['http://origin-a.test/to-direct']);
    expect(directHits).toBe(1);
  });

  it('rewrites POST on 301/302 and non-GET/HEAD on 303 to GET while preserving 307 method and body', async () => {
    const serverFetch = createProxyAwareServerFetch();

    for (const path of ['/redirect-301', '/redirect-302']) {
      const res = await serverFetch(`http://origin-a.test${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{"hello":"world"}',
      });
      const echo = (await res.json()) as { method: string; headers: Record<string, string>; body: string };
      expect(echo.method).toBe('GET');
      expect(echo.body).toBe('');
      expect(echo.headers['content-type']).toBeUndefined();
      expect(echo.headers['content-length']).toBeUndefined();
    }

    const res303 = await serverFetch('http://origin-a.test/redirect-303', {
      method: 'PUT',
      headers: { 'Content-Type': 'text/plain' },
      body: 'payload',
    });
    const echo303 = (await res303.json()) as { method: string; headers: Record<string, string>; body: string };
    expect(echo303.method).toBe('GET');
    expect(echo303.body).toBe('');
    expect(echo303.headers['content-type']).toBeUndefined();

    const res303Head = await serverFetch('http://origin-a.test/redirect-303', { method: 'HEAD' });
    expect(res303Head.status).toBe(200);
    expect(proxyLog.at(-1)?.method).toBe('HEAD');

    const res307 = await serverFetch('http://origin-a.test/redirect-307', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"keep":true}',
    });
    const echo307 = (await res307.json()) as { method: string; headers: Record<string, string>; body: string };
    expect(echo307.method).toBe('POST');
    expect(echo307.body).toBe('{"keep":true}');
    expect(echo307.headers['content-type']).toBe('application/json');
  });

  it('preserves Request body through proxy and replays it across 307/308 redirects with explicit redirect: follow', async () => {
    const serverFetch = createProxyAwareServerFetch();

    // Direct POST via Request with explicit redirect: 'follow'
    const directReq = new Request('http://origin-a.test/echo', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: 'payload',
    });
    const directRes = await serverFetch(directReq, { redirect: 'follow' });
    const directEcho = (await directRes.json()) as { method: string; headers: Record<string, string>; body: string };
    expect(directEcho.method).toBe('POST');
    expect(directEcho.body).toBe('payload');
    expect(directEcho.headers['content-type']).toBe('text/plain');
    expect(directReq.bodyUsed).toBe(true);

    // 307 and 308 redirects via Request with explicit redirect: 'follow' replay body & method
    for (const path of ['/redirect-307', '/redirect-308']) {
      proxyLog = [];
      const req = new Request(`http://origin-a.test${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{"requestBody":true}',
      });
      const res = await serverFetch(req, { redirect: 'follow' });
      const echo = (await res.json()) as { method: string; headers: Record<string, string>; body: string };
      expect(echo.method).toBe('POST');
      expect(echo.body).toBe('{"requestBody":true}');
      expect(echo.headers['content-type']).toBe('application/json');
      expect(proxyLog.map((e) => e.url)).toEqual([`http://origin-a.test${path}`, 'http://origin-a.test/echo']);
      expect(proxyLog[0]?.body).toBe('{"requestBody":true}');
      expect(proxyLog[1]?.body).toBe('{"requestBody":true}');
    }

    // init.body overrides Request.body (including null clearing the body)
    const overriddenReq = new Request('http://origin-a.test/echo', { method: 'POST', body: 'original' });
    const overriddenRes = await serverFetch(overriddenReq, { body: 'override', redirect: 'follow' });
    const overriddenEcho = (await overriddenRes.json()) as { method: string; body: string };
    expect(overriddenEcho.method).toBe('POST');
    expect(overriddenEcho.body).toBe('override');

    const clearedReq = new Request('http://origin-a.test/echo', { method: 'POST', body: 'original' });
    const clearedRes = await serverFetch(clearedReq, { body: null, redirect: 'follow' });
    const clearedEcho = (await clearedRes.json()) as { method: string; body: string };
    expect(clearedEcho.method).toBe('POST');
    expect(clearedEcho.body).toBe('');

    // Already-used or locked Request bodies reject with TypeError instead of sending an empty POST
    const usedReq = new Request('http://origin-a.test/echo', { method: 'POST', body: 'spent' });
    await usedReq.text();
    await expect(serverFetch(usedReq, { redirect: 'follow' })).rejects.toThrow(TypeError);

    const lockedReq = new Request('http://origin-a.test/echo', { method: 'POST', body: 'locked' });
    const reader = lockedReq.body!.getReader();
    try {
      await expect(serverFetch(lockedReq, { redirect: 'follow' })).rejects.toThrow(TypeError);
    } finally {
      reader.releaseLock();
    }

    // Overriding a Request-with-body to GET rejects with TypeError
    const postReq = new Request('http://origin-a.test/echo', { method: 'POST', body: 'payload' });
    await expect(serverFetch(postReq, { method: 'GET', redirect: 'follow' })).rejects.toThrow(TypeError);
  });

  it('cancels unclosed streaming redirect bodies and releases sockets and AbortSignal listeners across follow and error paths', async () => {
    const serverFetch = createProxyAwareServerFetch();
    const ac = new AbortController();

    // 1. Follow path: unclosed chunked 302 must be cancelled immediately before following /final
    const followRes = await serverFetch('http://origin-a.test/stream-redirect', { signal: ac.signal });
    expect(followRes.status).toBe(200);
    expect(await followRes.text()).toBe('PROXY_REDIRECT_OK');
    await waitForStreamRedirectAborts(1);
    expect(streamRedirectAbortedCount).toBe(1);
    expect(getEventListeners(ac.signal, 'abort')).toHaveLength(0);

    // 2. redirect: 'error' path: unclosed chunked 302 must be cancelled before throwing TypeError
    await expect(
      serverFetch('http://origin-a.test/stream-redirect', { redirect: 'error', signal: ac.signal }),
    ).rejects.toThrow(TypeError);
    await waitForStreamRedirectAborts(2);
    expect(streamRedirectAbortedCount).toBe(2);
    expect(getEventListeners(ac.signal, 'abort')).toHaveLength(0);

    // 3. Disallowed redirect scheme path: unclosed chunked 302 must be cancelled before throwing TypeError
    await expect(
      serverFetch('http://origin-a.test/stream-redirect-bad-scheme', { signal: ac.signal }),
    ).rejects.toThrow(TypeError);
    await waitForStreamRedirectAborts(3);
    expect(streamRedirectAbortedCount).toBe(3);
    expect(getEventListeners(ac.signal, 'abort')).toHaveLength(0);

    // 4. Multi-hop redirect limit exceeded path must leave zero AbortSignal listeners
    await expect(
      serverFetch('http://origin-a.test/loop-21/0', { signal: ac.signal }),
    ).rejects.toThrow(TypeError);
    expect(getEventListeners(ac.signal, 'abort')).toHaveLength(0);
  });
});

describe('outbound-http: response backpressure', () => {
  it('holds the sender back while nobody reads, then delivers every byte', async () => {
    const total = 128;
    let sent = 0;
    const server = createHttpServer((_req, res) => {
      const pump = (): void => {
        while (sent < total) {
          sent += 1;
          if (!res.write(Buffer.alloc(1024 * 1024))) {
            res.once('drain', pump);
            return;
          }
        }
        res.end();
      };
      pump();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    try {
      const url = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
      const res = await requestViaFreshNodeHttp({ url, method: 'GET', headers: {}, proxyUrl: null });
      await new Promise((r) => setTimeout(r, 500));
      expect(sent).toBeLessThan(total / 2);
      expect((await res.arrayBuffer()).byteLength).toBe(total * 1024 * 1024);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
