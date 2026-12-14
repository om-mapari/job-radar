// Fetch transport that shells out to curl, for job boards whose Cloudflare
// setup challenges Node's TLS handshake but answers curl normally.
//
// makeCurlCtx() returns a ctx like makeHttpCtx()'s whose fetchJson, fetchText
// and fetchResponse go through curl, with the same observable contract as
// providers/_http.mjs: HttpError shape (status, statusText, body, retryAfter,
// cfMitigated, location), maxBytes / response_too_large, onResponse, abort,
// timeout (err.timedOut) and the private-address guard.
//
// Safety properties:
// - curl is started with an argument array, never a shell string.
// - The request body goes to curl on stdin, so it is not in the process list.
// - No -L: a 3xx is refused (or returned under redirect:'manual') exactly as
//   the Node transport does it.
// - The host is resolved here, checked with isBlockedAddress, and pinned with
//   --resolve so curl cannot resolve to a different address.
//
// This file is ours (not in sync/manifest.json). It imports the copied
// providers/_http.mjs, providers/_ip-guard.mjs, providers/_connection-scope.mjs
// and user-agent.mjs read-only.
import { spawn as nodeSpawn } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import {
  makeHttpCtx,
  DEFAULT_MAX_BODY_BYTES,
  MAX_ERROR_BODY_BYTES,
  resolveDefaultTimeoutMs,
} from '../providers/_http.mjs';
import { isBlockedAddress, blockedAddressError } from '../providers/_ip-guard.mjs';
import { currentAbortSignal } from '../providers/_connection-scope.mjs';
import { DEFAULT_USER_AGENT } from '../user-agent.mjs';

const MAX_HEADER_BYTES = 256 * 1024;
const CF_CHALLENGE_RE = /\bchallenge\b/i;
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

/** curl binary name. On Windows `curl` in PowerShell is an alias, so use curl.exe. */
export function curlBinary(platform = process.platform) {
  return platform === 'win32' ? 'curl.exe' : 'curl';
}

/** Default resolver: every address the name resolves to. */
async function defaultResolve(hostname) {
  const records = await lookup(hostname, { all: true, verbatim: true });
  return records.map((r) => r.address);
}

function resolveMaxBytes(value) {
  if (value === undefined || value === null) return DEFAULT_MAX_BODY_BYTES;
  const bytes = typeof value === 'number' ? value : Number(value);
  const floored = Math.floor(bytes);
  if (!Number.isFinite(bytes) || floored <= 0) {
    throw new TypeError(`maxBytes must be a positive finite number, got ${JSON.stringify(value)}`);
  }
  return floored;
}

function bodyTooLarge(size, maxBytes) {
  const err = new Error(`HTTP body exceeded maxBytes of ${maxBytes}${size != null ? ` (content-length ${size})` : ''}`);
  err.code = 'response_too_large';
  err.maxBytes = maxBytes;
  return err;
}

function hostMatches(hostname, hosts) {
  const h = hostname.toLowerCase();
  return hosts.some((raw) => {
    const x = String(raw).toLowerCase();
    return h === x || h.endsWith(`.${x}`);
  });
}

function bodyToBuffer(body) {
  if (body === null || body === undefined) return null;
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), 'utf8');
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  throw new TypeError('curl transport supports string, URLSearchParams and binary request bodies only');
}

/** Resolve the host and return the --resolve argument (null for a literal IP). */
async function pinnedAddress(url, resolve) {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host)) {
    if (isBlockedAddress(host)) throw blockedAddressError(host, host);
    return null;
  }
  const addresses = await resolve(host);
  if (!Array.isArray(addresses) || addresses.length === 0) {
    const err = new Error(`getaddrinfo ENOTFOUND ${host}`);
    err.code = 'ENOTFOUND';
    throw err;
  }
  const bad = addresses.find((a) => isBlockedAddress(a));
  if (bad) throw blockedAddressError(host, bad, addresses);
  const chosen = addresses.find((a) => isIP(a) === 4) ?? addresses[0];
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  return `${host}:${port}:${isIP(chosen) === 6 ? `[${chosen}]` : chosen}`;
}

function missingCurlError(bin, cause) {
  const err = new Error(`curl transport needs "${bin}" on PATH, but it could not be started (${cause?.code ?? cause?.message ?? 'unknown error'}). Install curl or remove \`transport: curl\` for this company.`);
  err.code = 'ECURL_MISSING';
  err.cause = cause;
  return err;
}

/**
 * Run one request through curl.
 * Resolves { status, statusText, headers: Headers, body: Buffer }.
 * `allowManualRedirect` is true for fetchResponse with redirect:'manual'.
 */
function curlRequest({ url, opts, maxBytes, spawn, resolve, bin, allowManual }) {
  const {
    timeoutMs = resolveDefaultTimeoutMs(process.env.CAREER_OPS_HTTP_TIMEOUT_MS),
    headers = {}, method = 'GET', body = null, redirect = 'error', onResponse, signal,
  } = opts;
  return (async () => {
    const target = new URL(url);
    if (target.protocol !== 'https:' && target.protocol !== 'http:') {
      throw new TypeError(`curl transport only supports http(s) URLs, got ${target.protocol}`);
    }
    const verb = String(method).toUpperCase();
    if (!/^[A-Z]+$/.test(verb)) throw new TypeError(`invalid HTTP method ${JSON.stringify(method)}`);
    const payload = bodyToBuffer(body);

    const boardSignal = currentAbortSignal();
    const signals = [signal, boardSignal].filter(Boolean);
    const abortedSignal = () => signals.find((s) => s.aborted);
    const abortError = (s) => s.reason ?? new DOMException('This operation was aborted', 'AbortError');
    if (abortedSignal()) throw abortError(abortedSignal());

    const resolveArg = await pinnedAddress(target, resolve);
    if (abortedSignal()) throw abortError(abortedSignal());

    const requestHeaders = new Headers(headers);
    if (!requestHeaders.has('user-agent')) requestHeaders.set('user-agent', DEFAULT_USER_AGENT);
    if (payload && typeof body === 'string' && !requestHeaders.has('content-type')) {
      requestHeaders.set('content-type', 'text/plain;charset=UTF-8');
    }

    const args = [
      '-q', // first argument: ignore any curlrc
      '--silent', '--show-error', '--globoff', '--http1.1', '--noproxy', '*',
      '--proto', '=http,https', '--include',
      '--max-time', String(Math.ceil(timeoutMs / 1000) + 1),
    ];
    if (resolveArg) args.push('--resolve', resolveArg);
    if (verb === 'HEAD') args.push('--head');
    else args.push('-X', verb);
    for (const [name, value] of requestHeaders) args.push('-H', `${name}: ${value}`);
    args.push('-H', 'Expect:'); // no 100-continue round trip
    if (payload) args.push('--data-binary', '@-');
    args.push('--url', target.href);

    return await new Promise((resolvePromise, reject) => {
      let settled = false;
      let timedOut = false;
      let child;
      const cleanups = [];
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        for (const c of cleanups) c();
        fn(value);
      };
      const stop = () => { try { child?.kill(); } catch { /* already gone */ } };
      const fail = (err) => { stop(); finish(reject, err); };

      try {
        child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: false });
      } catch (err) {
        reject(err?.code === 'ENOENT' ? missingCurlError(bin, err) : err);
        return;
      }

      const timer = setTimeout(() => { timedOut = true; const e = new Error(`curl request timed out after ${timeoutMs}ms`); e.timedOut = true; e.code = 'ETIMEDOUT'; fail(e); }, timeoutMs);
      cleanups.push(() => clearTimeout(timer));
      for (const s of signals) {
        const onAbort = () => fail(abortError(s));
        s.addEventListener('abort', onAbort, { once: true });
        cleanups.push(() => s.removeEventListener('abort', onAbort));
      }

      child.on('error', (err) => fail(err?.code === 'ENOENT' ? missingCurlError(bin, err) : err));
      child.stdin?.on?.('error', () => { /* curl exited before reading the body */ });
      if (payload) child.stdin?.write?.(payload);
      child.stdin?.end?.();

      let stderr = '';
      child.stderr?.on?.('data', (c) => { if (stderr.length < 4096) stderr += c.toString('utf8'); });

      let head = Buffer.alloc(0);
      let parsed = null; // { status, statusText, headers }
      let ok = false;
      let limit = maxBytes;
      let truncated = false;
      let size = 0;
      const chunks = [];

      const acceptBody = (chunk) => {
        if (!chunk.length || truncated) return;
        if (size + chunk.length > limit) {
          if (ok) { const e = bodyTooLarge(null, limit); e.headers = parsed?.headers; fail(e); return; }
          const keep = limit - size;
          if (keep > 0) chunks.push(chunk.subarray(0, keep));
          size = limit;
          truncated = true;
          stop(); // error-body snippet is complete; the status is the answer
          return;
        }
        chunks.push(chunk);
        size += chunk.length;
      };

      const parseHead = () => {
        // Skip interim (1xx) blocks; stop at the final status block.
        for (;;) {
          const end = head.indexOf('\r\n\r\n');
          if (end < 0) {
            if (head.length > MAX_HEADER_BYTES) fail(new Error('curl response headers too large'));
            return false;
          }
          const lines = head.subarray(0, end).toString('latin1').split('\r\n');
          head = head.subarray(end + 4);
          const m = /^HTTP\/\d(?:\.\d)?\s+(\d{3})(?:\s+(.*))?$/.exec(lines[0] ?? '');
          if (!m) { fail(new Error(`curl returned an unreadable status line: ${JSON.stringify((lines[0] ?? '').slice(0, 80))}`)); return false; }
          const status = Number(m[1]);
          if (status < 200) continue;
          const h = new Headers();
          for (const line of lines.slice(1)) {
            const i = line.indexOf(':');
            if (i <= 0) continue;
            try { h.append(line.slice(0, i).trim(), line.slice(i + 1).trim()); } catch { /* skip malformed header */ }
          }
          parsed = { status, statusText: (m[2] ?? '').trim(), headers: h };
          return true;
        }
      };

      child.stdout?.on?.('data', (chunk) => {
        if (settled) return;
        try {
          let rest = Buffer.from(chunk);
          if (!parsed) {
            head = Buffer.concat([head, rest]);
            if (!parseHead()) return;
            rest = head;
            head = Buffer.alloc(0);
            const manual = allowManual && redirect === 'manual' && parsed.status >= 300 && parsed.status < 400;
            const bodyIsAnswer = (parsed.status >= 200 && parsed.status < 300) || manual;
            ok = bodyIsAnswer;
            limit = bodyIsAnswer ? maxBytes : MAX_ERROR_BODY_BYTES;
            onResponse?.({ status: parsed.status, statusText: parsed.statusText, headers: parsed.headers, ok: parsed.status >= 200 && parsed.status < 300 });
            if (settled) return;
            const declared = Number(parsed.headers.get('content-length'));
            if (bodyIsAnswer && Number.isFinite(declared) && declared > maxBytes) { const e = bodyTooLarge(declared, maxBytes); e.headers = parsed.headers; fail(e); return; }
          }
          acceptBody(rest);
        } catch (err) {
          fail(err);
        }
      });

      child.on('close', (code) => {
        if (settled) return;
        if (!parsed) {
          const detail = stderr.trim().slice(0, 500);
          const err = new Error(`curl failed${code != null ? ` (exit ${code})` : ''}${detail ? `: ${detail}` : ' with no response'}`);
          err.curlExitCode = code;
          if (code === 28) { err.timedOut = true; err.code = 'ETIMEDOUT'; }
          return finish(reject, err);
        }
        if (code !== 0 && code !== null && !truncated && !timedOut) {
          const err = new Error(`curl failed (exit ${code}) while reading the body${stderr.trim() ? `: ${stderr.trim().slice(0, 500)}` : ''}`);
          err.curlExitCode = code;
          return finish(reject, err);
        }
        finish(resolvePromise, { ...parsed, body: Buffer.concat(chunks) });
      });
    });
  })();
}

function httpError(res, bodyText) {
  const cfMitigated = res.headers.get('cf-mitigated');
  const challenge = CF_CHALLENGE_RE.test(cfMitigated ?? '') ? ` (Cloudflare challenge, cf-mitigated: ${cfMitigated})` : '';
  const err = new Error(`HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}${challenge}`);
  err.status = res.status;
  err.body = bodyText;
  err.retryAfter = res.headers.get('retry-after');
  err.cfMitigated = cfMitigated;
  err.location = res.headers.get('location');
  return err;
}

/**
 * Build a ctx whose fetchJson / fetchText / fetchResponse use curl.
 *
 * @param {object} [options]
 * @param {() => object} [options.base] ctx factory to extend (default makeHttpCtx).
 * @param {typeof nodeSpawn} [options.spawn] child_process.spawn (injectable for tests).
 * @param {(hostname: string) => Promise<string[]>} [options.resolve] DNS lookup returning every address (injectable for tests).
 * @param {string[]} [options.hosts] When given, only these hosts (and their subdomains) use curl; other hosts go to the base ctx unchanged. Default: every request uses curl.
 * @param {boolean} [options.enabled] false returns the base ctx untouched. Default true.
 * @param {string} [options.platform] Defaults to process.platform; picks curl.exe on win32.
 * @param {string} [options.curlPath] Overrides the binary name.
 */
export function makeCurlCtx({
  base = makeHttpCtx,
  hosts,
  spawn = nodeSpawn,
  resolve = defaultResolve,
  enabled = true,
  platform = process.platform,
  curlPath,
} = {}) {
  const ctx = base();
  if (!enabled) return ctx;
  const bin = curlPath ?? curlBinary(platform);
  const useCurl = (url) => {
    if (!Array.isArray(hosts)) return true;
    try { return hostMatches(new URL(url).hostname.replace(/^\[|\]$/g, ''), hosts); } catch { return false; }
  };

  // Shared request step: returns the Response-like result for a 2xx (or manual 3xx).
  const run = async (url, opts, maxBytes, { allowManual = false } = {}) => {
    const res = await curlRequest({ url, opts, maxBytes, spawn, resolve, bin, allowManual });
    const ok = res.status >= 200 && res.status < 300;
    const manualRedirect = allowManual && opts.redirect === 'manual' && res.status >= 300 && res.status < 400;
    if (ok || manualRedirect) return res;
    if (res.status >= 300 && res.status < 400 && (opts.redirect ?? 'error') !== 'manual') {
      // Same failure the Node transport raises for redirect:'error'.
      throw new TypeError('fetch failed', { cause: new Error('unexpected redirect') });
    }
    throw httpError(res, res.body.toString('utf8'));
  };

  const textOf = (res) => res.body.toString('utf8');

  return {
    ...ctx,
    transport: 'curl',
    async fetchText(url, opts = {}) {
      if (!useCurl(url)) return ctx.fetchText(url, opts);
      return textOf(await run(url, opts, resolveMaxBytes(opts.maxBytes)));
    },
    async fetchJson(url, opts = {}) {
      if (!useCurl(url)) return ctx.fetchJson(url, opts);
      const text = textOf(await run(url, opts, resolveMaxBytes(opts.maxBytes)));
      return JSON.parse(text.replace(/^\uFEFF/, ''));
    },
    async fetchResponse(url, opts = {}) {
      if (!useCurl(url)) return ctx.fetchResponse(url, opts);
      const res = await run(url, opts, resolveMaxBytes(opts.maxBytes), { allowManual: true });
      const body = NULL_BODY_STATUSES.has(res.status) ? null : res.body;
      return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
    },
  };
}
