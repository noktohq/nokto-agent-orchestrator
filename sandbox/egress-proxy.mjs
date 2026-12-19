// Egress-proxy for sandkassen (P0-2). Kjører i en egen container med ett ben på det interne
// sandkassenettet og ett ben ut. Agent- og verifiseringscontainerne har ingen annen vei ut.
//
// - Bare HTTP CONNECT (HTTPS-tunneler). Vanlige HTTP-forespørsler avvises.
// - Bare eksakte verter fra EGRESS_ALLOW ("vert" = port 443, eller "vert:port"). Ingen jokertegn.
// - EGRESS_UPSTREAM=http://vert:port sender tunnelen videre gjennom en bedriftsproxy.
// - Logger én linje per avgjørelse til stderr: "allow vert:port" / "deny vert:port (grunn)".
//
// Ingen avhengigheter: filen monteres skrivebeskyttet inn i proxy-containeren og kjøres med node.
import { createServer, connect } from 'node:net';
import { pathToFileURL } from 'node:url';

const MAX_HEADER_BYTES = 16 * 1024;
const IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const HOST_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;

/** "vert" eller "vert:port" → { host, port }. Kaster ved ugyldig oppføring. */
export function parseAllowEntry(entry) {
  const raw = entry.trim().toLowerCase().replace(/\.$/, '');
  const m = /^(.+?)(?::(\d{1,5}))?$/.exec(raw);
  if (!m) throw new Error(`Ugyldig vert i EGRESS_ALLOW: "${entry}"`);
  const host = m[1];
  const port = m[2] === undefined ? 443 : Number(m[2]);
  if (!HOST_RE.test(host) || port < 1 || port > 65535) {
    throw new Error(`Ugyldig vert i EGRESS_ALLOW: "${entry}"`);
  }
  return { host, port };
}

export function parseAllowList(value) {
  return (value ?? '')
    .split(',')
    .map((e) => e.trim())
    .filter((e) => e !== '')
    .map(parseAllowEntry);
}

/** Målet i en CONNECT-linje ("vert:port"). Returnerer null ved ugyldig form. */
export function parseConnectTarget(target) {
  const m = /^([A-Za-z0-9.-]+):(\d{1,5})$/.exec(target);
  if (!m) return null;
  const host = m[1].toLowerCase().replace(/\.$/, '');
  const port = Number(m[2]);
  if (!HOST_RE.test(host) || port < 1 || port > 65535) return null;
  return { host, port };
}

export function isAllowed(allow, host, port) {
  return allow.some((a) => a.host === host && a.port === port);
}

function reply(socket, status, text) {
  socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

function openUpstream(upstream, host, port, onReady, onFail) {
  const up = connect(upstream.port, upstream.host);
  let buf = Buffer.alloc(0);
  const onData = (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    const end = buf.indexOf('\r\n\r\n');
    if (end === -1) {
      if (buf.length > MAX_HEADER_BYTES) {
        up.destroy();
        onFail('upstream-svar for stort');
      }
      return;
    }
    up.off('data', onData);
    const status = /^HTTP\/1\.[01] (\d{3})/.exec(buf.subarray(0, end).toString('latin1'));
    if (!status || status[1] !== '200') {
      up.destroy();
      onFail(`upstream svarte ${status ? status[1] : 'ugyldig'}`);
      return;
    }
    onReady(up, buf.subarray(end + 4));
  };
  up.on('data', onData);
  up.on('error', (err) => onFail(`upstream: ${err.code ?? err.message}`));
  up.on('connect', () => {
    up.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n\r\n`);
  });
}

export function startEgressProxy({ allow, port = 3128, host = '0.0.0.0', upstream, log }) {
  const write = log ?? ((line) => process.stderr.write(`${line}\n`));
  const server = createServer((client) => {
    client.setTimeout(IDLE_TIMEOUT_MS, () => client.destroy());
    client.on('error', () => undefined);
    let head = Buffer.alloc(0);

    const onData = (chunk) => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf('\r\n\r\n');
      if (end === -1) {
        if (head.length > MAX_HEADER_BYTES) reply(client, 431, 'Request Header Fields Too Large');
        return;
      }
      client.off('data', onData);
      client.pause();
      const rest = head.subarray(end + 4);
      const firstLine = head.subarray(0, head.indexOf('\r\n')).toString('latin1');
      const parts = firstLine.split(' ');
      if (parts.length !== 3 || !/^HTTP\/1\.[01]$/.test(parts[2])) {
        write('deny - (ugyldig forespørsel)');
        reply(client, 400, 'Bad Request');
        return;
      }
      if (parts[0] !== 'CONNECT') {
        write(`deny ${parts[0]} (bare CONNECT er tillatt)`);
        reply(client, 403, 'Forbidden');
        return;
      }
      const target = parseConnectTarget(parts[1]);
      if (target === null) {
        write('deny - (ugyldig mål)');
        reply(client, 400, 'Bad Request');
        return;
      }
      const label = `${target.host}:${target.port}`;
      if (!isAllowed(allow, target.host, target.port)) {
        write(`deny ${label} (ikke i allowlisten)`);
        reply(client, 403, 'Forbidden');
        return;
      }

      const pipe = (remote, early) => {
        write(`allow ${label}`);
        remote.setTimeout(IDLE_TIMEOUT_MS, () => remote.destroy());
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (early.length > 0) client.write(early);
        if (rest.length > 0) remote.write(rest);
        remote.pipe(client);
        client.pipe(remote);
        client.resume();
        remote.on('close', () => client.destroy());
        client.on('close', () => remote.destroy());
      };
      const fail = (why) => {
        write(`deny ${label} (${why})`);
        if (!client.destroyed) reply(client, 502, 'Bad Gateway');
      };

      if (upstream) {
        openUpstream(upstream, target.host, target.port, pipe, fail);
        return;
      }
      const remote = connect(target.port, target.host);
      remote.once('connect', () => {
        remote.removeAllListeners('error');
        remote.on('error', () => client.destroy());
        pipe(remote, Buffer.alloc(0));
      });
      remote.once('error', (err) => fail(err.code ?? err.message));
    };
    client.on('data', onData);
  });
  server.listen(port, host);
  return server;
}

function parseUpstream(value) {
  if (!value) return undefined;
  const u = new URL(value);
  if (u.protocol !== 'http:') throw new Error('EGRESS_UPSTREAM må være http://vert:port');
  return { host: u.hostname, port: Number(u.port || 80) };
}

const isMain =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const allow = parseAllowList(process.env.EGRESS_ALLOW);
  const upstream = parseUpstream(process.env.EGRESS_UPSTREAM);
  const port = Number(process.env.EGRESS_PORT ?? 3128);
  const server = startEgressProxy({ allow, port, upstream });
  server.on('listening', () => {
    const address = server.address();
    const shown = allow.map((a) => `${a.host}:${a.port}`).join(',') || '(ingen)';
    process.stderr.write(
      `egress-proxy listening on ${typeof address === 'object' && address ? address.port : port} allow=${shown}\n`
    );
  });
  server.on('error', (err) => {
    process.stderr.write(`egress-proxy feilet: ${err.message}\n`);
    process.exit(1);
  });
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => process.exit(0));
}
