import assert from 'node:assert/strict';
import { once } from 'node:events';
import { get } from 'node:http';
import { test } from 'node:test';
import { createApp } from './server.js';
import { ShadowGuides } from './shadow-guides.js';

async function start(t, upstream) {
  const server = createApp(upstream).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const search = (id, headers) => fetch(origin + '/search?name=test', {
    headers: { ...(id !== undefined && { 'X-TheCrag-Session': id }), ...headers },
  });
  const detail = (id, headers, suffix = '') => fetch(origin + '/detail?source=thecrag&kind=climb&id=31' + suffix, {
    headers: { ...(id !== undefined && { 'X-TheCrag-Session': id }), ...headers },
  });
  const login = (headers, body = '{"username":"user","password":"secret"}') =>
    fetch(origin + '/session', {
      method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', ...headers }, body,
    });
  const disconnect = id => fetch(origin + '/session', {
    method: 'DELETE', headers: { Origin: origin, 'X-TheCrag-Session': id },
  });
  return { origin, search, detail, login, disconnect };
}

test('theCrag login isolates tabs, rejects unknown sessions and disconnects one tab', async t => {
  const adapters = t.mock.method(ShadowGuides.prototype, 'adapters', () => []);
  const { search, login, disconnect } = await start(t, async (url, init) => {
    if (init.method === 'POST') return new Response(null, { status: 302, headers: { Location: '/home' } });
    if (url.includes('/api/account/id/me')) return Response.json({ data: { id: 123 } });
    return new Response('<input name="D:CSRF" value="test">', {
      headers: { 'Set-Cookie': 'ApacheSessionID=mock; Path=/; Secure; HttpOnly' },
    });
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const response = await login();
  assert.equal(response.status, 201);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('set-cookie'), null);
  const data = await response.json();
  assert.deepEqual(Object.keys(data), ['id']);
  const a = data.id;
  assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal((await search(crypto.randomUUID())).status, 401);
  assert.equal((await search('')).status, 401);
  assert.equal((await search(a, { Origin: 'https://example.org' })).status, 403);
  assert.equal(adapters.mock.callCount(), 0);
  const { id: b } = await (await login()).json();
  assert.notEqual(a, b);
  assert.equal((await search(a)).status, 200);
  assert.equal((await search()).status, 200);
  assert.equal((await search(b)).status, 200);
  assert.equal((await disconnect(a)).status, 204);
  assert.equal((await search(a)).status, 401);
  assert.equal((await search(b)).status, 200);
  const [first, anonymous, second, remaining] = adapters.mock.calls.map(call => call.arguments[0].signedIn);
  assert.ok(first && second);
  assert.notEqual(first, second);
  assert.equal(anonymous, undefined);
  assert.equal(remaining, second);
  t.mock.timers.tick(30 * 60 * 1000);
  assert.equal((await search(b)).status, 401);
});

test('theCrag rejects cross-origin and malformed sign-ins and sanitizes upstream errors', async t => {
  const upstream = t.mock.fn(async () => { throw new Error('upstream secret'); });
  const { origin, login, search } = await start(t, upstream);
  const id = crypto.randomUUID();
  const [remote] = await once(get(origin + '/browse?id=123', {
    headers: { Host: 'example.org', 'X-TheCrag-Session': id },
  }), 'response');
  remote.resume();
  assert.equal(remote.statusCode, 403);
  assert.equal((await login({ Origin: 'https://example.org' })).status, 403);
  assert.equal((await login({ 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await login({}, '{')).status, 400);
  assert.equal((await login({}, 'é'.repeat(2049))).status, 413);
  assert.equal((await login({ 'X-TheCrag-Session': id })).status, 400);
  assert.equal((await login({ 'X-TheCrag-Session': '' })).status, 400);
  assert.equal(upstream.mock.callCount(), 0);
  const failed = await login();
  assert.equal(failed.status, 401);
  assert.doesNotMatch(await failed.text(), /secret/);
  assert.equal(failed.headers.get('cache-control'), 'no-store');
  assert.equal((await search(id)).status, 401);
});

test('theCrag detail uses signed-in sessions or explicit keys without mixing concurrent access', async t => {
  const requests = [];
  const { detail, login, disconnect } = await start(t, async (url, init) => {
    const page = new URL(url);
    const headers = new Headers(init.headers);
    requests.push({ path: page.pathname, key: headers.get('X-CData-Key'), cookie: headers.get('Cookie') });
    if (init.method === 'POST') return new Response(null, { status: 302, headers: { Location: '/home' } });
    if (page.pathname === '/api/account/id/me') return Response.json({ data: { id: 123 } });
    if (page.pathname === '/api/node/id/31') {
      const keyed = new Headers(init.headers).has('X-CData-Key');
      return Response.json({ data: { id: '31', type: 'route', name: keyed ? 'Key detail' : 'Signed-in detail',
        grade: 'V4', stars: 0, numberPhotos: 0, topos: [], beta: [] } });
    }
    return new Response('<input name="D:CSRF" value="test">', {
      headers: { 'Set-Cookie': 'ApacheSessionID=mock; Path=/; Secure; HttpOnly' },
    });
  });
  const { id } = await (await login()).json();
  assert.equal((await detail(undefined, {}, '&local=1')).status, 204);
  const [signed, keyed] = await Promise.all([
    detail(id),
    detail(undefined, { 'X-TheCrag-Key': 'dummy-key' }),
  ]);
  assert.equal(signed.status, 200);
  assert.equal(keyed.status, 200);
  assert.equal((await signed.json()).detail.name, 'Signed-in detail');
  assert.equal((await keyed.json()).detail.name, 'Key detail');
  const precedence = await detail(id, { 'X-TheCrag-Key': 'dummy-key' });
  assert.equal(precedence.status, 200);
  assert.equal((await precedence.json()).detail.name, 'Key detail');
  const nodeRequests = requests.filter(request => request.path === '/api/node/id/31');
  assert.ok(nodeRequests.some(request => request.cookie?.includes('ApacheSessionID=mock') && !request.key));
  assert.ok(nodeRequests.filter(request => request.key).every(request => !request.cookie));
  assert.equal((await disconnect(id)).status, 204);
  assert.equal((await detail(id)).status, 401);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const expiring = await (await login()).json();
  assert.equal((await detail(expiring.id)).status, 200);
  t.mock.timers.tick(30 * 60 * 1000);
  assert.equal((await detail(expiring.id)).status, 401);
  assert.equal(requests.filter(request => request.path === '/api/node/id/31').length, 4);
});
