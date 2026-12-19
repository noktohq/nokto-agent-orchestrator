import { spawn, type ChildProcess } from 'node:child_process';
import { connect, createServer, type Server } from 'node:net';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const SCRIPT = resolve(import.meta.dirname, '../../sandbox/egress-proxy.mjs');

interface Proxy {
  child: ChildProcess;
  port: number;
  log: string[];
}

function startProxy(env: Record<string, string>): Promise<Proxy> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [SCRIPT], {
      env: { PATH: process.env.PATH ?? '', EGRESS_PORT: '0', ...env },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    const log: string[] = [];
    let buf = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      let nl: number;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        log.push(line);
        const m = /listening on (\d+)/.exec(line);
        if (m) resolvePromise({ child, port: Number(m[1]), log });
      }
    });
    child.on('exit', (code) => reject(new Error(`proxy avsluttet (${code}): ${log.join('\n')}`)));
  });
}

/** Sender en rå forespørsel og returnerer statuslinjen og ev. data etter tunnelen. */
function request(
  port: number,
  raw: string,
  payload?: string
): Promise<{ status: string; body: string }> {
  return new Promise((resolvePromise, reject) => {
    const s = connect(port, '127.0.0.1');
    let data = '';
    let tunneled = false;
    s.on('data', (chunk: Buffer) => {
      data += chunk.toString('utf8');
      if (!tunneled && data.includes('\r\n\r\n') && data.startsWith('HTTP/1.1 200') && payload) {
        tunneled = true;
        s.write(payload);
      }
      if (tunneled && data.includes(`echo:${payload ?? ''}`)) s.end();
    });
    s.on('end', () => {
      const [head = '', ...rest] = data.split('\r\n\r\n');
      resolvePromise({ status: head.split('\r\n')[0] ?? '', body: rest.join('\r\n\r\n') });
    });
    s.on('error', reject);
    s.write(raw);
    setTimeout(() => s.end(), 2_000);
  });
}

describe('egress-proxy (sandbox/egress-proxy.mjs)', () => {
  let echo: Server;
  let echoPort = 0;
  let proxy: Proxy;
  let chained: Proxy;

  beforeAll(async () => {
    echo = createServer((sock) =>
      sock.on('data', (d: Buffer) => sock.write(`echo:${d.toString()}`))
    );
    await new Promise<void>((r) => echo.listen(0, '127.0.0.1', r));
    const addr = echo.address();
    echoPort = typeof addr === 'object' && addr ? addr.port : 0;
    proxy = await startProxy({ EGRESS_ALLOW: `127.0.0.1:${echoPort},api.example.test` });
    chained = await startProxy({
      EGRESS_ALLOW: `127.0.0.1:${echoPort}`,
      EGRESS_UPSTREAM: `http://127.0.0.1:${proxy.port}`,
    });
  });

  afterAll(() => {
    proxy.child.kill('SIGKILL');
    chained.child.kill('SIGKILL');
    echo.close();
  });

  it('åpner en tunnel til en vert i allowlisten', async () => {
    const res = await request(
      proxy.port,
      `CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\nHost: 127.0.0.1:${echoPort}\r\n\r\n`,
      'hei'
    );
    expect(res.status).toBe('HTTP/1.1 200 Connection Established');
    expect(res.body).toContain('echo:hei');
    expect(proxy.log).toContain(`allow 127.0.0.1:${echoPort}`);
  });

  it('avviser en vert som ikke står i allowlisten', async () => {
    const res = await request(proxy.port, 'CONNECT evil.example.com:443 HTTP/1.1\r\n\r\n');
    expect(res.status).toBe('HTTP/1.1 403 Forbidden');
    expect(proxy.log).toContain('deny evil.example.com:443 (ikke i allowlisten)');
  });

  it('avviser en tillatt vert på en annen port', async () => {
    const res = await request(proxy.port, 'CONNECT api.example.test:80 HTTP/1.1\r\n\r\n');
    expect(res.status).toBe('HTTP/1.1 403 Forbidden');
  });

  it('matcher eksakt: underdomener og suffikser er ikke tillatt', async () => {
    for (const host of ['x.api.example.test', 'api.example.test.evil.com', 'API.EXAMPLE.TEST.']) {
      const res = await request(proxy.port, `CONNECT ${host}:443 HTTP/1.1\r\n\r\n`);
      if (host === 'API.EXAMPLE.TEST.') {
        // Samme vert i annen skrivemåte er tillatt; tunnelen feiler fordi verten ikke finnes.
        expect(res.status).toBe('HTTP/1.1 502 Bad Gateway');
      } else {
        expect(res.status).toBe('HTTP/1.1 403 Forbidden');
      }
    }
  });

  it('avviser vanlige HTTP-forespørsler (bare CONNECT)', async () => {
    const res = await request(
      proxy.port,
      'GET http://api.example.test/ HTTP/1.1\r\nHost: api.example.test\r\n\r\n'
    );
    expect(res.status).toBe('HTTP/1.1 403 Forbidden');
  });

  it('avviser ugyldige mål', async () => {
    for (const target of ['127.0.0.1', 'a b:443', '[::1]:443', 'host:99999']) {
      const res = await request(proxy.port, `CONNECT ${target} HTTP/1.1\r\n\r\n`);
      expect(res.status).toMatch(/^HTTP\/1\.1 (400|403)/);
    }
  });

  it('sender tunnelen videre gjennom en upstream-proxy', async () => {
    const res = await request(
      chained.port,
      `CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\n\r\n`,
      'via-upstream'
    );
    expect(res.status).toBe('HTTP/1.1 200 Connection Established');
    expect(res.body).toContain('echo:via-upstream');
  });

  it('starter ikke med en ugyldig allowlist', async () => {
    await expect(startProxy({ EGRESS_ALLOW: '*.example.com' })).rejects.toThrow(/Ugyldig vert/);
  });
});
