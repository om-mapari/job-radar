import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { makeCurlCtx, curlBinary } from '../radar/curl-transport.mjs';
import { isCloudflareChallenge, isRetryableError } from '../providers/_http.mjs';

// ---- fake spawn ---------------------------------------------------------
// script: { stdout: string|Buffer|(string|Buffer)[], code, stderr, hang, error }
function fakeSpawn(script = {}) {
  const calls = [];
  const spawn = (bin, args, options) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    const stdinChunks = [];
    child.stdin = Object.assign(new EventEmitter(), {
      write: (c) => { stdinChunks.push(Buffer.from(c)); return true; },
      end: () => {},
    });
    child.killed = false;
    child.kill = () => { child.killed = true; setImmediate(() => child.emit('close', null)); return true; };
    const call = { bin, args, options, child, stdin: () => Buffer.concat(stdinChunks).toString('utf8') };
    calls.push(call);
    setImmediate(() => {
      if (script.error) return child.emit('error', script.error);
      if (script.hang) return;
      for (const part of [].concat(script.stdout ?? [])) child.stdout.emit('data', Buffer.from(part));
      if (script.stderr) child.stderr.emit('data', Buffer.from(script.stderr));
      child.emit('close', script.code ?? 0);
    });
    return child;
  };
  spawn.calls = calls;
  return spawn;
}
const reply = (status, headers, body = '', text = '') =>
  `HTTP/1.1 ${status} ${text}\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join('\r\n')}${Object.keys(headers).length ? '\r\n' : ''}\r\n${body}`;
const publicResolve = async () => ['93.184.216.34'];
const make = (script, extra = {}) => {
  const spawn = fakeSpawn(script);
  return { spawn, ctx: makeCurlCtx({ spawn, resolve: publicResolve, platform: 'linux', ...extra }) };
};
const URL1 = 'https://example.myworkdayjobs.com/wday/cxs/x/y/jobs';

// ---- argument array: no shell string, no -L, body on stdin -----------------
{
  const { spawn, ctx } = make({ stdout: reply(200, { 'content-type': 'application/json' }, '{"ok":1}', 'OK') });
  const secret = '{"searchText":"secret-body-token"}';
  const data = await ctx.fetchJson(URL1, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Test': 'a b' }, body: secret });
  assert.deepEqual(data, { ok: 1 });
  const [call] = spawn.calls;
  assert.equal(call.bin, 'curl');
  assert.ok(Array.isArray(call.args) && call.args.every((a) => typeof a === 'string'));
  assert.equal(call.options.shell, false, 'never a shell');
  assert.ok(!call.args.includes('-L') && !call.args.includes('--location'), 'no redirect following');
  assert.ok(!call.args.some((a) => /^-[a-zA-Z]*L/.test(a)), 'no combined -L flag');
  assert.equal(call.args[0], '-q');
  assert.ok(call.args.includes('--http1.1'));
  assert.ok(call.args.includes('--data-binary') && call.args[call.args.indexOf('--data-binary') + 1] === '@-', 'body flag reads stdin');
  assert.equal(call.args[call.args.indexOf('-X') + 1], 'POST');
  assert.ok(!call.args.some((a) => a.includes('secret-body-token')), 'body is not in the argument list');
  assert.equal(call.stdin(), secret, 'body is sent on stdin');
  assert.ok(call.args.includes('content-type: application/json'));
  assert.equal(call.args[call.args.indexOf('--url') + 1], URL1, 'URL follows --url, never parsed as an option');
  assert.equal(call.args[call.args.indexOf('--resolve') + 1], 'example.myworkdayjobs.com:443:93.184.216.34', 'address is pinned');
  assert.equal(call.args.at(-2), '--url');
}

// ---- hostile URL / header values stay data -----------------------------------
{
  const { spawn, ctx } = make({ stdout: reply(200, {}, 'x', 'OK') });
  await ctx.fetchText('https://example.com/a b?x=$(touch pwned)&y=`id`;rm -rf', { headers: { 'X-Evil': '"; touch pwned; "' } });
  const [call] = spawn.calls;
  assert.ok(call.args.includes('x-evil: "; touch pwned; "'), 'header value is one argv entry');
  assert.ok(call.args.at(-1).startsWith('https://example.com/a%20b?x=$(touch'), 'URL is one argv entry');
}

// ---- binary name -------------------------------------------------------------
assert.equal(curlBinary('win32'), 'curl.exe');
assert.equal(curlBinary('linux'), 'curl');
{
  const { spawn, ctx } = make({ stdout: reply(200, {}, 'x', 'OK') }, { platform: 'win32' });
  await ctx.fetchText(URL1);
  assert.equal(spawn.calls[0].bin, 'curl.exe');
}

// ---- 200 JSON, BOM, fetchText, interim 100 block, chunked delivery ----------------
{
  const { ctx } = make({ stdout: ['HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\ncontent-ty', 'pe: application/json\r\n\r\n\ufeff{"a":', '[1,2]}'] });
  assert.deepEqual(await ctx.fetchJson(URL1), { a: [1, 2] });
  const t = make({ stdout: reply(200, {}, 'héllo', 'OK') });
  assert.equal(await t.ctx.fetchText(URL1), 'héllo');
}

// ---- bad JSON throws ----------------------------------------------------------
{
  const { ctx } = make({ stdout: reply(200, {}, '{not json', 'OK') });
  await assert.rejects(ctx.fetchJson(URL1), SyntaxError);
}

// ---- 429 + cf-mitigated: challenge ----------------------------------------------
{
  const { ctx } = make({ stdout: reply(429, { 'cf-mitigated': 'challenge', 'retry-after': '7' }, '<html>challenge</html>', 'Too Many Requests') });
  const err = await ctx.fetchJson(URL1).catch((e) => e);
  assert.equal(err.status, 429);
  assert.equal(err.cfMitigated, 'challenge');
  assert.equal(err.retryAfter, '7');
  assert.equal(err.statusText, undefined, 'HttpError carries no statusText property; it is in the message');
  assert.match(err.message, /^HTTP 429 Too Many Requests \(Cloudflare challenge, cf-mitigated: challenge\)$/);
  assert.equal(isCloudflareChallenge(err), true);
  assert.equal(isRetryableError(err), false);
  assert.equal(err.body, '<html>challenge</html>');
}

// ---- non-2xx: HttpError with status and capped body ------------------------------------
{
  const big = 'x'.repeat(300 * 1024);
  const { ctx, spawn } = make({ stdout: [reply(503, { location: '/l' }, big.slice(0, 1000), 'Service Unavailable'), big.slice(1000)] });
  const err = await ctx.fetchText(URL1, { maxBytes: 100 }).catch((e) => e);
  assert.equal(err.status, 503);
  assert.equal(err.body.length, 256 * 1024, 'error body capped at 256 KiB, not by maxBytes');
  assert.equal(err.location, '/l');
  assert.equal(isRetryableError(err), true);
  assert.equal(spawn.calls[0].child.killed, true, 'process stopped once the snippet is complete');
  const e404 = await make({ stdout: reply(404, {}, 'nope', 'Not Found') }).ctx.fetchJson(URL1).catch((e) => e);
  assert.equal(e404.status, 404);
  assert.equal(e404.body, 'nope');
  assert.equal(e404.cfMitigated, null);
}

// ---- maxBytes -----------------------------------------------------------------------
{
  const { ctx, spawn } = make({ stdout: [reply(200, {}, '12345', 'OK'), '67890'] });
  const err = await ctx.fetchText(URL1, { maxBytes: 8 }).catch((e) => e);
  assert.equal(err.code, 'response_too_large');
  assert.equal(err.maxBytes, 8);
  assert.equal(isRetryableError(err), false);
  assert.equal(spawn.calls[0].child.killed, true);
  assert.equal(await make({ stdout: reply(200, {}, '12345678', 'OK') }).ctx.fetchText(URL1, { maxBytes: 8 }), '12345678', 'exactly maxBytes is fine');
  const declared = await make({ stdout: reply(200, { 'content-length': '999' }, 'a', 'OK') }).ctx.fetchText(URL1, { maxBytes: 8 }).catch((e) => e);
  assert.equal(declared.code, 'response_too_large', 'declared content-length over the cap is refused');
  const viaResponse = await make({ stdout: [reply(200, { 'set-cookie': 'a=1' }, 'xxxx', 'OK'), 'yyyy'] }).ctx.fetchResponse(URL1, { maxBytes: 5 }).catch((e) => e);
  assert.equal(viaResponse.code, 'response_too_large');
  assert.equal(viaResponse.headers.get('set-cookie'), 'a=1', 'headers survive on the size error');
  await assert.rejects(make({}).ctx.fetchText(URL1, { maxBytes: 0 }), TypeError);
}

// ---- onResponse -----------------------------------------------------------------------
{
  const seen = [];
  const { ctx } = make({ stdout: reply(200, { etag: 'e1' }, '{}', 'OK') });
  await ctx.fetchJson(URL1, { onResponse: (r) => seen.push([r.status, r.headers.get('etag')]) });
  assert.deepEqual(seen, [[200, 'e1']]);
  const seen2 = [];
  await make({ stdout: reply(429, {}, '', 'Too Many') }).ctx.fetchJson(URL1, { onResponse: (r) => seen2.push(r.status) }).catch(() => {});
  assert.deepEqual(seen2, [429], 'onResponse also fires for non-2xx');
}

// ---- fetchResponse -------------------------------------------------------------------------
{
  const { ctx } = make({ stdout: reply(200, { 'x-a': '1' }, 'body', 'OK') });
  const res = await ctx.fetchResponse(URL1);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-a'), '1');
  assert.equal(await res.text(), 'body');
  const nc = await make({ stdout: reply(204, {}, '', 'No Content') }).ctx.fetchResponse(URL1);
  assert.equal(nc.status, 204);
}

// ---- redirects: refused like the Node transport, never followed ------------------------------------
{
  const { ctx } = make({ stdout: reply(302, { location: 'http://127.0.0.1/' }, '', 'Found') });
  const err = await ctx.fetchJson(URL1).catch((e) => e);
  assert.ok(err instanceof TypeError);
  assert.equal(err.cause.message, 'unexpected redirect');
  const manual = make({ stdout: reply(302, { location: '/next' }, '', 'Found') }).ctx;
  const res = await manual.fetchResponse(URL1, { redirect: 'manual' });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/next');
  const err2 = await manual.fetchText(URL1, { redirect: 'manual' }).catch((e) => e);
  assert.equal(err2.status, 302);
  assert.equal(err2.location, '/next');
}

// ---- abort kills the process ------------------------------------------------------------------------
{
  const { ctx, spawn } = make({ hang: true });
  const ac = new AbortController();
  const p = ctx.fetchJson(URL1, { signal: ac.signal });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(spawn.calls.length, 1);
  ac.abort();
  const err = await p.catch((e) => e);
  assert.equal(err.name, 'AbortError');
  assert.equal(spawn.calls[0].child.killed, true);
  const pre = new AbortController();
  pre.abort();
  const { ctx: c2, spawn: s2 } = make({ hang: true });
  await assert.rejects(c2.fetchJson(URL1, { signal: pre.signal }), { name: 'AbortError' });
  assert.equal(s2.calls.length, 0, 'an already-aborted signal never spawns');
}

// ---- timeout kills the process and tags timedOut ----------------------------------------------------------
{
  const { ctx, spawn } = make({ hang: true });
  const err = await ctx.fetchJson(URL1, { timeoutMs: 30 }).catch((e) => e);
  assert.equal(err.timedOut, true);
  assert.equal(isRetryableError(err), false);
  assert.equal(spawn.calls[0].child.killed, true);
}

// ---- blocked addresses are rejected before spawning ---------------------------------------------------------------
{
  for (const addr of ['127.0.0.1', '10.1.2.3', '169.254.169.254', '192.168.0.5', '::1']) {
    const spawn = fakeSpawn({ stdout: reply(200, {}, '{}', 'OK') });
    const viaDns = makeCurlCtx({ spawn, resolve: async () => ['93.184.216.34', addr] });
    const err = await viaDns.fetchJson('https://evil.example.com/x').catch((e) => e);
    assert.equal(err.code, 'ECAREEROPS_BLOCKED_ADDRESS', `DNS answer ${addr}`);
    assert.equal(isRetryableError(err), false);
    assert.equal(spawn.calls.length, 0, `spawn not called for ${addr}`);
  }
  for (const literal of ['http://127.0.0.1/x', 'http://10.0.0.1/x', 'http://169.254.169.254/latest', 'http://[::1]/x', 'http://2130706433/x']) {
    const spawn = fakeSpawn({});
    const ctx = makeCurlCtx({ spawn, resolve: async () => { throw new Error('literal IPs must not be resolved'); } });
    const err = await ctx.fetchText(literal).catch((e) => e);
    assert.equal(err.code, 'ECAREEROPS_BLOCKED_ADDRESS', literal);
    assert.equal(spawn.calls.length, 0);
  }
  const spawn = fakeSpawn({});
  const ctx = makeCurlCtx({ spawn, resolve: publicResolve });
  await assert.rejects(ctx.fetchText('file:///etc/passwd'), TypeError);
  await assert.rejects(ctx.fetchText('ftp://example.com/x'), TypeError);
  assert.equal(spawn.calls.length, 0);
}

// ---- DNS result is pinned (IPv6-only name) ---------------------------------------------------------------------------
{
  const spawn = fakeSpawn({ stdout: reply(200, {}, 'x', 'OK') });
  const ctx = makeCurlCtx({ spawn, resolve: async () => ['2606:4700::1111'] });
  await ctx.fetchText('https://example.com:8443/x');
  const a = spawn.calls[0].args;
  assert.equal(a[a.indexOf('--resolve') + 1], 'example.com:8443:[2606:4700::1111]');
}

// ---- opt-in: routing and "never calls spawn" ------------------------------------------------------------------------------
{
  const calls = [];
  const base = () => ({
    transport: 'http',
    fetchJson: async (u) => { calls.push(['json', u]); return { via: 'base' }; },
    fetchText: async (u) => { calls.push(['text', u]); return 'base'; },
    fetchResponse: async (u) => { calls.push(['resp', u]); return new Response('base'); },
    keep: 42,
  });
  // hosts filter: other hosts use the base ctx, curl host uses spawn
  const spawn = fakeSpawn({ stdout: reply(200, {}, '{"via":"curl"}', 'OK') });
  const ctx = makeCurlCtx({ base, spawn, resolve: publicResolve, hosts: ['myworkdayjobs.com'] });
  assert.equal(ctx.keep, 42, 'other ctx members are kept');
  assert.equal(ctx.transport, 'curl');
  assert.deepEqual(await ctx.fetchJson('https://other.example.org/a'), { via: 'base' });
  assert.equal(await ctx.fetchText('https://other.example.org/a'), 'base');
  assert.equal(await (await ctx.fetchResponse('https://other.example.org/a')).text(), 'base');
  assert.equal(spawn.calls.length, 0, 'non-matching host never calls spawn');
  assert.deepEqual(await ctx.fetchJson('https://x.myworkdayjobs.com/a'), { via: 'curl' });
  assert.equal(spawn.calls.length, 1);
  // enabled:false returns the base ctx and never spawns
  const off = makeCurlCtx({ base, spawn, enabled: false });
  assert.equal(off.transport, 'http');
  await off.fetchJson('https://x.myworkdayjobs.com/a');
  assert.equal(spawn.calls.length, 1);
  // default base is makeHttpCtx
  assert.equal(typeof makeCurlCtx({ spawn }).normalizePostingUrl, 'function');
}

// ---- missing curl: clear error ---------------------------------------------------------------------------------------------------
{
  const enoent = Object.assign(new Error('spawn curl ENOENT'), { code: 'ENOENT' });
  const asEvent = make({ error: enoent }, { platform: 'win32' });
  const err = await asEvent.ctx.fetchJson(URL1).catch((e) => e);
  assert.equal(err.code, 'ECURL_MISSING');
  assert.match(err.message, /curl\.exe.*PATH/);
  const throwing = makeCurlCtx({ spawn: () => { throw enoent; }, resolve: publicResolve, platform: 'linux' });
  const err2 = await throwing.fetchText(URL1).catch((e) => e);
  assert.equal(err2.code, 'ECURL_MISSING');
  assert.match(err2.message, /"curl"/);
}

// ---- curl failures -------------------------------------------------------------------------------------------------------------------
{
  const { ctx } = make({ stdout: '', code: 6, stderr: 'curl: (6) Could not resolve host' });
  const err = await ctx.fetchJson(URL1).catch((e) => e);
  assert.match(err.message, /curl failed \(exit 6\): curl: \(6\) Could not resolve host/);
  assert.equal(err.status, undefined);
  const t = await make({ stdout: '', code: 28, stderr: 'timeout' }).ctx.fetchJson(URL1).catch((e) => e);
  assert.equal(t.timedOut, true);
}

console.log('curl-transport tests ok');
