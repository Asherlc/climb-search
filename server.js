import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { ClimbingCatalogue } from '@dofek/climbing-catalogue/catalogue';
import { catalogueAreasAreNearby, normalizeCatalogueName } from '@dofek/climbing-catalogue/matching';
import { catalogueRegionPlacement } from '@dofek/climbing-catalogue/regions';
import { signInToTheCrag } from '@dofek/climbing-catalogue/thecrag';
import { detailTarget, readDetail } from './detail.js';
import { ShadowStore } from './shadow-store.js';
import { ShadowGuides, areaProviders, validAreaId } from './shadow-guides.js';

const assets = new Map([
  ['/', 'text/html', 'index.html'],
  ['/style.css', 'text/css', 'style.css'],
  ['/search.js', 'text/javascript', 'search.js'],
  ['/paths.js', 'text/javascript', 'paths.js'],
  ['/valley.svg', 'image/svg+xml', 'valley.svg'],
  ['/directory.json', 'application/json', 'directory.json'],
].map(([path, type, file]) => [path, { type, content: readFileSync(new URL(file, import.meta.url)) }]));

function selectedIds(params, provider) {
  const sourceId = params.get('source') || (params.has('id') ? 'mountain-project' : '');
  const id = params.get('id');
  return [...new Set([...(provider === sourceId && id ? [id] : []), ...params.getAll(provider)])];
}

function areaRow({ area, sources }) {
  return {
    name: area.name, ancestors: area.ancestors,
    sources: sources.map(({ attribution, adapterId, area }) => ({
      ...attribution, adapterId, ancestors: area.ancestors, childAreasCount: area.childAreasCount,
    })),
  };
}

async function lookup(params, guides, { signal, key, browsing, localOnly, signedIn, childAreasCount }) {
  const name = params.get('name')?.trim();
  const region = params.get('region')?.trim();
  const area = params.get('area')?.trim();
  const issues = [];
  const providerStatuses = [];
  const result = { areas: [], climbs: [], issues, providerStatuses };
  const mountainAreas = new Map();
  const labels = { 'mountain-project': 'Mountain Project', openbeta: 'OpenBeta', kaya: 'KAYA', 'eight-a': '8a.nu', 'thecrag-web': 'theCrag website', 'thecrag-api': 'theCrag API' };
  const contexts = new Map();
  const regionOnly = !browsing && !name && !area && Boolean(region);

  const matches = (labels, term) => labels.some(label => normalizeCatalogueName(label).includes(normalizeCatalogueName(term)));
  const matchesArea = labels => !area || matches(labels, area);
  const placement = sources => region ? catalogueRegionPlacement({ sources }, region) : 'inside';
  const sourceId = params.get('source') || (params.has('id') ? 'mountain-project' : '');
  const id = params.get('id');
  const ids = provider => selectedIds(params, provider);

  const adapters = guides.adapters({
    signal, key, browsing: browsing || regionOnly, reuseAnswers: regionOnly, localOnly, signedIn,
    qualifies(provider, kind, item) {
      if (kind === 'climb') {
        return item.setting !== 'indoor' && matchesArea(item.locations.filter(l => l.scope === 'area' && l.name).map(l => l.name)) &&
          placement([{ attribution: { providerId: provider }, climb: item }]) === 'inside';
      }
      if (browsing) return ids(provider).includes(item.externalId);
      // Saved rows cannot show whether they hold every place with this name, so they never answer alone.
      if (regionOnly) return false;
      return placement([{ attribution: { providerId: provider }, area: item }]) === 'inside';
    },
    refresh: params.get('refresh') === '1',
    report: status => providerStatuses.push(status),
    observe(provider, operation, found, metadata, status) {
      if (status === 'stale') issues.push({ providerId: provider, status: 'stale' });
      if (operation === 'getAreaRoutes' && metadata?.truncated) issues.push({ providerId: provider, status: 'truncated' });
      const area = found?.searchArea;
      if (area?.context) contexts.set(provider + ':' + area.externalId, area.context);
      if (provider === 'mountain-project' && operation === 'getAreaRoutes' && found?.searchArea.name) {
        mountainAreas.set(found.searchArea.externalId, { ...metadata, title: found.searchArea.name });
      }
    },
  });
  const catalogue = new ClimbingCatalogue({ adapters });

  function climbRow({ climb, sources }) {
    const outdoor = sources.filter(s => s.climb.setting !== 'indoor');
    const rows = outdoor.map(({ climb, attribution, confidence, adapterId }) => ({
      ...attribution, adapterId, confidence, grade: climb.grade,
      areas: climb.locations.filter(l => l.scope === 'area' && l.name).map(l => l.name),
    }));
    if (!rows.length) return [];
    const labels = rows.flatMap(s => s.areas);
    // Region contents come from the resolved region's listing and may not repeat the region name.
    const place = browsing || regionOnly ? 'inside' : placement(outdoor);
    if (place === 'outside' || (!browsing && !regionOnly && !matchesArea(labels))) return [];
    return [{ name: climb.name, kind: climb.kind, sources: rows, unconfirmed: place === 'unlocated' }];
  }

  if (browsing) {
    let label = params.get('label')?.trim();
    // Directory links carry each guide's native area ID.
    const selected = adapters.flatMap(({ providerId, adapterId = providerId }) =>
      ids(providerId).map((externalId, index) => {
        const attribution = { providerId, externalId };
        const area = { externalId };
        const rawCount = providerId === 'mountain-project' && index === 0 ? params.get('mp-child-count') : null;
        if (rawCount !== null) area.childAreasCount = Number(rawCount);
        if (providerId === 'mountain-project') {
          if (childAreasCount !== undefined && index === 0) area.childAreasCount = childAreasCount;
          attribution.sourceLabel = 'Mountain Project';
          attribution.url = 'https://www.mountainproject.com/area/' + externalId;
        } else if (providerId === 'thecrag') {
          attribution.url = 'https://www.thecrag.com/en/climbing/world/area/' + externalId;
        }
        return { area, attribution, adapterId };
      }));
    // Older bookmarks only carry the Mountain Project ID. Reuse the response
    // when the catalogue loads the combined listing.
    let initial;
    if (!label && selected.length === 1 && sourceId === 'mountain-project') {
      initial = await catalogue.getAreaRoutes({ sources: selected });
      label = mountainAreas.get(id)?.title;
    }
    let sources = selected;
    if (label) {
      const found = await catalogue.searchAreas(label);
      const sameId = (a, b) => a.adapterId === b.adapterId && a.area.externalId === b.area.externalId;
      const groups = found.areas.filter(item => item.sources.some(s => selected.some(a => sameId(s, a))));
      sources = groups.flatMap(item => item.sources);
      for (const chosen of selected) {
        const rediscovered = sources.find(s => sameId(s, chosen));
        if (!rediscovered) sources.push(chosen);
        else if (chosen.area.childAreasCount !== undefined) {
          rediscovered.area = { ...rediscovered.area, childAreasCount: chosen.area.childAreasCount };
        }
      }
      // A regional view can cover nearby pins while the catalogue continues
      // to decide which individual children and climbs share an identity.
      const anchor = sources.find(s => s.attribution.providerId === sourceId && s.area.externalId === id) || sources[0];
      const others = found.areas.filter(item => !groups.includes(item) &&
        normalizeCatalogueName(item.area.name) === normalizeCatalogueName(anchor.area.name || label));
      const nearby = others.filter(item => catalogueAreasAreNearby(anchor.area, item.area, 1000));
      const included = nearby.filter(item => item.sources.every(s =>
        !sources.some(a => a.attribution.providerId === s.attribution.providerId) &&
        !nearby.some(other => other !== item && other.sources.some(a => a.attribution.providerId === s.attribution.providerId))));
      if (included.length) {
        result.nearby = included.flatMap(item => item.sources.map(s => s.attribution.sourceLabel));
        sources.push(...included.flatMap(item => item.sources));
      }
      result.otherAreas = others.filter(item => !included.includes(item)).map(areaRow);
      issues.push(...found.issues.filter(issue => issue.status === 'failed' || issue.status === 'incomplete'));
    }
    const page = initial && sources.length === 1 ? initial : await catalogue.getAreaRoutes({ sources });
    const mountainArea = mountainAreas.get(sources.find(s => s.attribution.providerId === 'mountain-project')?.area.externalId);
    result.name = sources.find(s => s.area.name)?.area.name || mountainArea?.title || label || 'Area';
    result.parent = mountainArea?.parent;
    result.sources = sources.map(({ attribution, adapterId }) => {
      const { providerId, externalId } = attribution;
      const context = contexts.get(providerId + ':' + externalId);
      return {
        ...attribution, adapterId, url: attribution.url ?? context?.url,
        sourceLabel: attribution.sourceLabel ?? labels[adapterId] ?? labels[providerId], statistics: context?.statistics,
      };
    }).filter(source => source.url);
    result.areas = page.childAreas.map(areaRow);
    result.climbs = page.climbs.flatMap(climbRow);
    issues.push(...page.issues);
    if (mountainArea?.skippedUnnamed) issues.push({ sourceLabel: 'Mountain Project', status: 'unnamed' });
  } else if (name) {
    const page = await catalogue.searchClimbs(name);
    result.climbs = page.climbs.flatMap(climbRow);
    issues.push(...page.issues);
  } else if (regionOnly) {
    const found = await catalogue.searchRegions(region);
    issues.push(...found.issues);
    // Place pages ask for the choices alone, then browse the one they need.
    const choicesOnly = params.get('choices') === '1';
    if (found.regions.length === 1 && found.regions[0].resolved && !choicesOnly) {
      const [match] = found.regions;
      const page = await catalogue.getAreaRoutes(match.region);
      result.name = match.region.area.name;
      result.sources = areaRow(match.region).sources;
      result.areas = page.childAreas.map(areaRow);
      result.climbs = page.climbs.flatMap(climbRow);
      issues.push(...page.issues);
    } else if (found.regions.length) {
      result.ambiguous = true;
      result.areas = found.regions.map(entry => {
        const row = areaRow(entry.region);
        const usState = entry.region.sources.some(s => s.area.regionKind === 'us-state');
        const longest = entry.region.sources
          .map(s => s.area.ancestors)
          .reduce((a, b) => b.length > a.length ? b : a, []);
        row.ancestors = usState ? ['United States'] : longest;
        row.resolved = entry.resolved;
        return row;
      });
    }
  } else {
    const page = await catalogue.searchAreas(area);
    result.areas = page.areas.flatMap(item => {
      const place = placement(item.sources);
      return place === 'outside' ? [] : [{ ...areaRow(item), unconfirmed: place === 'unlocated' }];
    });
    issues.push(...page.issues);
  }

  const deniedAdapters = new Set(providerStatuses
    .filter(item => item.providerId === 'thecrag' && item.status === 'denied')
    .map(item => item.adapterId));
  for (let index = 0; index < issues.length; index++) {
    const issue = issues[index];
    if (issue.providerId === 'thecrag' && deniedAdapters.has(issue.adapterId) && issue.status === 'failed') {
      issues[index] = { ...issue, status: 'denied' };
    }
  }
  for (const adapterId of deniedAdapters) {
    if (!issues.some(issue => issue.providerId === 'thecrag' && issue.adapterId === adapterId && issue.status === 'denied')) {
      issues.push({ providerId: 'thecrag', adapterId, status: 'denied' });
    }
  }
  result.issues = issues.map(issue => issue.providerId === 'thecrag' ? {
    ...issue, sourceLabel: labels[issue.adapterId] ?? 'theCrag website',
  } : { ...issue, sourceLabel: issue.sourceLabel ?? labels[issue.providerId] });
  if (!key) result.issues.push({ providerId: 'thecrag', adapterId: 'thecrag-api', sourceLabel: 'theCrag API', status: 'key-required' });
  if (!result.ambiguous) {
    const term = normalizeCatalogueName(name || area || region || '');
    const rank = item => normalizeCatalogueName(item.name || '') === term ? 1 : 0;
    for (const list of [result.areas, result.climbs]) {
      list.sort((a, b) => Boolean(a.unconfirmed) - Boolean(b.unconfirmed) || rank(b) - rank(a) || (a.name || '').localeCompare(b.name || ''));
    }
  }
  return result;
}

export function createApp(request = fetch, options = {}) {
  const ownedStore = options.databaseUrl ? new ShadowStore(options.databaseUrl) : undefined;
  const store = options.store ?? ownedStore;
  store?.init().catch(() => store.reportError());
  const guides = new ShadowGuides(request, store);
  const sessions = new Map();
  const sessionId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const lifetime = 30 * 60 * 1000;
  const timedRequest = (input, init = {}) => request(input, {
    ...init, signal: AbortSignal.any([init.signal, AbortSignal.timeout(12000)].filter(Boolean)),
  });
  const server = createServer(async (req, res) => {
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; base-uri 'none'; frame-ancestors 'none'");
    const [path, query] = req.url.split(/\?(.*)/s);
    const token = req.headers['x-thecrag-session'];
    if (path === '/session' || token !== undefined) {
      res.setHeader('Cache-Control', 'no-store');
      const { host, origin } = req.headers;
      const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)
        && /^(localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/.test(host);
      // Same-origin GETs normally omit Origin. Session changes must supply it.
      if (!local || (origin !== undefined && origin !== `http://${host}`)
          || (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin')) {
        return res.writeHead(403).end('Local same-origin access required.');
      }
    }
    if (path === '/session') {
      if (!['POST', 'DELETE'].includes(req.method) || (req.method === 'POST' && !req.headers['content-type'])) {
        return res.writeHead(405, { Allow: 'POST, DELETE' }).end();
      }
      if (!req.headers.origin) return res.writeHead(403).end('Origin required.');
      if (req.method === 'DELETE') {
        if (!sessionId.test(token)) return res.writeHead(400).end('Invalid session.');
        clearTimeout(sessions.get(token)?.timer);
        sessions.delete(token);
        return res.writeHead(204).end();
      }
      if (token !== undefined) return res.writeHead(400).end('Unexpected session.');
      if (req.headers['content-type'].split(';')[0] !== 'application/json') return res.writeHead(415).end();
      req.setEncoding('utf8');
      let body = '';
      let credentials;
      try {
        for await (const chunk of req) {
          body += chunk;
          if (Buffer.byteLength(body) > 4096) return res.writeHead(413).end('Sign-in request too large.');
        }
        credentials = JSON.parse(body);
      } catch {
        return res.writeHead(400).end('Invalid sign-in request.');
      }
      const { username, password } = credentials ?? {};
      if (typeof username !== 'string' || !username.trim() || username.length > 256 ||
          typeof password !== 'string' || !password || password.length > 1024) {
        return res.writeHead(400).end('Invalid sign-in request.');
      }
      try {
        const signedIn = await signInToTheCrag({ request: timedRequest, environment: 'production', username: username.trim(), password });
        if (res.destroyed) return;
        const id = crypto.randomUUID();
        const timer = setTimeout(() => sessions.delete(id), lifetime).unref();
        sessions.set(id, { signedIn, timer, expires: Date.now() + lifetime });
        return res.writeHead(201, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id }));
      } catch {
        return res.writeHead(401).end('Sign-in failed. Check your details and try again.');
      }
    }
    if (!['GET', 'HEAD'].includes(req.method)) return res.writeHead(405, { Allow: 'GET, HEAD' }).end();
    const asset = assets.get(path);
    if (asset) return res.writeHead(200, { 'Content-Type': asset.type + '; charset=utf-8' }).end(asset.content);
    if (path !== '/search' && path !== '/browse' && path !== '/detail') {
      if (path.includes('.')) return res.writeHead(404).end();
      const page = assets.get('/');
      return res.writeHead(200, { 'Content-Type': page.type + '; charset=utf-8' }).end(page.content);
    }

    res.setHeader('Cache-Control', 'no-store');
    const session = sessions.get(token);
    if (token !== undefined && (!session?.signedIn || session.expires <= Date.now())) {
      return res.writeHead(401).end('Sign-in expired. Sign in again.');
    }
    const key = req.headers['x-thecrag-key'];
    if (key && !/^[^\s;,\x7f-\xff]{1,512}$/.test(key)) {
      return res.writeHead(400).end('Invalid theCrag application key format.');
    }
    const params = new URLSearchParams(query);
    const sourceId = params.get('source') ?? 'mountain-project';
    const rawChildAreasCount = params.get('mp-child-count');
    const childAreasCount = rawChildAreasCount === null ? undefined : Number(rawChildAreasCount);
    if (!areaProviders.includes(sourceId)) return res.writeHead(400).end('Unknown source.');
    const name = params.get('name')?.trim() || '';
    const area = params.get('area')?.trim() || '';
    const region = params.get('region')?.trim() || '';
    const id = params.get('id');
    const target = path === '/detail' && detailTarget(params);
    if (path === '/detail') {
      if (!target) return res.writeHead(400).end('Invalid detail source.');
    } else if (path === '/browse') {
      const hasProject = sourceId === 'mountain-project' || params.has('mountain-project');
      if (!validAreaId(sourceId, id) ||
          (rawChildAreasCount !== null && (!hasProject ||
            !/^\d+$/.test(rawChildAreasCount) || !Number.isSafeInteger(childAreasCount))) ||
          areaProviders.some(a => selectedIds(params, a).length > 10 ||
            selectedIds(params, a).some(value => !validAreaId(a, value))) ||
          params.get('label')?.length > 200) return res.writeHead(400).end('Invalid area.');
    } else if (!(name || area || region) || [name, area, region].some(value =>
      value.length > 120 || (value && !normalizeCatalogueName(value)))) {
      return res.writeHead(400).end('Enter a climb, region or area. Use up to 120 characters per field.');
    }
    const localOnly = params.get('local') === '1';
    if (localOnly && !store) return res.writeHead(204).end();
    // A partial local cache cannot tell a region from its namesakes, so a provisional preview could be wrong.
    const browsing = path === '/browse';
    const regionOnly = path === '/search' && !name && !area && Boolean(region);
    if (localOnly && regionOnly) return res.writeHead(204).end();
    const controller = new AbortController();
    res.on('close', () => controller.abort());
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]);
    try {
      const options = { signal, key, signedIn: session?.signedIn, localOnly };
      const results = target
        ? await readDetail(guides, target, { ...options, refresh: params.get('refresh') === '1' })
        : await lookup(params, guides, { ...options, browsing, childAreasCount });
      if (!results) return res.writeHead(204).end();
      if (!res.destroyed) res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(results));
    } catch {
      if (!res.destroyed) res.writeHead(502).end('Provider unavailable. Try again later.');
    }
  });
  if (ownedStore) server.on('close', () => ownedStore.close().catch(() => ownedStore.reportError()));
  return server;
}

if (import.meta.main) {
  const port = Number(process.env.PORT || 3000);
  const host = process.env.PORT ? '0.0.0.0' : '127.0.0.1';
  createApp(fetch, { databaseUrl: process.env.DATABASE_URL }).listen(port, host, () => console.log(`Climb Search running at http://${host}:${port}`));
}
