import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { createApp } from './server.js';

async function start(t, request) {
  const server = createApp(request).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const get = (path, init) => fetch(origin + path, init);
  get.origin = origin;
  return get;
}

function responseFor(id) {
  return Response.json({ data: [{ id: Number(id), name: 'Wall', type: 'route', grade: 'V5', ancestors: [] }] });
}

test('signed web, keyed API, and anonymous requests stay isolated and dual browse dispatches', async t => {
  const calls = [];
  const request = async (url, init = {}) => {
    const page = new URL(url);
    const headers = new Headers(init.headers);
    const cookie = headers.get('Cookie');
    const key = headers.get('X-CData-Key');
    calls.push({ path: page.pathname, cookie, key });
    if (init.method === 'POST' && page.pathname === '/CIDS/cgi-bin/cids.cgi') {
      return new Response(null, { status: 302, headers: { location: 'https://www.thecrag.com/home' } });
    }
    if (page.pathname === '/CIDS/cgi-bin/cids.cgi') {
      return new Response('<input name="D:CSRF" value="fixture">', {
        headers: { 'set-cookie': 'ApacheSessionID=fixture; Path=/; Secure; HttpOnly' },
      });
    }
    if (page.pathname === '/api/account/id/me') return Response.json({ data: { id: 12 } });
    if (page.pathname.startsWith('/api/lookup/') || page.pathname.startsWith('/api/facet/')) return responseFor(cookie ? '33' : key ? '22' : '11');
    const match = page.pathname.match(/^\/api\/node\/id\/(\d+)/);
    if (match) return Response.json({ data: { id: Number(match[1]), name: 'Wall', type: 'route', grade: 'V5', ancestors: [] } });
    return new Response(null, { status: 404 });
  };
  const get = await start(t, request);

  const signed = await get('/session', {
    method: 'POST', headers: { 'content-type': 'application/json', origin: get.origin },
    body: JSON.stringify({ username: 'fixture-user', password: 'fixture-pass' }),
  });
  assert.equal(signed.status, 201);
  const { id: session } = await signed.json();

  const combined = await get('/search?name=Wall', {
    headers: { 'X-TheCrag-Session': session, 'X-TheCrag-Key': 'fixture-key' },
  });
  assert.equal(combined.status, 200);
  const combinedData = await combined.json();
  const ids = combinedData.climbs.flatMap(item => item.sources)
    .filter(source => source.providerId === 'thecrag').map(source => source.externalId).sort();
  assert.deepEqual(ids, ['22', '33'], JSON.stringify({ issues: combinedData.issues, calls }));

  const anonymous = await get('/search?name=Wall');
  assert.equal(anonymous.status, 200);
  const anonymousIds = (await anonymous.json()).climbs.flatMap(item => item.sources)
    .filter(source => source.providerId === 'thecrag').map(source => source.externalId);
  assert.deepEqual(anonymousIds, ['11']);

  calls.length = 0;
  const browse = await get('/browse?source=thecrag&id=42&label=Wall', {
    headers: { 'X-TheCrag-Session': session, 'X-TheCrag-Key': 'fixture-key' },
  });
  assert.equal(browse.status, 200);
  assert.ok(calls.some(call => call.path === '/api/node/id/42' && call.cookie));
  assert.ok(calls.some(call => call.path === '/api/node/id/42' && call.key));
});
