import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import { createApp } from './server.js';
import { ShadowGuides } from './shadow-guides.js';
import { ShadowStore } from './shadow-store.js';
import { warmAreas } from './warm.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const wall = 'Example Wall';
const climbName = 'Midnight Lightning';

async function isolatedStore(t) {
  const schema = 'shadow_test_' + randomUUID().replaceAll('-', '');
  const admin = new Pool({ connectionString: databaseUrl });
  const store = new ShadowStore(databaseUrl, { schema });
  t.after(async () => {
    await store.close();
    try {
      await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    } finally {
      await admin.end();
    }
  });
  await admin.query('CREATE SCHEMA ' + schema);
  await store.init();
  return { store, schema };
}

async function serve(store, request) {
  const server = createApp(request, { store }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    response: async (path, options) => fetch(`http://127.0.0.1:${server.address().port}${path}`, options),
    get: async (path, options) => {
      const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, options);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      return response.json();
    },
    close: () => server.listening && new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
  };
}

function areaRoute(id, title, difficulty = 'V3') {
  return { type: 'Route', id, title, difficulty, route_types: ['Boulder'] };
}

function projectHit(id, title, breadcrumbs, difficulty = 'V3') {
  return { _source: {
    id: 'routes.' + id, type: 'Route', title, breadcrumbs, difficulty: { string: difficulty },
    url: 'https://www.mountainproject.com/route/' + id, tags: ['Boulder'],
  } };
}

function areaHit(id = 456, title = wall) {
  return { _source: {
    id: 'areas.' + id, type: 'Area', title, breadcrumbs: 'California', location: [-122.27, 37.89],
    url: `https://www.mountainproject.com/area/${id}/example-wall`,
  } };
}

function projectSearch(hits) {
  return Response.json({ total: { value: hits.length, relation: 'eq' }, hits });
}

function projectListing({ id = 456, title = wall, grade = 'V3', child = true } = {}) {
  const children = id === 999 ? [] : [areaRoute(123, climbName, grade)];
  if (child) children.push({ type: 'Area', id: 457, title: 'Sector A' }, { type: 'Area', id: 458, title: ' ' });
  return Response.json({
    id, title, parent: { id: 321, name: 'California' }, breadcrumbs: 'California',
    is_leaf: !child, sections: [], access_notes: [],
    route_type_counts: { total: id === 999 ? 0 : 1 }, child_areas_count: child ? 2 : 0, children,
  });
}

function simulatedGuides(project, crag = () => Response.json({ data: [] }), kaya = () =>
  Response.json({ data: { webSearchForClimb: [], webSearchForLocation: [] } })) {
  const calls = [];
  const request = (url, init) => {
    const page = new URL(url);
    const key = new Headers(init?.headers).get('X-CData-Key');
    calls.push({ host: page.host, path: page.pathname, key });
    if (page.host !== 'www.thecrag.com') assert.equal(key, null);
    switch (page.host) {
      case 'www.mountainproject.com': return project(page, init);
      case 'www.thecrag.com': return crag(page, init);
      case 'kaya-beta.kayaclimb.com': return kaya(page, init);
      case 'api.openbeta.io': return Response.json({ data: { areas: [] } });
      case 'typesense-01.openbeta.io': return Response.json({ found: 0, page: 1, search_cutoff: false, hits: [] });
      case 'vlcapi.vertical-life.info': return Response.json({ items: [] });
      default: assert.fail('Unexpected simulated provider ' + page.host);
    }
  };
  return { request, calls, projectCalls: () => calls.filter(call => call.host === 'www.mountainproject.com').length };
}

const search = (name, suffix = '') => '/search?' + new URLSearchParams({ name }) + suffix;
const browse = '/browse?id=456';
const ids = data => data.climbs.flatMap(item => item.sources.map(source => source.externalId)).sort();
const status = (data, providerId, operation) => data.providerStatuses.find(item =>
  item.providerId === providerId && item.operation === operation)?.status;

test('KAYA keeps page one when page two aborts and bounds a hanging provider', { timeout: 1000 }, async () => {
  const controller = new AbortController();
  let calls = 0;
  const request = (_url, init) => {
    calls += 1;
    if (calls === 1) {
      const location = { id: '1720', slug: 'example-wall', name: wall, latitude: null, longitude: null,
        location_type: { id: '2', name: 'Destination' }, parent_location: null };
      return Promise.resolve(Response.json({ data: {
        webClimbsForLocation: Array.from({ length: 25 }, (_, index) => ({
          id: String(index + 1), slug: 'climb-' + index, name: 'Climb ' + index,
          climb_type: { name: 'Boulder' }, grade: { name: 'V3' }, gym: null, board: null,
          destination: location, area: null, subarea: null, angle: null,
        })),
        webLocationsForLocation: [],
      } }));
    }
    return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }));
  };
  const guides = new ShadowGuides(request, {});
  const result = guides.native('kaya', 'getAreaRoutes', ['1720', { includeChildren: true }], controller.signal);
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  const outcome = await result;
  assert.equal(calls, 2);
  assert.equal(outcome.result.candidates.length, 25);
  assert.equal(outcome.result.complete, false);
  assert.equal(outcome.metadata.truncated, true);

  const hangingController = new AbortController();
  const hangingGuides = new ShadowGuides(() => new Promise(() => {}), {});
  const hanging = hangingGuides.native('kaya', 'getAreaRoutes', ['1720', { includeChildren: true }], hangingController.signal);
  hangingController.abort();
  await assert.rejects(hanging, { name: 'AbortError' });
});

async function eventually(check) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const value = await check();
    if (value) return value;
    await delay(20);
  }
  assert.fail('Expected background work to finish.');
}

test('warm and restart restore adapter entities and directory metadata with live discovery on misses', { skip: !databaseUrl }, async t => {
  const { store, schema } = await isolatedStore(t);
  let grade = 'V3';
  const fixture = simulatedGuides((url, init) => {
    if (url.pathname.includes('/areas/')) return projectListing({ grade });
    if (JSON.parse(init.body).types[0] === 'Area') return projectSearch([areaHit()]);
    if (url.searchParams.get('q') === climbName) {
      return projectSearch([
        projectHit(123, climbName, 'California > ' + wall, grade),
        projectHit(789, climbName, 'Ohio > Other Wall'),
        projectHit(790, 'Midnight Frightening', 'California > ' + wall),
        projectHit(791, 'Midnight Rightening', 'California > ' + wall),
      ]);
    }
    return projectSearch([]);
  });

  const guides = new ShadowGuides(fixture.request, store);
  const output = [];
  await warmAreas(guides, '456,mountain-project:456', line => output.push(line));
  assert.equal(output.length, 1);
  assert.equal(fixture.projectCalls(), 1);
  assert.equal(fixture.calls.length, 1);

  const first = await serve(store, fixture.request);
  t.after(() => first.close());
  const preview = await first.get(browse + '&local=1');
  assert.equal(fixture.projectCalls(), 1);
  assert.equal(preview.name, wall);
  assert.deepEqual(preview.parent, { id: 321, name: 'California' });
  assert.equal(preview.areas[0].name, 'Sector A');
  assert.ok(preview.issues.some(issue => issue.status === 'unnamed'));
  assert.deepEqual(ids(await first.get(search('Midnight', '&local=1'))), ['123']);
  assert.equal(fixture.projectCalls(), 1);

  const crawled = await first.get(search(climbName, '&refresh=1'));
  assert.deepEqual(ids(crawled), ['123', '789', '790', '791']);
  const afterSearch = fixture.projectCalls();
  await first.close();

  const restartedStore = new ShadowStore(databaseUrl, { schema });
  t.after(() => restartedStore.close());
  const restarted = await serve(restartedStore, fixture.request);
  t.after(() => restarted.close());
  const repeated = await restarted.get(search(climbName));
  assert.deepEqual(ids(repeated), ids(crawled));
  assert.equal(fixture.projectCalls(), afterSearch);
  assert.equal(status(repeated, 'mountain-project', 'search'), 'local');
  assert.ok(!repeated.issues.some(issue => issue.providerId === 'mountain-project' && issue.status === 'incomplete'));
  assert.ok(repeated.providerStatuses.every(item => Number.isInteger(item.durationMs) && item.durationMs >= 0));
  assert.deepEqual(ids(await restarted.get(search(climbName, '&region=California&area=example-wall'))), ['123', '790', '791']);
  assert.equal(fixture.projectCalls(), afterSearch);

  const partial = await restarted.get(search('Midnight'));
  assert.ok(ids(partial).includes('123'));
  assert.equal(fixture.projectCalls(), afterSearch + 1);
  const filteredMiss = await restarted.get(search(climbName, '&region=Arizona'));
  assert.deepEqual(ids(filteredMiss), []);
  assert.equal(fixture.projectCalls(), afterSearch + 2);

  const lookedUp = await restarted.get('/search?area=Example+Wall&region=California&refresh=1');
  assert.equal(lookedUp.areas[0].name, wall);
  const beforeBrowse = fixture.projectCalls();
  const page = await restarted.get(browse + '&label=Example+Wall');
  assert.equal(fixture.projectCalls(), beforeBrowse);
  assert.equal(status(page, 'mountain-project', 'searchAreas'), 'local');
  assert.equal(status(page, 'mountain-project', 'getAreaRoutes'), 'local');
  assert.equal(status(page, 'openbeta', 'searchAreas'), 'live');

  grade = 'V7';
  await restarted.get(search(climbName, '&refresh=1'));
  const updatedListing = await restarted.get(browse + '&local=1');
  assert.equal(updatedListing.climbs[0].sources[0].grade, 'V7');
  assert.deepEqual(updatedListing.climbs[0].sources[0].areas, ['California', wall]);

  const { rows } = await store.pool.query('SELECT kind, native_id FROM shadow_entities ORDER BY kind, native_id');
  assert.deepEqual(rows.map(row => row.native_id), ['456', '457', '123', '789', '790', '791']);
});

test('Mountain Project hints share trusted listings without poisoning other reads', { skip: !databaseUrl }, async t => {
  const { store } = await isolatedStore(t);
  let listingRequests = 0;
  let failListings = false;
  let release;
  let gate = Promise.resolve();
  const fixture = simulatedGuides(async url => {
    if (!url.pathname.includes('/areas/')) return projectSearch([areaHit()]);
    listingRequests += 1;
    await gate;
    if (failListings) throw new Error('offline');
    return Response.json({
      id: 456, title: wall, parent: { id: 321, name: 'California' }, breadcrumbs: 'California',
      is_leaf: false, sections: [], access_notes: [], route_type_counts: { total: 1 },
      children: [areaRoute(123, climbName)],
    });
  });
  await store.saveSearch('mountain-project', 'area', [{
    externalId: '456', scope: 'area', name: wall, coordinates: null, ancestors: [], childAreasCount: 0,
  }]);
  const noCountArea = { externalId: '777', scope: 'area', name: 'No Count', coordinates: null, ancestors: [] };
  await store.saveSearch('mountain-project', 'area', [noCountArea]);
  await store.saveSearch('mountain-project', 'area', [noCountArea]);
  assert.equal(Object.hasOwn(await store.area('mountain-project', '777'), 'childAreasCount'), false);
  const app = await serve(store, fixture.request);
  t.after(() => app.close());
  const url = browse + '&label=Example+Wall';
  gate = new Promise(resolve => { release = resolve; });
  const firstReads = [app.get(url + '&mp-child-count=0'), app.get(url + '&mp-child-count=1')];
  await eventually(() => listingRequests === 1);
  release();
  const [matching, conflicting] = await Promise.all(firstReads);
  assert.equal(listingRequests, 1);
  assert.equal(status(matching, 'mountain-project', 'getAreaRoutes'), 'incomplete');
  assert.equal(status(conflicting, 'mountain-project', 'getAreaRoutes'), 'incomplete');
  assert.ok(!matching.issues.some(issue => issue.providerId === 'mountain-project' && issue.message?.includes('child-area list')));
  assert.ok(conflicting.issues.some(issue => issue.providerId === 'mountain-project' && issue.message?.includes('child-area list')));
  assert.deepEqual(ids(matching), ['123']);
  assert.deepEqual(ids(conflicting), ['123']);

  const [againMatching, againConflicting] = await Promise.all([
    app.get(url + '&mp-child-count=0'), app.get(url + '&mp-child-count=1'),
  ]);
  assert.equal(listingRequests, 1);
  assert.equal(status(againMatching, 'mountain-project', 'getAreaRoutes'), 'local');
  assert.ok(!againMatching.issues.some(issue => issue.providerId === 'mountain-project' && issue.message?.includes('child-area list')));
  assert.ok(againConflicting.issues.some(issue => issue.providerId === 'mountain-project' && issue.message?.includes('child-area list')));
  assert.deepEqual(ids(againMatching), ['123']);

  failListings = true;
  const offline = await app.get(url + '&mp-child-count=1&refresh=1');
  assert.equal(status(offline, 'mountain-project', 'getAreaRoutes'), 'stale');
  assert.deepEqual(ids(offline), ['123']);
});

test('anonymous loads are shared across disconnects and empty searches still hit guides', { skip: !databaseUrl }, async t => {
  const { store } = await isolatedStore(t);
  const controller = new AbortController();
  const fixture = simulatedGuides(async () => {
    await delay(125);
    return projectSearch([projectHit(123, climbName, 'California > ' + wall)]);
  });
  const app = await serve(store, fixture.request);
  t.after(() => app.close());

  const first = assert.rejects(app.get(search(climbName), { signal: controller.signal }), { name: 'AbortError' });
  await eventually(() => fixture.projectCalls() === 1);
  const others = [app.get(search(climbName)), app.get(search(climbName))];
  controller.abort();
  await first;
  for (const result of await Promise.all(others)) assert.deepEqual(ids(result), ['123']);
  assert.equal(fixture.projectCalls(), 1);

  const before = fixture.calls.filter(call => call.host === 'typesense-01.openbeta.io').length;
  await app.get(search(climbName));
  await app.get(search(climbName));
  assert.equal(fixture.calls.filter(call => call.host === 'typesense-01.openbeta.io').length, before + 2);
  assert.equal(fixture.projectCalls(), 1);
});

test('expired entities and listings return immediately and retain data on failed refresh', { skip: !databaseUrl }, async t => {
  const { store } = await isolatedStore(t);
  let releaseSearch;
  let releaseListing;
  const searchGate = new Promise(resolve => { releaseSearch = resolve; });
  const listingGate = new Promise(resolve => { releaseListing = resolve; });
  let holdListings = false;
  let partialListing = false;
  const fixture = simulatedGuides(async url => {
    if (url.pathname.includes('/areas/999')) return projectListing({ id: 999, child: false });
    if (url.pathname.includes('/areas/')) {
      if (partialListing) return Response.json({
        id: 456, title: wall, is_leaf: false, sections: [], access_notes: [],
        route_type_counts: { total: 1 }, child_areas_count: 1, children: [],
      });
      if (!holdListings) return projectListing();
      await listingGate;
      return new Response(null, { status: 503 });
    }
    await searchGate;
    return projectSearch([projectHit(123, climbName, 'California > ' + wall, 'V9')]);
  });
  const guides = new ShadowGuides(fixture.request, store);
  await warmAreas(guides, '456,999', () => {});
  const app = await serve(store, fixture.request);
  t.after(() => app.close());
  t.after(() => { releaseSearch(); releaseListing(); });

  await store.pool.query("UPDATE shadow_entities SET updated_at = now() - interval '2 days' WHERE kind = 'climb'");
  await store.pool.query("UPDATE shadow_listing_state SET checked_at = now() - interval '8 days' WHERE area_id = '456'");
  await store.pool.query("UPDATE shadow_listing_state SET checked_at = now() - interval '59 minutes' WHERE area_id = '999'");

  const freshEmpty = await app.get('/browse?id=999&label=Empty&local=1');
  assert.equal(status(freshEmpty, 'mountain-project', 'getAreaRoutes'), 'local');
  assert.deepEqual(ids(freshEmpty), []);
  await store.pool.query("UPDATE shadow_listing_state SET checked_at = now() - interval '61 minutes' WHERE area_id = '999'");
  const emptyStale = await app.get('/browse?id=999&label=Empty&local=1');
  assert.equal(status(emptyStale, 'mountain-project', 'getAreaRoutes'), 'stale');

  const aged = await app.get(search(climbName), { signal: AbortSignal.timeout(2000) });
  assert.equal(status(aged, 'mountain-project', 'search'), 'stale');
  assert.equal(aged.climbs[0].sources[0].grade, 'V3');
  assert.ok(aged.issues.some(issue => issue.providerId === 'mountain-project' && issue.status === 'stale'));
  releaseSearch();
  await eventually(async () => (await store.search('mountain-project', 'climb', climbName))[0].payload.grade === 'V9');

  holdListings = true;
  const listingUrl = browse + '&label=Example+Wall';
  const [oldA, oldB] = await Promise.all([
    app.get(listingUrl, { signal: AbortSignal.timeout(2000) }),
    app.get(listingUrl, { signal: AbortSignal.timeout(2000) }),
  ]);
  for (const old of [oldA, oldB]) {
    assert.equal(old.climbs[0].sources[0].grade, 'V9');
    assert.equal(status(old, 'mountain-project', 'getAreaRoutes'), 'stale');
    assert.ok(old.issues.some(issue => issue.providerId === 'mountain-project' && issue.status === 'stale'));
  }
  const listingCalls = () => fixture.calls.filter(call => call.path.endsWith('/areas/456')).length;
  await eventually(() => listingCalls() === 2);
  assert.equal(listingCalls(), 2);
  releaseListing();

  const forced = await app.get(listingUrl + '&refresh=1');
  assert.deepEqual(ids(forced), ['123']);
  assert.equal(status(forced, 'mountain-project', 'getAreaRoutes'), 'stale');
  assert.equal(listingCalls(), 2);
  assert.equal((await store.listing('mountain-project', '456')).stale, true);

  await store.pool.query("UPDATE shadow_entities SET updated_at = now() - interval '8 days' WHERE kind = 'climb'");
  assert.deepEqual(ids(await app.get(search(climbName, '&local=1'))), []);
  await assert.rejects(warmAreas(guides, '456', () => {}), /failed to warm/);
  await assert.rejects(warmAreas(guides, 'thecrag:../private', () => {}), /POPULAR_AREA_IDS/);

  partialListing = true;
  await warmAreas(guides, '456', () => {});
  const retained = await store.listing('mountain-project', '456');
  assert.equal(retained.result.candidates[0].grade, 'V9');
  assert.deepEqual(retained.result.childAreas.areas.map(area => area.name), ['Sector A']);
  assert.equal(retained.result.childAreas.complete, false);
});

test('only anonymous theCrag entities enter the shadow database and denied statuses survive transport', { skip: !databaseUrl }, async t => {
  const { store } = await isolatedStore(t);
  const fixture = simulatedGuides(() => projectSearch([projectHit(123, climbName, 'California > ' + wall)]), (url, init) => {
    const key = new Headers(init.headers).get('X-CData-Key');
    if (url.pathname.includes('/facet/')) {
      assert.match(key, /^key=test-[ab];$/);
      return Response.json({ data: [{ id: key.includes('-a') ? 42 : 43, type: 'route', name: climbName }] });
    }
    if (url.pathname.includes('/node/id/')) {
      const id = Number(url.pathname.split('/').at(-1));
      return Response.json({ data: { id, type: 'route', name: climbName, grade: 'V8', ancestors: [] } });
    }
    assert.equal(key, null);
    if (url.searchParams.get('search') === 'Denied') return new Response(null, { status: 403 });
    return Response.json({ data: [{ id: 41, type: 'route', name: climbName }] });
  });
  const app = await serve(store, fixture.request);
  t.after(() => app.close());

  assert.deepEqual(ids(await app.get(search(climbName))), ['123', '41']);
  const before = fixture.calls.length;
  const requests = ['a', 'a', 'b'].map(suffix =>
    app.get(search(climbName), { headers: { 'X-TheCrag-Key': 'test-' + suffix } }));
  const [a1, a2, b] = await Promise.all(requests);
  assert.deepEqual(ids(a1), ['123', '41', '42']);
  assert.deepEqual(ids(a2), ['123', '41', '42']);
  assert.deepEqual(ids(b), ['123', '41', '43']);
  assert.equal(fixture.calls.slice(before).filter(call => call.path.includes('/facet/')).length, 3);
  assert.equal(fixture.projectCalls(), 1);
  assert.ok(!JSON.stringify([a1, a2, b]).includes('test-'));

  assert.deepEqual(ids(await app.get(search(climbName, '&local=1'))), ['123', '41']);
  assert.deepEqual(ids(await app.get(search(climbName, '&local=1'), { headers: { 'X-TheCrag-Key': 'test-b' } })), ['123', '41']);
  const denied = await app.get(search('Denied'));
  assert.equal(status(denied, 'thecrag', 'search'), 'denied');
  assert.ok(denied.issues.some(issue => issue.providerId === 'thecrag' && issue.status === 'denied'));
  const lookupCalls = fixture.calls.filter(call => call.path.includes('/api/lookup/')).length;
  const backoff = await app.get(search('Denied'));
  assert.equal(status(backoff, 'thecrag', 'search'), 'denied');
  assert.equal(fixture.calls.filter(call => call.path.includes('/api/lookup/')).length, lookupCalls);

  const { rows } = await store.pool.query("SELECT native_id, payload FROM shadow_entities WHERE provider = 'thecrag'");
  assert.deepEqual(rows.map(row => row.native_id), ['41']);
  assert.ok(!JSON.stringify(rows).includes('test-'));
});

test('database failures leave normal guide lookups available', { skip: !databaseUrl }, async t => {
  const { store } = await isolatedStore(t);
  await store.pool.query('ALTER TABLE shadow_entities RENAME TO unavailable_entities');
  const warning = t.mock.method(console, 'warn', () => {});
  const fixture = simulatedGuides(() => projectSearch([projectHit(123, climbName, 'California > ' + wall)]));
  const app = await serve(store, fixture.request);
  t.after(() => app.close());
  assert.deepEqual(ids(await app.get(search(climbName, '&local=1'))), []);
  assert.equal(fixture.calls.length, 0);
  assert.deepEqual(ids(await app.get(search(climbName))), ['123']);
  assert.equal(warning.mock.calls[0].arguments[0], 'Shadow database operation failed.');
});

test('public detail rows reuse by provider, kind and ID; refresh replaces confirmed data only', { skip: !databaseUrl }, async t => {
  const { store } = await isolatedStore(t);
  let grade = 'V3';
  let fail = false;
  const fixture = simulatedGuides(async url => {
    if (url.pathname === '/api/v2/routes/123' || url.pathname === '/api/v2/areas/123') {
      await delay(20);
      if (fail) return new Response('provider detail failure', { status: 503 });
      return Response.json({ id: 123, title: url.pathname.includes('/areas/') ? 'Area 123' : 'Climb 123',
        sections: [], access_notes: [], rating: 0, difficulty: grade, first_ascent: null });
    }
    return projectSearch([]);
  });
  const app = await serve(store, fixture.request);
  t.after(() => app.close());
  const path = '/detail?source=mountain-project&kind=climb&id=123';
  assert.equal((await app.response(path + '&local=1')).status, 204);
  const simultaneous = await Promise.all([app.get(path), app.get(path)]);
  assert.deepEqual(simultaneous.map(result => result.detail.grade), ['V3', 'V3']);
  const callsAfterFirst = fixture.projectCalls();
  assert.equal(callsAfterFirst, 1);
  assert.equal((await app.get(path)).status, 'local');
  assert.equal(fixture.projectCalls(), callsAfterFirst);
  assert.equal((await app.get(path + '&local=1')).detail.grade, 'V3');
  assert.equal((await app.get('/detail?source=mountain-project&kind=area&id=123')).detail.name, 'Area 123');
  assert.equal((await store.detail('mountain-project', 'climb', '123')).payload.grade, 'V3');
  assert.equal((await store.detail('mountain-project', 'area', '123')).payload.name, 'Area 123');
  const crag = simulatedGuides(() => projectSearch([]), url => {
    if (url.pathname === '/api/node/id/31') return Response.json({ data: {
      id: '31', type: 'route', name: 'Private Topo', grade: 'V5', stars: 0, numberPhotos: 2,
      topos: [{ id: 5, width: 100, height: 200 }],
    } });
    return Response.json({ data: [] });
  });
  const privateApp = await serve(store, crag.request);
  t.after(() => privateApp.close());
  const privateResponse = await privateApp.response('/detail?source=thecrag&kind=climb&id=31', { headers: { 'X-TheCrag-Key': 'dummy-key' } });
  assert.equal(privateResponse.status, 200);
  assert.equal(await store.detail('thecrag', 'climb', '31'), undefined);

  grade = 'V5';
  assert.equal((await app.get(path + '&refresh=1')).detail.grade, 'V5');
  fail = true;
  const stale = await app.get(path + '&refresh=1');
  assert.equal(stale.status, 'stale');
  assert.equal(stale.detail.grade, 'V5');
  assert.equal((await store.detail('mountain-project', 'climb', '123')).payload.grade, 'V5');
  await store.saveDetail('openbeta', 'climb', '123', { name: 'OpenBeta clone' });
  assert.equal((await store.detail('openbeta', 'climb', '123')).payload.name, 'OpenBeta clone');
  const { rows } = await store.pool.query('SELECT provider, kind, native_id FROM shadow_details ORDER BY provider,kind,native_id');
  assert.deepEqual(rows, [
    { provider: 'mountain-project', kind: 'area', native_id: '123' },
    { provider: 'mountain-project', kind: 'climb', native_id: '123' },
    { provider: 'openbeta', kind: 'climb', native_id: '123' },
  ]);
});

test('region search ignores a cached nested namesake and local preview is disabled', { skip: !databaseUrl }, async t => {
  const { store } = await isolatedStore(t);
  const mpState = { id: 105708959, title: 'California', is_leaf: false, sections: [], access_notes: [],
    route_type_counts: { total: 0 }, child_areas_count: 1, breadcrumbs: '',
    children: [{ type: 'Area', id: 105833388, title: 'Yosemite National Park', child_areas_count: 0 }] };
  const fixture = simulatedGuides(async (url) => {
    if (url.pathname.includes('/api/v2/areas/105708959')) return Response.json(mpState);
    if (url.pathname.includes('/api/v2/areas/107334816')) return Response.json({
      id: 107334816, title: 'California', is_leaf: true, sections: [], access_notes: [],
      route_type_counts: { total: 0 }, child_areas_count: 0, breadcrumbs: 'International > United Kingdom > Wales',
      children: [],
    });
    if (url.searchParams.get('q')) return Response.json({ total: { value: 2, relation: 'eq' }, hits: [
      { _source: { id: 'areas.107334816', type: 'Area', title: 'California',
        breadcrumbs: 'International > United Kingdom > Wales', url: 'https://www.mountainproject.com/area/107334816/california', location: [-4, 53] } },
      { _source: { id: 'areas.105708959', type: 'Area', title: 'California',
        breadcrumbs: '', url: 'https://www.mountainproject.com/area/105708959/california', location: [-120, 37] } },
    ] });
    return Response.json({ total: { value: 0, relation: 'eq' }, hits: [] });
  }, () => Response.json({ data: [] }), () => Response.json({ data: { webSearchForLocation: [] } }));
  const app = await serve(store, fixture.request);
  t.after(() => app.close());

  // Seed a cached Mountain Project row for the Wales namesake.
  await store.saveSearch('mountain-project', 'area', [{
    externalId: '107334816', scope: 'area', name: 'California', coordinates: null,
    ancestors: ['International', 'United Kingdom', 'Wales'], childAreasCount: 0,
  }]);

  // Region-only local preview must be disabled (cannot distinguish namesakes safely).
  const local = await app.response('/search?region=California&local=1');
  assert.equal(local.status, 204);

  // A live region search must still ask Mountain Project for the actual state and return its children.
  const data = await app.get('/search?region=California');
  assert.equal(data.name, 'California');
  assert.ok(data.areas.some(a => a.name === 'Yosemite National Park'));
  assert.ok(!data.areas.some(a => a.name === 'California'));
  // The search endpoint was called (not blocked by the cached nested namesake).
  assert.ok(fixture.calls.some(call => call.host === 'www.mountainproject.com' && call.path.includes('/api/v2/search')));
});

test('a cached Georgia state does not hide Georgia the country', { skip: !databaseUrl }, async t => {
  const { store } = await isolatedStore(t);
  let down = false;
  const fixture = simulatedGuides(async (url) => {
    if (down) return new Response(null, { status: 503 });
    if (url.pathname.includes('/api/v2/areas/')) return Response.json({
      id: 106554674, title: 'Georgia', is_leaf: false, sections: [], access_notes: [],
      route_type_counts: { total: 0 }, child_areas_count: 1, breadcrumbs: '',
      children: [{ type: 'Area', id: 106554675, title: 'Example Wall', child_areas_count: 0 }],
    });
    if (url.searchParams.get('q') === 'Georgia') return Response.json({ total: { value: 2, relation: 'eq' }, hits: [
      { _source: { id: 'areas.106554674', type: 'Area', title: 'Georgia', breadcrumbs: '',
        url: 'https://www.mountainproject.com/area/106554674/georgia', location: [-83, 32] } },
      { _source: { id: 'areas.125577223', type: 'Area', title: 'Georgia', breadcrumbs: 'International > Asia',
        url: 'https://www.mountainproject.com/area/125577223/georgia', location: [43, 42] } },
    ] });
    return Response.json({ total: { value: 0, relation: 'eq' }, hits: [] });
  });
  const app = await serve(store, fixture.request);
  t.after(() => app.close());

  // Only the US state of Georgia is cached.
  await store.saveSearch('mountain-project', 'area', [{
    externalId: '106554674', scope: 'area', name: 'Georgia', coordinates: null,
    ancestors: ['USA'], childAreasCount: 1,
  }]);

  const data = await app.get('/search?region=Georgia');
  assert.ok(fixture.calls.some(call => call.host === 'www.mountainproject.com' && call.path.includes('/api/v2/search')));
  assert.equal(data.ambiguous, true);
  assert.deepEqual(data.areas.map(a => a.sources.map(s => s.externalId)), [['106554674'], ['125577223']]);

  // A repeat needs no guide to answer the area search again.
  const areaSearches = () => fixture.calls.filter(call => call.path.includes('/api/v2/search')).length;
  const asked = areaSearches();
  const repeat = await app.get('/search?region=Georgia');
  assert.equal(areaSearches(), asked);
  assert.deepEqual(repeat.areas, data.areas);
  assert.equal(repeat.providerStatuses.find(item => item.providerId === 'mountain-project').status, 'local');

  await app.get('/search?region=Georgia&refresh=1');
  assert.equal(areaSearches(), asked + 1);

  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 24 * 60 * 60 * 1000 });
  await app.get('/search?region=Georgia');
  assert.equal(areaSearches(), asked + 2);
  t.mock.timers.reset();

  // Saved places still answer when the guide is down.
  down = true;
  const saved = await app.get('/search?region=Georgia&refresh=1');
  assert.deepEqual(saved.areas.map(a => a.sources.map(s => s.externalId)), [['106554674'], ['125577223']]);
  assert.ok(saved.issues.some(issue => issue.providerId === 'mountain-project' && issue.status === 'stale'));

  // Opening the state saves its listing, which must not lose the saved state label.
  down = false;
  await app.get('/browse?id=106554674');
  down = true;
  const reopened = await app.get('/search?region=Georgia&refresh=1');
  assert.deepEqual(reopened.areas.map(a => a.ancestors), [['United States'], ['International', 'Asia']]);
});

test('a guide answer is reused whole, unchanged, and only after a success', { skip: !databaseUrl }, async t => {
  const { store } = await isolatedStore(t);
  let status = 503;
  const laos = { _source: { id: 'areas.200', type: 'Area', title: "Lao People's Democratic Republic",
    breadcrumbs: 'International > Asia', url: 'https://www.mountainproject.com/area/200/laos', location: [102, 18] } };
  const fixture = simulatedGuides(() => status === 200 ? projectSearch([laos]) : new Response(null, { status }),
    () => new Response(null, { status: 403 }));
  let queryError = true;
  const guides = new ShadowGuides((url, init) => queryError && new URL(url).host === 'api.openbeta.io'
    ? Response.json({ data: { areas: [] }, errors: [{ message: 'Unavailable' }] }) : fixture.request(url, init), store);
  const search = async (provider, options) => {
    const adapter = guides.adapters({ signal: AbortSignal.timeout(5000), browsing: true, reuseAnswers: true,
      qualifies: () => false, observe() {}, report() {}, ...options }).find(item => item.providerId === provider);
    return adapter.searchAreas('Laos');
  };
  const asked = host => fixture.calls.filter(call => call.host === host).length;

  await assert.rejects(search('mountain-project'));
  await assert.rejects(search('thecrag'));
  await search('openbeta');
  assert.equal(guides.answers.size, 0);
  queryError = false;
  await search('openbeta');
  assert.equal(guides.answers.size, 1);

  // The failure was not remembered: once its short backoff ends, the guide is asked again.
  guides.backoff.clear();
  status = 200;
  const first = await search('mountain-project');
  assert.equal(asked('www.mountainproject.com'), 2);
  const expected = structuredClone(first);
  first.areas[0].name = 'Changed by a request';

  // Saved rows are found by name, so they cannot return this spelling for "Laos".
  assert.deepEqual(await store.search('mountain-project', 'area', 'Laos'), []);
  const second = await search('mountain-project');
  assert.deepEqual(second, expected);
  second.areas.length = 0;
  assert.deepEqual(await search('mountain-project'), expected);
  assert.equal(asked('www.mountainproject.com'), 2);

  // Other searches keep asking the guide.
  await search('mountain-project', { reuseAnswers: false });
  assert.equal(asked('www.mountainproject.com'), 3);

  // Keyed theCrag requests never touch remembered answers.
  await assert.rejects(guides.adapters({ signal: AbortSignal.timeout(5000), key: 'example', browsing: true, reuseAnswers: true,
    qualifies: () => false, observe() {}, report() {} }).find(item => item.adapterId === 'thecrag-api').searchAreas('Laos'));
  assert.equal(guides.answers.size, 2);
});

test('a partial detail refresh does not overwrite a confirmed public shadow row', { skip: !databaseUrl }, async t => {
  const { store } = await isolatedStore(t);
  let failPosts = false;
  const fixture = (url, init) => {
    const body = JSON.parse(init.body);
    if (body.query.includes('ClimbDetail')) return Response.json({ data: { webClimb: {
      id: '1720', slug: 'crag-route', name: 'KAYA Route', grade: { name: 'V3' }, description: null, rating: failPosts ? 5 : 4,
    } } });
    if (body.query.includes('ClimbMediaLinks')) return Response.json({ data: { webClimbMediaLinksForClimb: [] } });
    if (body.query.includes('Community')) {
      if (failPosts) return new Response('not public', { status: 503 });
      return Response.json({ data: { webPostsForClimb: [] } });
    }
    throw new Error('Unexpected KAYA detail fixture request');
  };
  const app = await serve(store, fixture);
  t.after(() => app.close());
  const path = '/detail?' + new URLSearchParams({ source: 'kaya', kind: 'climb', id: '1720', url: 'https://kaya-app.kayaclimb.com/climb/crag-route' });
  assert.equal((await app.get(path)).detail.rating, 4);
  failPosts = true;
  const refreshed = await app.get(path + '&refresh=1');
  assert.equal(refreshed.status, 'partial');
  assert.equal(refreshed.detail.rating, 5);
  assert.equal((await store.detail('kaya', 'climb', '1720')).payload.rating, 4);
});
