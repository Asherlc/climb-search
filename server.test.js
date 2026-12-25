import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createApp } from './server.js';
import { validAreaId } from './shadow-guides.js';

const californiaCapture = JSON.parse(readFileSync(new URL('fixtures/california-region-capture.json', import.meta.url)));

async function start(t, request) {
  const server = createApp(request).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  return (path, init) => fetch(`http://127.0.0.1:${server.address().port}${path}`, init);
}

const name = 'Midnight Lightning';
const area = { uuid: 'a8bd8153-78c0-4335-9270-bfe08ff6a24e', area_name: 'Big Columbia Boulder', metadata: {}, totalClimbs: 1 };
const climb = {
  uuid: 'd0841002-ccb6-4458-981a-66997006435f', name, parent: area,
  type: { bouldering: true }, grades: { vscale: 'V8' }, metadata: {},
  pathTokens: ['California', 'Yosemite National Park', area.area_name],
};
const hit = { _source: {
  id: 'routes.123', type: 'Route', title: name, url: 'https://www.mountainproject.com/route/123',
  breadcrumbs: 'Maryland > Ilchester', tags: ['Sport'], difficulty: { string: '5.10+' },
} };

async function fixture(url, init) {
  switch (new URL(url).hostname) {
    case 'www.mountainproject.com':
      return Response.json({ total: { value: 1, relation: 'eq' }, hits: [hit] });
    case 'typesense-01.openbeta.io':
      return Response.json({ found: 1, page: 1, search_cutoff: false,
        hits: [{ document: { climbUUID: climb.uuid, climbName: name } }] });
    case 'api.openbeta.io':
      return Response.json({ data: JSON.parse(init.body).variables.uuid === climb.uuid ? { climb } : { area } });
    case 'kaya-beta.kayaclimb.com':
      return Response.json({ data: { webSearchForClimb: [], webSearchForLocation: [] } });
    case 'vlcapi.vertical-life.info':
      return Response.json({ items: [] });
    case 'www.thecrag.com':
      return Response.json({ data: [] });
    default: throw new Error('Unexpected provider');
  }
}

test('unrelated climbs with the same name keep their own locations, grades and links', async t => {
  const get = await start(t, fixture);
  const { climbs } = await (await get('/search?name=Midnight+Lightning')).json();
  assert.equal(climbs.length, 2);
  const [mp, ob] = climbs.map(c => c.sources[0]);
  assert.equal(ob.sourceLabel, 'OpenBeta');
  assert.equal(ob.url, 'https://openbeta.io/climb/' + climb.uuid);
  assert.equal(ob.grade, 'V8');
  assert.deepEqual(ob.areas, climb.pathTokens);
  assert.equal(ob.confidence, 'possible');
  assert.equal(mp.url, hit._source.url);
  assert.equal(mp.grade, '5.10+');
  assert.deepEqual(mp.areas, ['Maryland', 'Ilchester']);
});

test('region and local area narrow the unified list, ignoring case and punctuation', async t => {
  const get = await start(t, fixture);
  const ids = async filters => {
    const data = await (await get('/search?name=Midnight+Lightning&' + filters)).json();
    return data.climbs.flatMap(c => c.sources.map(s => s.providerId));
  };
  assert.deepEqual(await ids('region=YOSEMITE-national'), ['openbeta']);
  assert.deepEqual(await ids('region=Maryland&area=Ilchester'), ['mountain-project']);
  assert.deepEqual(await ids('region=California&area=Ilchester'), []);
  assert.deepEqual(await ids('region=Lightning'), []);
  assert.deepEqual(await ids('area=BIG-columbia'), ['openbeta']);
});

test('cross-provider area discovery and drill-down keep both native IDs', async t => {
  const wall = { id: '1720', name: 'Example Wall', slug: 'wall', location_type: { id: '2', name: 'Destination' },
    parent_location: { id: '1', name: 'California' } };
  const get = await start(t, async (url, init) => {
    if (url.includes('api.openbeta.io')) return new Response(null, { status: 503 });
    if (url.includes('kayaclimb')) {
      const { variables } = JSON.parse(init.body);
      if (variables.name) return Response.json({ data: { webSearchForLocation: [wall] } });
      assert.equal(variables.location_id, wall.id);
      return Response.json({ data: {
        webLocationsForLocation: [{ ...wall, id: '1721', slug: 'child', name: 'Sector A', parent_location: wall }],
        webClimbsForLocation: [{
          id: '23', name: 'Test Boulder', slug: 'test-23', climb_type: { name: 'Boulder' },
          grade: { name: 'V3' }, destination: wall, area: null, subarea: null,
          gym: null, board: null, angle: null,
        }],
      } });
    }
    if (url.includes('mountainproject.com/api/v2/areas/456')) return Response.json({
      id: 456, title: wall.name, is_leaf: false, sections: [], access_notes: [], route_type_counts: { total: 1 },
      breadcrumbs: 'California', children: [{ type: 'Area', title: 'Sector A', id: 457, child_areas_count: 0 }],
    });
    if (url.includes('mountainproject.com')) return Response.json({ total: { value: 1, relation: 'eq' }, hits: [{ _source: {
      id: 'areas.456', type: 'Area', title: wall.name, breadcrumbs: 'California',
      url: 'https://www.mountainproject.com/area/456/example-wall',
    } }] });
    return fixture(url, init);
  });
  const data = await (await get('/search?region=California&area=Example+Wall')).json();
  assert.equal(data.areas.length, 1);
  assert.deepEqual(data.areas[0].sources.map(s => s.externalId), ['456', '1720']);
  assert.ok(data.issues.some(i => i.providerId === 'openbeta' && i.status === 'failed'));
  const empty = await (await get('/search?region=Oregon&area=Example+Wall')).json();
  assert.deepEqual(empty.areas, []);
  for (const url of ['/browse?id=456', '/browse?id=456&label=Example+Wall', '/browse?id=456&kaya=1720&label=Example+Wall']) {
    const page = await (await get(url)).json();
    assert.deepEqual(page.sources.map(s => s.externalId), ['456', '1720']);
    assert.equal(page.areas.length, 1);
    assert.deepEqual(page.areas[0].sources.map(s => s.externalId), ['457', '1721']);
    assert.equal(page.climbs[0].sources[0].url, 'https://kaya-app.kayaclimb.com/climb/test-23');
  }
});

test('directory links drill from a state to a climb with one detail fetch per level', async t => {
  const request = t.mock.fn(async url => {
    const id = Number(new URL(url).pathname.split('/').at(-1));
    const state = id === 105708959;
    return Response.json({
      id, title: state ? 'California' : 'Example Wall', is_leaf: !state,
      parent: state ? { id: 0, name: '' } : { id: 105708959, name: 'California' },
      sections: [], access_notes: [], route_type_counts: { total: 1 }, child_areas_count: state ? 1 : 0,
      children: state ? [{ type: 'Area', id: 457, title: 'Example Wall' }] :
        [{ type: 'Route', id: 123, title: 'Test Route', difficulty: '5.9', route_types: ['Sport'] }],
    });
  });
  const get = await start(t, (url, init) => url.includes('mountainproject.com/api/v2/areas/')
    ? request(url) : fixture(url, init));
  const directory = await (await get('/directory.json')).json();
  assert.equal(Object.keys(directory['United States']).length, 50);
  assert.ok(directory['North America'].includes('Canada'));
  const state = await (await get('/browse?id=105708959')).json();
  assert.equal(state.parent, null);
  assert.equal(state.areas[0].name, 'Example Wall');
  const wall = await (await get('/browse?id=' + state.areas[0].sources[0].externalId)).json();
  assert.equal(wall.parent.name, 'California');
  assert.equal(wall.climbs[0].name, 'Test Route');
  assert.equal(wall.climbs[0].sources[0].url, 'https://www.mountainproject.com/route/123');
  assert.equal(wall.climbs[0].sources[0].grade, '5.9');
  assert.deepEqual(wall.sources.find(source => source.providerId === 'mountain-project').statistics, [
    { sourceKey: 'route_type_counts.total', label: 'Total', value: 1 },
  ]);
  assert.equal(request.mock.callCount(), 2);
});

test('a directory name finds another guide’s area when Mountain Project fails, then browses it', async t => {
  const wall = { uuid: 'b9ce9264-89d1-4f9e-8a1b-0c1d2e3f4a5b', area_name: 'Example Wall', metadata: { leaf: true }, totalClimbs: 1 };
  const georgia = { uuid: area.uuid, area_name: 'Georgia', metadata: { leaf: false }, pathTokens: ['USA', 'Georgia'],
    ancestors: [], totalClimbs: 1, children: [wall], climbs: [] };
  const get = await start(t, (url, init) => {
    const host = new URL(url).hostname;
    if (host === 'www.mountainproject.com') return new Response(null, { status: 503 });
    if (host === 'api.openbeta.io') return Response.json({ data: { areas: [georgia], area: georgia } });
    return fixture(url, init);
  });
  const directory = await (await get('/directory.json')).json();
  assert.ok(directory['United States'].includes('Georgia'));
  const found = await (await get('/search?region=Georgia')).json();
  assert.ok(found.issues.some(issue => issue.providerId === 'mountain-project' && issue.status === 'failed'));
  assert.equal(found.name, 'Georgia');
  const [source] = found.sources;
  assert.equal(source.providerId, 'openbeta');
  assert.equal(found.areas[0].name, 'Example Wall');
  const browse = await (await get('/browse?' + new URLSearchParams({ id: source.externalId, source: source.providerId, label: 'Georgia' }))).json();
  assert.equal(browse.name, 'Georgia');
  assert.equal(browse.areas[0].name, 'Example Wall');
});

test('Mountain Project child counts, including zero, survive browse selection and expose conflicts', async t => {
  const get = await start(t, async (url, init) => {
    const page = new URL(url);
    if (page.hostname !== 'www.mountainproject.com') return fixture(url, init);
    const id = page.pathname.split('/').at(-1);
    if (id === '456') return Response.json({
      id: 456, title: 'Parent', is_leaf: false, sections: [], access_notes: [],
      route_type_counts: { total: 0 }, child_areas_count: 1,
      children: [{ type: 'Area', id: 457, title: 'Zero Child', child_areas_count: 0 }],
    });
    if (id === '457') return Response.json({
      id: 457, title: 'Zero Child', is_leaf: false, sections: [], access_notes: [],
      route_type_counts: { total: 0 }, children: [],
    });
    return Response.json({ total: { value: 1, relation: 'eq' }, hits: [{ _source: {
      id: 'areas.457', type: 'Area', title: 'Zero Child', breadcrumbs: 'Parent',
      url: 'https://www.mountainproject.com/area/457/zero-child',
    } }] });
  });
  const childWarning = page => page.issues.some(issue => issue.providerId === 'mountain-project' &&
    issue.status === 'incomplete' && issue.message.includes('child-area list'));
  const parent = await (await get('/browse?id=456')).json();
  const { externalId, childAreasCount } = parent.areas[0].sources[0];
  assert.equal(childAreasCount, 0);
  const childUrl = '/browse?id=' + externalId + '&label=Zero+Child';
  assert.equal(childWarning(await (await get(childUrl)).json()), false);
  for (const url of [childUrl, childUrl + '&kaya=2', '/browse?id=2&source=kaya&mountain-project=457&label=Zero+Child']) {
    const child = await (await get(url + '&mp-child-count=' + childAreasCount)).json();
    assert.ok(child.sources.some(source => source.url === 'https://www.mountainproject.com/area/457/zero-child'));
    assert.ok(child.providerStatuses.some(s => s.providerId === 'mountain-project' &&
      s.operation === 'getAreaRoutes' && s.status === 'incomplete'));
    assert.equal(childWarning(child), false);
  }
  assert.equal(childWarning(parent), false);
  assert.ok(childWarning(await (await get('/browse?id=456&mp-child-count=0')).json()));
  for (const suffix of ['&mp-child-count=-1', '&mp-child-count=1.5', '&mp-child-count=9007199254740992']) {
    assert.equal((await get('/browse?id=457' + suffix)).status, 400);
  }
  assert.equal((await get('/browse?id=2&source=kaya&mp-child-count=0')).status, 400);
});

test('8a.nu accepts native Unicode area and crag IDs and rejects malformed or unsafe IDs', () => {
  assert.equal(validAreaId('eight-a', 'area:12:España:Val+le/Crag_北'), true);
  assert.equal(validAreaId('eight-a', 'crag:13:1:Österreich:Kletter+Wand'), true);
  for (const id of ['area:0:us:area', 'area:9007199254740992:us:area', 'area:12:us:a//b',
    'area:12:us:bad slug', 'crag:1:2:us:wall', 'crag:1:0:us:wall/sector']) {
    assert.equal(validAreaId('eight-a', id), false, id);
  }
});

test('8a.nu area search drills into an area and its crag with native IDs', async t => {
  const valley = { areaName: 'Valle', areaSlug: 'Valle/Crag_北', countrySlug: 'España', countryName: 'España' };
  const crag = { ...valley, cragSlug: 'Roca+Alta', cragName: 'Roca Alta', category: 1 };
  const get = await start(t, async (url, init) => {
    const page = new URL(url);
    if (page.hostname !== 'vlcapi.vertical-life.info') return fixture(url, init);
    const pathname = decodeURIComponent(page.pathname);
    if (page.searchParams.get('entityTypes[]') === '3') return Response.json({ items: [{
      ...crag, type: 3, cragId: 13, sectorId: 14, sectorName: 'Norte', sectorSlug: 'norte',
      zlaggableId: 15, zlaggableName: 'Luna', zlaggableSlug: 'luna', difficulty: '7A',
    }] });
    if (pathname.endsWith('/search')) return Response.json({
      items: [{ type: 0, areaId: 12, ...valley }], totalAreas: 1, totalCrags: 0,
    });
    if (pathname === '/collection/v1/web/areas/España/Valle/Crag_北') return Response.json({ area: { ...valley, unifiedId: 12 } });
    if (pathname.endsWith('/crags')) return Response.json({ items: [{ ...crag, unifiedId: 13 }], pagination: { hasNext: false } });
    if (pathname === '/outdoor/v1/web/crags/bouldering/España/Roca+Alta') return Response.json({ crag: {
      ...crag, unifiedId: 13, location: null, topFlags: [],
    } });
    throw new Error('Unexpected 8a.nu path ' + pathname);
  });
  const browse = async ({ name, sources: [source] }) => (await get('/browse?' + new URLSearchParams({
    id: source.externalId, source: source.providerId, label: name,
  }))).json();
  const found = await (await get('/search?area=Valle')).json();
  assert.equal(found.areas[0].sources[0].externalId, 'area:12:España:Valle/Crag_北');
  const page = await browse(found.areas[0]);
  assert.equal(page.areas[0].sources[0].externalId, 'crag:13:1:España:Roca+Alta');
  const listing = await browse(page.areas[0]);
  assert.equal(listing.climbs[0].name, 'Luna');
  assert.equal(listing.climbs[0].sources[0].providerId, 'eight-a');
});

test('an unnamed Mountain Project child does not block the rest of Berkeley', async t => {
  const get = await start(t, async () => Response.json({
    id: 105733965, title: 'Berkeley', is_leaf: false,
    sections: [], access_notes: [], route_type_counts: { total: 1 },
    children: [{ type: 'Area', id: 105733893, title: 'Cragmont Park' },
      { type: 'Area', id: 203199258, title: ' ' }],
  }));
  const response = await get('/browse?id=105733965');
  assert.equal(response.status, 200);
  const area = await response.json();
  assert.deepEqual(area.areas.map(a => a.name), ['Cragmont Park']);
  assert.ok(area.issues.some(i => i.status === 'unnamed'));
});

test('directory errors are distinct from empty areas', async t => {
  const get = await start(t, async () => new Response(null, { status: 503 }));
  const page = await (await get('/browse?id=123')).json();
  assert.ok(page.issues.some(i => i.status === 'failed'));
  assert.equal((await get('/browse?id=..')).status, 400);
});

test('an unavailable source leaves working sources intact', async t => {
  const get = await start(t, (url, init) => {
    if (url.startsWith('https://api.openbeta.io')) throw new Error('private transport error');
    return fixture(url, init);
  });
  const data = await (await get('/search?name=Midnight+Lightning')).json();
  assert.equal(data.climbs.length, 1);
  assert.ok(data.issues.some(i => i.providerId === 'openbeta' && i.status === 'failed'));
  assert.ok(!JSON.stringify(data).includes('private transport error'));
});

test('a partial empty result remains distinct from a complete empty result', async t => {
  const get = await start(t, () => Response.json({
    total: { value: 0, relation: 'eq' }, hits: [], found: 0, page: 1, search_cutoff: true,
  }));
  const data = await (await get('/search?name=Unknown')).json();
  assert.deepEqual(data.climbs, []);
  assert.ok(data.issues.some(i => i.providerId === 'openbeta' && i.status === 'incomplete'));
  assert.ok(!data.issues.some(i => i.providerId === 'mountain-project'));
});

test('all public providers participate and keyed requests are opt-in', async t => {
  const request = t.mock.fn(fixture);
  const get = await start(t, request);
  const results = await (await get('/search?name=Midnight+Lightning')).json();
  const hosts = new Set(request.mock.calls.map(call => new URL(call.arguments[0]).hostname));
  for (const host of ['www.mountainproject.com', 'typesense-01.openbeta.io', 'kaya-beta.kayaclimb.com',
    'vlcapi.vertical-life.info', 'www.thecrag.com']) assert.ok(hosts.has(host));
  assert.ok(results.issues.some(i => i.providerId === 'thecrag' && i.status === 'key-required'));
  assert.ok(request.mock.calls.every(({ arguments: [url] }) => !url.includes('/api/facet/')));
  const areas = await (await get('/search?region=Yosemite')).json();
  assert.ok(!areas.issues.some(i => i.providerId === 'eight-a' && i.status === 'unsupported'));
});

test('theCrag application key stays on API calls and never reaches web or other sources', async t => {
  const request = t.mock.fn(async (url, init) => {
    if (url.includes('/api/lookup/')) return new Response(null, { status: 403 });
    if (url.includes('/api/facet/')) return Response.json({ data: [{ id: 42, type: 'route', name }] });
    if (url.includes('/api/node/id/42')) {
      return Response.json({ data: { id: 42, type: 'route', name, grade: 'V8', ancestors: [] } });
    }
    return fixture(url, init);
  });
  const get = await start(t, request);
  const response = await get('/search?name=Midnight+Lightning', { headers: { 'X-TheCrag-Key': 'test-secret' } });
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const results = await response.json();
  assert.ok(request.mock.calls.some(({ arguments: [url] }) => url.includes('/api/lookup/')));
  assert.equal(results.climbs.flatMap(c => c.sources).find(s => s.providerId === 'thecrag').url, 'https://www.thecrag.com/route/42');
  assert.ok(!JSON.stringify(results).includes('test-secret'));
  for (const { arguments: [url, init] } of request.mock.calls) {
    assert.ok(!url.includes('test-secret'));
    const keyed = url.startsWith('https://www.thecrag.com/api/') && !url.includes('/api/lookup/');
    assert.equal(new Headers(init.headers).get('X-CData-Key'), keyed ? 'key=test-secret;' : null);
    if (keyed) assert.equal(init.redirect, 'error');
  }
  const cragIssues = results.issues.filter(issue => issue.providerId === 'thecrag');
  assert.deepEqual(cragIssues.filter(issue => issue.status === 'denied').map(issue => issue.adapterId), ['thecrag-web']);
  assert.ok(!cragIssues.some(issue => issue.adapterId === 'thecrag-web' && issue.status === 'failed'));
  assert.ok(results.climbs.flatMap(climb => climb.sources).some(source => source.providerId === 'thecrag' && source.externalId === '42'));
  const next = await (await get('/search?region=Yosemite')).json();
  assert.equal(next.issues.find(r => r.status === 'key-required').providerId, 'thecrag');
  assert.equal(next.issues.find(r => r.providerId === 'thecrag' && r.status === 'denied').sourceLabel, 'theCrag website');
});

test('invalid queries never contact providers and local files are not served', async t => {
  const request = t.mock.fn();
  const get = await start(t, request);
  for (const query of ['name=+', 'name=***', 'name=' + 'a'.repeat(121), 'name=Test&area=---',
    'region=+++', 'name=Test&region=---', 'region=' + 'x'.repeat(121)]) {
    assert.equal((await get('/search?' + query)).status, 400);
  }
  assert.equal((await get('/server.js')).status, 404);
  assert.equal((await get('/foo.txt')).status, 404);
  assert.equal((await get('/session', { method: 'POST' })).status, 405);
  assert.equal(request.mock.callCount(), 0);
});

test('name paths serve the app shell and paths.js serves JavaScript', async t => {
  const request = t.mock.fn();
  const get = await start(t, request);
  const html = await readFile(new URL('./index.html', import.meta.url), 'utf8');
  for (const path of ['/north-america', '/north-america/united-states/california', '/north-america/united-states/california/yosemite-valley/half-dome/snake-dike']) {
    const response = await get(path);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /^text\/html/);
    assert.equal(await response.text(), html);
  }
  const script = await get('/paths.js');
  assert.equal(script.status, 200);
  assert.match(script.headers.get('content-type'), /^text\/javascript/);
  assert.match(await script.text(), /export function slug/);
  assert.equal(request.mock.callCount(), 0);
});

test('detail validates source identity and provider URL before contacting a provider', async t => {
  let calls = 0;
  const get = await start(t, async () => { calls++; return Response.json({}); });
  const badKind = await get('/detail?source=mountain-project&kind=listing&id=456');
  assert.equal(badKind.status, 400);
  const namespaced = await get('/detail?source=eight-a&kind=climb&id=crags.123');
  assert.equal(namespaced.status, 400);
  const unsafe = await get('/detail?source=kaya&kind=area&id=123&url=https%3A%2F%2Fevil.example%2F');
  assert.equal(unsafe.status, 400);
  assert.equal(calls, 0);
});

test('Mountain Project area and climb details use native numeric IDs without loading children', async t => {
  const calls = [];
  const get = await start(t, async url => {
    const page = new URL(url); calls.push(page.pathname);
    const areaDetail = page.pathname === '/api/v2/areas/456';
    return Response.json({ id: areaDetail ? 456 : 123, title: areaDetail ? 'Granite Wall' : climb.name,
      sections: [], access_notes: [], rating: 0, difficulty: '5.10', first_ascent: 'A. Climber' });
  });
  const area = await get('/detail?source=mountain-project&kind=area&id=456');
  const climbDetail = await get('/detail?source=mountain-project&kind=climb&id=123');
  assert.equal((await area.json()).detail.name, 'Granite Wall');
  const result = (await climbDetail.json()).detail;
  assert.equal(result.name, climb.name);
  assert.equal(result.rating, 0);
  assert.equal(result.firstAscent, 'A. Climber');
  assert.deepEqual(calls, ['/api/v2/areas/456', '/api/v2/routes/123']);
});

test('KAYA climb details use the slug and make three detail, post and media calls', async t => {
  const calls = [];
  const url = 'https://kaya-app.kayaclimb.com/climb/test-slug';
  const get = await start(t, async (input, init) => {
    calls.push(JSON.parse(init.body));
    const body = JSON.parse(init.body);
    if (body.query.includes('ClimbDetail')) return Response.json({ data: { webClimb: {
      id: '7', slug: 'test-slug', name: 'Kaya Route', grade: { name: 'V4' }, rating: 0, description: null,
    } } });
    if (body.query.includes('ClimbMediaLinks')) return Response.json({ data: { webClimbMediaLinksForClimb: [{ id: 'vid-1', url: 'https://video.example/watch/1', thumbnail_url: 'https://images.example/thumb.jpg' }] } });
    if (body.query.includes('Community')) return Response.json({ data: { webPostsForClimb: [{ id: 'post-1', items: [{
      id: 'item-1', climb: { slug: 'test-slug' }, caption: 'Photo caption', photo_url: 'https://images.example/photo.jpg',
      video_url: null, ascent: { comment: 'Useful beta', photo: null, video: null },
    }] }] } });
    throw new Error('Unexpected KAYA detail query');
  });
  const response = await get('/detail?' + new URLSearchParams({ source: 'kaya', kind: 'climb', id: '7', url }));
  assert.equal(response.status, 200);
  const payload = await response.json();
  const { detail } = payload;
  assert.equal(detail.name, 'Kaya Route');
  assert.equal(detail.rating, 0);
  assert.ok(detail.comments?.length);
  assert.equal(detail.comments[0].caption, 'Photo caption');
  assert.equal(detail.comments[0].text, 'Useful beta');
  assert.equal(detail.videos[0].thumbnailUrl, 'https://images.example/thumb.jpg');
  assert.equal(calls.length, 3);
});

test('OpenBeta detail distinguishes provider failure, partial climb data and tagged photos', async t => {
  const uuid = climb.uuid;
  const path = '/detail?' + new URLSearchParams({ source: 'openbeta', kind: 'climb', id: uuid });
  const failed = await start(t, async () => new Response('private provider error', { status: 503 }));
  const failure = await failed(path);
  assert.equal(failure.status, 502);
  assert.doesNotMatch(await failure.text(), /private provider error|GraphQL|errors/);

  const fullClimb = {
    ...climb,
    metadata: { lat: null, lng: null, mp_id: null },
    parent: { ...climb.parent, metadata: { lat: null, lng: null, mp_id: null } },
    ancestors: [], fa: 'A. Climber',
    content: { description: 'Clean arete', location: null, protection: 'Pads' },
  };
  let gallery = 'failed';
  const request = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.query.includes('Photos')) {
      if (gallery === 'failed') return new Response('private media diagnostic', { status: 503 });
      const edges = gallery === 'empty' ? [] : [{ node: {
        id: 'photo-1', mediaUrl: 'https://media.openbeta.io/photo.jpg', username: 'Photographer',
        entityTags: [{ targetId: 'target-9', type: 0 }],
      } }];
      return Response.json({ data: { climb: { uuid, mediaPagination: { mediaConnection: { edges } } } } });
    }
    return Response.json({ data: { climb: fullClimb } });
  };
  const get = await start(t, request);
  const partialResponse = await get(path);
  assert.equal(partialResponse.status, 200);
  const partial = await partialResponse.json();
  assert.equal(partial.status, 'partial');
  assert.equal(partial.detail.id, uuid);
  assert.equal(partial.detail.firstAscent, 'A. Climber');
  assert.ok(partial.detail.sections.some(section => section.text === 'Clean arete'));
  assert.doesNotMatch(JSON.stringify(partial), /private media diagnostic/);

  gallery = 'tagged';
  const liveResponse = await get(path);
  const live = await liveResponse.json();
  assert.equal(live.status, 'live');
  assert.equal(live.detail.photos[0].credit, 'Photographer');
  assert.deepEqual(live.detail.photos[0].targets, [{ id: 'target-9', type: 'climb' }]);
  gallery = 'empty';
  const emptyGallery = await (await get(path)).json();
  assert.deepEqual(emptyGallery.detail.photos, []);
});

test('8a namespaced areas and numeric count-only climbs validate separately', async t => {
  const calls = [];
  const url = 'https://www.8a.nu/crags/bouldering/usa/test-crag/sectors/sector/routes/example-88';
  const get = await start(t, async input => {
    const path = new URL(input).pathname;
    calls.push(path);
    if (path === '/collection/v1/web/areas/usa/park') return Response.json({ area: {
      unifiedId: 2902, areaSlug: 'park', areaName: 'Park', countrySlug: 'usa', description: null,
      totalRoutes: 0, totalBoulders: 0, totalAscents: 3, averageRating: 0, galleryImagesAmount: 12, image: null,
    } });
    return Response.json({ zlaggable: {
      unifiedId: 88, zlaggableName: 'Example 88', zlaggableSlug: 'example-88', countrySlug: 'usa', countryName: 'USA',
      areaName: null, areaSlug: null, cragName: 'Test Crag', cragSlug: 'test-crag', cragId: 5766,
      sectorName: 'Sector', sectorSlug: 'sector', sectorId: 9, category: 1, difficulty: null,
      galleryImagesAmount: 12, averageRating: 0,
    } });
  });
  const area = await get('/detail?' + new URLSearchParams({ source: 'eight-a', kind: 'area', id: 'area:2902:usa:park' }));
  assert.equal(area.status, 200);
  const areaDetail = (await area.json()).detail;
  assert.equal(areaDetail.name, 'Park');
  assert.equal(areaDetail.photoCount, 12);
  assert.deepEqual(calls[0], '/collection/v1/web/areas/usa/park');
  const result = await get('/detail?' + new URLSearchParams({ source: 'eight-a', kind: 'climb', id: '88', url }));
  assert.equal(result.status, 200);
  const payload = await result.json();
  const { detail } = payload;
  assert.ok(detail);
  assert.equal(detail.photoCount, 12);
  assert.equal(detail.photos, null);
  assert.equal(detail.rating, 0);
  assert.equal(calls.length, 2);
});

test('theCrag detail keys never coalesce across callers and local mode stays provider-free', async t => {
  const keys = [];
  const get = await start(t, async (input, init) => {
    const key = new Headers(init.headers).get('X-CData-Key');
    keys.push(key);
    await new Promise(resolve => setTimeout(resolve, 10));
    return Response.json({ data: { id: '31', type: 'route', name: key.includes('alpha') ? 'Alpha' : 'Beta',
      grade: 'V5', stars: 0, numberPhotos: 14, topos: [{ id: 9, width: 800, height: 600 }],
      beta: [{ name: 'Description', markupHTML: 'Text', inheritedFrom: null, publisherID: 'p1', copyrightID: 'c1', attribute: { publication: { name: 'Guide' } } }],
    } });
  });
  const path = '/detail?source=thecrag&kind=climb&id=31';
  const [alpha, beta] = await Promise.all(['alpha-key', 'beta-key'].map(value => get(path, { headers: { 'X-TheCrag-Key': value } })));
  const a = await alpha.json(); const b = await beta.json();
  assert.equal(a.detail.name, 'Alpha'); assert.equal(b.detail.name, 'Beta');
  assert.equal(a.detail.topos[0].width, 800);
  assert.equal(a.detail.sections[0].credit, 'Guide');
  assert.equal(a.detail.sections[0].publisherId, 'p1');
  assert.deepEqual(keys.sort(), ['key=alpha-key;', 'key=beta-key;']);
  const before = keys.length;
  const local = await get(path + '&local=1', { headers: { 'X-TheCrag-Key': 'alpha-key' } });
  assert.equal(local.status, 204);
  assert.equal(keys.length, before);
});

test('one climb groups the linked OpenBeta and Mountain Project records and keeps both grades', async t => {
  const get = await start(t, (url, init) => {
    if (url.includes('api.openbeta.io') && JSON.parse(init.body).variables.uuid === climb.uuid) {
      return Response.json({ data: { climb: { ...climb, metadata: { mp_id: '123' } } } });
    }
    if (url.includes('mountainproject.com')) return Response.json({
      total: { value: 1, relation: 'eq' }, hits: [{ _source: {
        ...hit._source, breadcrumbs: 'California > Yosemite National Park > Big Columbia Boulder',
        tags: ['Boulder'], difficulty: {string: 'V8+'},
      } }],
    });
    return fixture(url, init);
  });
  const data = await (await get('/search?name=Midnight+Lightning&region=California')).json();
  assert.equal(data.climbs.length, 1);
  assert.deepEqual(data.climbs[0].sources.map(s => s.grade).sort(), ['V8', 'V8+']);
});

test('region search resolves a US state by contents and keeps wrong-place names out', async t => {
  const capture = californiaCapture;
  const mpHits = capture.areas.flatMap(a => a.sources
    .filter(s => s.providerId === 'mountain-project')
    .map(s => ({ _source: { id: 'areas.' + s.externalId, type: 'Area', title: a.name,
      breadcrumbs: a.ancestors.join(' > '),
      url: s.url.includes('/area/' + s.externalId + '/') ? s.url : `https://www.mountainproject.com/area/${s.externalId}/area`,
      location: [-120, 37] } })));
  const obAreas = capture.areas.flatMap(a => a.sources
    .filter(s => s.providerId === 'openbeta')
    .map(s => ({ uuid: s.externalId, area_name: a.name,
      metadata: { lat: null, lng: null, mp_id: null, leaf: false },
      pathTokens: [...a.ancestors, a.name], ancestors: [], totalClimbs: 0 })));
  const kayaLocs = [];
  for (const a of capture.areas) {
    for (const s of a.sources.filter(s => s.providerId === 'kaya')) {
      let parent = null;
      a.ancestors.forEach((p, i) => { parent = { id: String(9000 + i), name: p, slug: 'p' + i, ...(parent ? { parent_location: parent } : {}) }; });
      kayaLocs.push({ id: s.externalId, name: a.name, slug: 's' + s.externalId,
        location_type: { id: '2', name: 'Destination' }, latitude: null, longitude: null,
        ...(parent ? { parent_location: parent } : {}) });
    }
  }
  const wrongNames = [...new Set(capture.areas
    .filter(a => !a.sources.some(s =>
      (s.providerId === 'mountain-project' && s.externalId === '105708959') ||
      (s.providerId === 'openbeta' && s.externalId === '1e18b6dd-d8b1-5c36-b555-175190184622') ||
      (s.providerId === 'eight-a' && s.externalId === 'area:2804:united-states:california')))
    .map(a => a.name))];

  // Guide's own label differs from the query; its climbs must still be kept for a region-only search.
  const mpState = { id: 105708959, title: 'Californie', is_leaf: false, sections: [], access_notes: [],
    route_type_counts: { total: 2 }, child_areas_count: 2, breadcrumbs: '',
    children: [
      { type: 'Area', id: 105833388, title: 'Yosemite National Park', child_areas_count: 1 },
      { type: 'Area', id: 105720495, title: 'Joshua Tree National Park', child_areas_count: 1 },
      { type: 'Route', id: 555001, title: 'State Line Route', difficulty: '5.9', route_types: ['Sport'] },
    ] };
  const obState = { uuid: '1e18b6dd-d8b1-5c36-b555-175190184622', area_name: 'California',
    metadata: { lat: null, lng: null, mp_id: null, leaf: true }, pathTokens: ['USA', 'California'], ancestors: [],
    totalClimbs: 1, children: [], climbs: [{ uuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Valley Route', type: { trad: true },
      grades: { yds: '5.10a' }, metadata: { lat: null, lng: null, mp_id: null },
      parent: { uuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', area_name: 'Yosemite National Park', metadata: { lat: null, lng: null, mp_id: null } },
      pathTokens: ['USA', 'Yosemite National Park'] }] };

  const get = await start(t, async (url, init) => {
    const page = new URL(url);
    if (page.hostname === 'www.mountainproject.com') {
      if (page.pathname.includes('/api/v2/areas/105708959')) return Response.json(mpState);
      if (page.searchParams.get('q')) return Response.json({ total: { value: mpHits.length, relation: 'eq' }, hits: mpHits });
      return Response.json({ total: { value: 0, relation: 'eq' }, hits: [] });
    }
    if (page.hostname === 'api.openbeta.io') {
      const body = JSON.parse(init.body);
      const q = body.query || '';
      const vars = body.variables || {};
      if (q.includes('areas(filter')) return Response.json({ data: { areas: obAreas } });
      if (q.includes('area(uuid')) {
        const id = vars.uuid;
        if (id === '1e18b6dd-d8b1-5c36-b555-175190184622') return Response.json({ data: { area: obState } });
        return Response.json({ data: { area: null } });
      }
      return Response.json({ data: { areas: [], area: null } });
    }
    if (page.hostname === 'kaya-beta.kayaclimb.com') {
      const body = JSON.parse(init.body);
      const vars = body.variables || {};
      if (vars.name !== undefined) return Response.json({ data: { webSearchForLocation: kayaLocs } });
      return Response.json({ data: { webLocationsForLocation: [], webClimbsForLocation: [] } });
    }
    if (page.hostname === 'vlcapi.vertical-life.info') {
      if (page.pathname.includes('/web-search')) {
        return Response.json({ items: [{ type: 0, areaId: 2804, areaName: 'California', areaSlug: 'california',
          countrySlug: 'united-states', countryName: 'United States of America' }], totalAreas: 1, totalCrags: 0 });
      }
      if (page.pathname.includes('/collection/v1/web/areas/')) return Response.json({ area: {
        unifiedId: 2804, areaSlug: 'california', areaName: 'California', countrySlug: 'united-states',
        totalRoutes: 0, totalBoulders: 0, totalAscents: 0, averageRating: 0, galleryImagesAmount: 0, image: null,
      } });
      return Response.json({ items: [], routes: [], areas: [] });
    }
    if (page.hostname === 'www.thecrag.com') return Response.json({ data: [] });
    if (page.hostname === 'typesense-01.openbeta.io') return Response.json({ found: 0, page: 1, search_cutoff: false, hits: [] });
    return fixture(url, init);
  });

  const data = await (await get('/search?region=California')).json();
  assert.equal(data.name, 'California');
  assert.equal(data.ambiguous, undefined);
  assert.ok(!data.issues.some(i => i.providerId === 'openbeta' && i.status === 'failed'), 'openbeta should not fail silently');
  const names = data.areas.map(a => a.name);
  assert.ok(names.includes('Yosemite National Park'));
  assert.ok(names.includes('Joshua Tree National Park'));
  for (const wrong of wrongNames) {
    assert.ok(!names.includes(wrong), 'wrong-place name leaked into areas: ' + wrong);
  }
  assert.equal(data.areas.filter(a => a.name === 'California').length, 0);
  // climb from region contents kept even if its location labels don't contain "California"
  assert.ok(data.climbs.some(c => c.name === 'Valley Route'));
  assert.ok(data.climbs.some(c => c.name === 'State Line Route'));

  // Place pages need the region itself, not its contents, to link to it.
  const choices = await (await get('/search?region=California&choices=1')).json();
  assert.deepEqual(choices.areas.map(a => [a.name, a.ancestors]), [['California', ['United States']]]);
  assert.ok(choices.areas[0].sources.every(source => source.externalId && Array.isArray(source.ancestors)));
  assert.ok(!choices.providerStatuses.some(item => item.operation === 'getAreaRoutes'));
});

test('ambiguous region search returns distinguishing ancestors', async t => {
  const get = await start(t, async (url, init) => {
    const page = new URL(url);
    if (page.hostname === 'www.mountainproject.com') {
      return Response.json({ total: { value: 1, relation: 'eq' }, hits: [{ _source: {
        id: 'areas.105868508', type: 'Area', title: 'Georgia',
        breadcrumbs: 'International > Asia',
        url: 'https://www.mountainproject.com/area/105868508/georgia', location: [43.3, 42.0],
      } }] });
    }
    if (page.hostname === 'api.openbeta.io') {
      const georgiaUS = { uuid: '11111111-1111-4111-8111-111111111111', area_name: 'Georgia',
        metadata: { lat: null, lng: null, mp_id: null, leaf: false },
        pathTokens: ['USA', 'Georgia'], ancestors: [], totalClimbs: 0 };
      return Response.json({ data: { areas: [georgiaUS] } });
    }
    if (page.hostname === 'kaya-beta.kayaclimb.com') return Response.json({ data: { webSearchForLocation: [] } });
    if (page.hostname === 'vlcapi.vertical-life.info') return Response.json({ items: [] });
    if (page.hostname === 'www.thecrag.com') return Response.json({ data: [] });
    if (page.hostname === 'typesense-01.openbeta.io') return Response.json({ found: 0, page: 1, search_cutoff: false, hits: [] });
    return fixture(url, init);
  });
  const data = await (await get('/search?region=Georgia')).json();
  assert.equal(data.ambiguous, true);
  assert.equal(data.areas.length, 2);
  const us = data.areas.find(a => (a.ancestors || []).includes('United States'));
  const country = data.areas.find(a => a !== us);
  assert.ok(us, 'US Georgia row missing');
  assert.ok(country, 'country Georgia row missing');
  assert.deepEqual(us.ancestors, ['United States']);
  assert.deepEqual(country.ancestors, ['International', 'Asia']);
});

test('ambiguous region search keeps library candidate order', async t => {
  const get = await start(t, async (url) => {
    const page = new URL(url);
    if (page.hostname === 'www.mountainproject.com') {
      return Response.json({ total: { value: 0, relation: 'eq' }, hits: [] });
    }
    if (page.hostname === 'api.openbeta.io') {
      // Pine and Zed Pine have no known location, so the deeper located Pine Wall ranks first (library order).
      // The old exact-name-first sort would return Pine, Pine Wall, Zed Pine instead.
      return Response.json({ data: { areas: [
        { uuid: '11111111-1111-4111-8111-111111111111', area_name: 'Pine',
          metadata: { lat: null, lng: null, mp_id: null, leaf: false }, pathTokens: ['Pine'], ancestors: [], totalClimbs: 0 },
        { uuid: '22222222-2222-4222-8222-222222222222', area_name: 'Zed Pine',
          metadata: { lat: null, lng: null, mp_id: null, leaf: false }, pathTokens: ['Zed Pine'], ancestors: [], totalClimbs: 0 },
        { uuid: '33333333-3333-4333-8333-333333333333', area_name: 'Pine Wall',
          metadata: { lat: null, lng: null, mp_id: null, leaf: false }, pathTokens: ['Zed Pine', 'Pine Wall'], ancestors: [], totalClimbs: 0 },
      ] } });
    }
    if (page.hostname === 'kaya-beta.kayaclimb.com') return Response.json({ data: { webSearchForLocation: [] } });
    if (page.hostname === 'vlcapi.vertical-life.info') return Response.json({ items: [] });
    if (page.hostname === 'www.thecrag.com') return Response.json({ data: [] });
    if (page.hostname === 'typesense-01.openbeta.io') return Response.json({ found: 0, page: 1, search_cutoff: false, hits: [] });
    return fixture(url);
  });
  const data = await (await get('/search?region=Pine')).json();
  assert.equal(data.ambiguous, true);
  assert.deepEqual(data.areas.map(a => a.name), ['Pine Wall', 'Pine', 'Zed Pine']);
});

test('region search reports a failed guide but returns other guides results', async t => {
  const wall = { uuid: 'b9ce9264-89d1-4f9e-8a1b-0c1d2e3f4a5b', area_name: 'Example Wall', metadata: { leaf: true }, totalClimbs: 0 };
  const georgia = { uuid: area.uuid, area_name: 'Georgia', metadata: { leaf: false }, pathTokens: ['USA', 'Georgia'],
    ancestors: [], totalClimbs: 0, children: [wall], climbs: [] };
  const get = await start(t, (url, init) => {
    const host = new URL(url).hostname;
    if (host === 'www.mountainproject.com') return new Response(null, { status: 503 });
    if (host === 'api.openbeta.io') return Response.json({ data: { areas: [georgia], area: georgia } });
    if (host === 'kaya-beta.kayaclimb.com') return Response.json({ data: { webSearchForLocation: [] } });
    if (host === 'vlcapi.vertical-life.info') return Response.json({ items: [] });
    if (host === 'www.thecrag.com') return Response.json({ data: [] });
    if (host === 'typesense-01.openbeta.io') return Response.json({ found: 0, page: 1, search_cutoff: false, hits: [] });
    return fixture(url, init);
  });
  const found = await (await get('/search?region=Georgia')).json();
  assert.equal(found.name, 'Georgia');
  assert.equal(found.areas[0].name, 'Example Wall');
  assert.ok(found.issues.some(issue => issue.providerId === 'mountain-project' && issue.status === 'failed'));
});

test('browse includes nearby namesakes, leaves distant ones separate and preserves catalogue groups', async t => {
  const wall = { id: '1720', name: 'Berkeley', slug: 'berkeley', latitude: 37.89215, longitude: -122.27301,
    location_type: { id: '2', name: 'Destination' }, parent_location: { id: '1', name: 'United States' } };
  const get = await start(t, async (url, init) => {
    if (url.includes('kayaclimb')) {
      const { variables } = JSON.parse(init.body);
      if (variables.name) return Response.json({ data: { webSearchForLocation: [
        wall, { ...wall, id: '1722', slug: 'far', latitude: 40 },
      ] } });
      if (variables.location_id !== '1720') return new Response(null, { status: 400 });
      return Response.json({ data: {
        webLocationsForLocation: [{ ...wall, id: '30', name: 'Rock', slug: 'rock', parent_location: wall }],
        webClimbsForLocation: [],
      } });
    }
    if (url.includes('mountainproject.com/api/v2/areas/456')) return Response.json({
      id: 456, title: wall.name, is_leaf: false, sections: [], access_notes: [], route_type_counts: { total: 0 },
      breadcrumbs: 'California', children: [{ type: 'Area', title: 'Rock', id: 457 }],
    });
    if (url.includes('mountainproject.com')) return Response.json({ total: { value: 1, relation: 'eq' }, hits: [{ _source: {
      id: 'areas.456', type: 'Area', title: wall.name, breadcrumbs: 'California', location: [-122.27239, 37.89017],
      url: 'https://www.mountainproject.com/area/456/berkeley',
    } }] });
    return fixture(url, init);
  });
  const data = await (await get('/browse?id=456&label=Berkeley')).json();
  assert.deepEqual(data.nearby, ['KAYA']);
  assert.deepEqual(data.areas.map(a => a.sources.map(s => s.externalId)), [['457', '30']]);
  assert.deepEqual(data.otherAreas.map(a => a.sources[0].externalId), ['1722']);
});

const emptyGuides = (url) => {
  const host = new URL(url).hostname;
  if (host === 'typesense-01.openbeta.io') return Response.json({ found: 0, page: 1, search_cutoff: false, hits: [] });
  if (host === 'api.openbeta.io') return Response.json({ data: { areas: [], area: null, climb: null } });
  if (host === 'kaya-beta.kayaclimb.com') return Response.json({ data: { webSearchForClimb: [], webSearchForLocation: [] } });
  if (host === 'vlcapi.vertical-life.info') return Response.json({ items: [] });
  if (host === 'www.thecrag.com') return Response.json({ data: [] });
  throw new Error('Unexpected provider ' + host);
};

test('a region with an area or climb name keeps places in that region', async t => {
  const areaHit = (id, title, breadcrumbs, location) => ({ _source: {
    id: 'areas.' + id, type: 'Area', title, breadcrumbs, location,
    url: `https://www.mountainproject.com/area/${id}/area`,
  } });
  const routeHit = (id, breadcrumbs) => ({ _source: {
    id: 'routes.' + id, type: 'Route', title: 'Unique Test Route', breadcrumbs,
    url: `https://www.mountainproject.com/route/${id}`, tags: ['Sport'], difficulty: { string: '5.10' },
  } });
  const request = async (url, init) => {
    const page = new URL(url);
    if (page.hostname !== 'www.mountainproject.com') return emptyGuides(url);
    if (init.body && JSON.parse(init.body).types?.[0] === 'Area') {
      return Response.json({ total: { value: 2, relation: 'eq' }, hits: [
        areaHit('456', 'Example Wall', 'California', [-120, 37]),
        areaHit('789', 'Baja Example Wall', 'International > North America > Mexico > Baja California', [-116, 31]),
      ] });
    }
    return Response.json({ total: { value: 4, relation: 'eq' }, hits: [
      routeHit('104', ''),
      routeHit('101', 'New Mexico > Albuquerque'),
      routeHit('102', 'International > North America > Mexico > Baja California'),
      routeHit('103', 'California > Yosemite National Park'),
    ] });
  };
  const get = await start(t, request);
  const areas = await (await get('/search?region=California&area=Example+Wall')).json();
  assert.deepEqual(areas.areas.map(a => a.sources[0].externalId), ['456']);

  const mexico = await (await get('/search?name=Unique+Test+Route&region=Mexico')).json();
  const found = page => page.climbs.map(c => [c.sources[0].externalId, c.unconfirmed]);
  assert.deepEqual(found(mexico), [['102', false], ['104', true]]);

  const california = await (await get('/search?name=Unique+Test+Route&region=California')).json();
  assert.deepEqual(found(california), [['103', false], ['104', true]]);

  const yosemite = await (await get('/search?name=Unique+Test+Route&region=Yosemite')).json();
  assert.deepEqual(found(yosemite), [['103', false], ['104', true]]);
});

test('a lone nested namesake is offered as a pick instead of opening', async t => {
  const welsh = t.mock.fn(async (url) => {
    const page = new URL(url);
    if (page.hostname !== 'www.mountainproject.com') return new Response(null, { status: 503 });
    if (page.searchParams.get('q')) return Response.json({ total: { value: 1, relation: 'eq' }, hits: [{ _source: {
      id: 'areas.107334816', type: 'Area', title: 'California',
      breadcrumbs: 'International > Europe > United Kingdom > Wales',
      url: 'https://www.mountainproject.com/area/107334816/california', location: [-4, 53],
    } }] });
    return Response.json({ id: 107334816, title: 'California', is_leaf: false,
      sections: [], access_notes: [], route_type_counts: { total: 0 }, child_areas_count: 1,
      breadcrumbs: 'International > Europe > United Kingdom > Wales',
      children: [{ type: 'Area', id: 107334817, title: 'Some Wall' }] });
  });
  const get = await start(t, welsh);
  const data = await (await get('/search?region=California')).json();
  assert.equal(data.ambiguous, true);
  assert.equal(data.name, undefined);
  assert.equal(data.areas.length, 1);
  assert.equal(data.areas[0].name, 'California');
  assert.deepEqual(data.areas[0].ancestors, ['International', 'Europe', 'United Kingdom', 'Wales']);
  assert.ok(!welsh.mock.calls.some(({ arguments: [url] }) => url.includes('/api/v2/areas/')));

  const northernIreland = t.mock.fn(async (url) => {
    const page = new URL(url);
    if (page.hostname !== 'www.mountainproject.com') return new Response(null, { status: 503 });
    if (page.searchParams.get('q')) return Response.json({ total: { value: 1, relation: 'eq' }, hits: [{ _source: {
      id: 'areas.105868509', type: 'Area', title: 'Northern Ireland',
      breadcrumbs: 'International > Europe > United Kingdom',
      url: 'https://www.mountainproject.com/area/105868509/northern-ireland', location: [-6, 54],
    } }] });
    return Response.json({ id: 105868509, title: 'Northern Ireland', is_leaf: false,
      sections: [], access_notes: [], route_type_counts: { total: 0 }, child_areas_count: 1,
      breadcrumbs: 'International > Europe > United Kingdom',
      children: [{ type: 'Area', id: 105868510, title: 'Cave Hill' }] });
  });
  const ni = await start(t, northernIreland);
  const opened = await (await ni('/search?region=Northern+Ireland')).json();
  assert.equal(opened.ambiguous, undefined);
  assert.equal(opened.name, 'Northern Ireland');
  assert.deepEqual(opened.areas.map(a => a.name), ['Cave Hill']);

  const state = t.mock.fn(async (url) => {
    const page = new URL(url);
    if (['api.openbeta.io', 'typesense-01.openbeta.io'].includes(page.hostname)) return new Response(null, { status: 503 });
    if (page.hostname !== 'www.mountainproject.com') return emptyGuides(url);
    if (page.searchParams.get('q')) return Response.json({ total: { value: 1, relation: 'eq' }, hits: [{ _source: {
      id: 'areas.105708959', type: 'Area', title: 'California', breadcrumbs: '',
      url: 'https://www.mountainproject.com/area/105708959/california', location: [-120, 37],
    } }] });
    return Response.json({ id: 105708959, title: 'California', is_leaf: false,
      sections: [], access_notes: [], route_type_counts: { total: 0 }, child_areas_count: 1,
      breadcrumbs: '',
      children: [{ type: 'Area', id: 105833388, title: 'Yosemite National Park' }] });
  });
  const live = await start(t, state);
  const real = await (await live('/search?region=California')).json();
  assert.equal(real.ambiguous, undefined);
  assert.equal(real.name, 'California');
  assert.deepEqual(real.areas.map(a => a.name), ['Yosemite National Park']);
  assert.ok(real.issues.some(i => i.providerId === 'openbeta' && i.status === 'failed'));
});

test('browse loads every repeated Mountain Project ID and validates all of them', async t => {
  const listings = {
    '106554674': { id: 106554674, title: 'Georgia', is_leaf: false,
      sections: [], access_notes: [], route_type_counts: { total: 0 }, child_areas_count: 1,
      breadcrumbs: '', children: [{ type: 'Area', id: 111111, title: 'Sector A', child_areas_count: 0 }] },
    '125577223': { id: 125577223, title: 'Georgia', is_leaf: false,
      sections: [], access_notes: [], route_type_counts: { total: 0 }, child_areas_count: 0,
      breadcrumbs: 'International > Asia', children: [] },
  };
  const request = t.mock.fn(async (url) => {
    const page = new URL(url);
    if (page.hostname !== 'www.mountainproject.com') return emptyGuides(url);
    const id = page.pathname.includes('/api/v2/areas/') ? page.pathname.split('/').at(-1) : null;
    return listings[id] ? Response.json(listings[id]) : new Response(null, { status: 404 });
  });
  const get = await start(t, request);
  const both = await (await get('/browse?id=106554674&mountain-project=125577223')).json();
  assert.deepEqual(both.sources.map(s => s.externalId), ['106554674', '125577223']);
  assert.deepEqual(both.areas.map(a => a.sources[0].externalId), ['111111']);
  assert.ok(request.mock.calls.some(({ arguments: [url] }) => url.endsWith('/api/v2/areas/125577223')));

  // mp-child-count describes only the first Mountain Project ID.
  const counted = await (await get('/browse?id=106554674&mountain-project=125577223&mp-child-count=1')).json();
  assert.equal(counted.issues.some(i => i.status === 'incomplete' && i.message.includes('child-area list')), false);

  assert.equal((await get('/browse?id=106554674&mountain-project=not-an-id')).status, 400);
  assert.equal((await get('/browse?id=106554674&kaya=1720&kaya=bad')).status, 400);
  const eleven = '/browse?id=106554674&' + Array.from({ length: 10 }, (_, index) =>
    'mountain-project=' + (200001 + index)).join('&');
  assert.equal((await get(eleven)).status, 400);
  const ten = '/browse?id=106554674&' + Array.from({ length: 9 }, (_, index) =>
    'mountain-project=' + (200001 + index)).join('&');
  assert.equal((await get(ten)).status, 200);
});
