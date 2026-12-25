import { slug, sectionSlug, assignSlugs } from '/paths.js';

const results = document.querySelector('#results');
const directory = document.querySelector('#directory');
const refine = document.querySelector('#refine');
const form = document.querySelector('form[role=search]');
const key = document.querySelector('#key');
const cragForm = document.querySelector('#crag-form');
const cragStatus = document.querySelector('#crag-status');
const signIn = cragForm.querySelector('.submit');
const disconnect = document.querySelector('#crag-disconnect');
let cragSession, signingIn;
const cragLogin = document.querySelector('#crag-login');
if (window.isSecureContext && ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)) cragLogin.hidden = false;
if (!window.isSecureContext) {
  key.disabled = true;
  key.placeholder = 'Use HTTPS or localhost';
}

function element(tag, text = '', className = '') {
  const node = document.createElement(tag);
  node.textContent = text;
  node.className = className;
  return node;
}

function link(label, href) {
  const anchor = element('a', label);
  anchor.href = href;
  return anchor;
}

// Path pages keep each segment's guide IDs in history.state.trail, one entry
// per segment: { name, seg, section?, params?, climb? }. Directory nodes
// (continents, and the United States) carry the directory section they show.
const trailLinks = new WeakMap();
let directoryData, directoryList;

function trailLink(label, path, trail) {
  const anchor = link(label, path);
  trailLinks.set(anchor, trail);
  return anchor;
}

function pathFor(trail) {
  return '/' + trail.map(entry => encodeURIComponent(entry.seg)).join('/');
}

// Paths start with the continent. The directory's United States section
// lists states, so it sits under North America like a country.
function sectionTrail(section) {
  const node = name => ({ name, seg: sectionSlug(name), section: name });
  return section === 'United States' ? [node('North America'), node(section)] : [node(section)];
}

function mentionsSection(ancestors, section) {
  const names = section === 'United States' ? ['usa', 'united-states', 'united-states-of-america', sectionSlug(section)] : [sectionSlug(section)];
  return ancestors.some(name => names.includes(slug(name)));
}

function safeUrl(value) {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && url.origin !== location.origin;
  } catch { return false; }
}

const detailDialog = document.querySelector('.detail-dialog');
const detailTitle = document.querySelector('#detail-title');
const detailBody = detailDialog.querySelector('.detail-body');
let detailController;

function closeDetail() {
  detailController?.abort();
  detailDialog.close();
  detailTitle.textContent = '';
  detailBody.replaceChildren();
}
detailDialog.querySelector('button').onclick = closeDetail;
detailDialog.oncancel = closeDetail;

function externalLink(label, href) {
  const anchor = link(label, href);
  anchor.rel = 'noreferrer noopener';
  anchor.target = '_blank';
  return anchor;
}

function sourceLinks(sources, kind, provisional) {
  const links = element('div', '', 'sources');
  const seen = new Set();
  for (const source of sources) {
    const identity = [source.adapterId || source.providerId, source.externalId].join(':');
    if (!safeUrl(source.url) || seen.has(identity)) continue;
    seen.add(identity);
    const group = element('span', '', 'source-group');
    const guide = source.adapterId === 'thecrag-api' ? 'theCrag API' : source.providerId === 'thecrag' ? 'theCrag website' : source.sourceLabel;
    const label = [guide, source.grade].filter(Boolean).join(' · ');
    const anchor = externalLink(label + ' ↗', source.url);
    if (source.areas?.length) anchor.title = source.areas.join(' › ');
    group.append(anchor);
    if (!provisional) {
      const button = element('button', 'Details', 'detail-button');
      button.setAttribute('aria-label', 'Details from ' + guide);
      button.onclick = () => openDetail({ ...source, sourceLabel: guide }, kind);
      group.append(button);
    }
    links.append(group);
  }
  return links;
}

function showDetail({ detail, status }) {
  const body = detailBody;
  body.replaceChildren();
  if (!detail) {
    body.textContent = 'No details available from this guide.';
    return;
  }
  if (detail.name) detailTitle.textContent = detail.name;
  if (status === 'partial') body.append(element('p', 'Some fields could not be loaded.', 'detail-state'));
  if (status === 'stale') body.append(element('p', 'The guide is unavailable. Showing older saved details.', 'detail-state'));
  const facts = element('dl', '', 'detail-facts');
  for (const [label, value] of [['Grade', detail.grade], ['Rating', detail.rating],
    ['First ascent', detail.firstAscent], ['Photo count', detail.photoCount]]) {
    if (value != null && value !== '') facts.append(element('dt', label), element('dd', value));
  }
  if (facts.childElementCount) body.append(facts);
  // Description, approach and protection are derived from these credited sections.
  for (const section of detail.sections ?? []) {
    const block = element('section', '', 'detail-section');
    block.append(element('h3', section.label), element('p', section.text));
    const credit = [section.credit, section.inheritedFrom && 'Inherited from ' + section.inheritedFrom,
      section.publisherId && 'Publisher ' + section.publisherId,
      section.copyrightId && 'Copyright ' + section.copyrightId].filter(Boolean);
    if (credit.length) block.append(element('small', credit.join(' · ')));
    body.append(block);
  }
  for (const [label, items] of [['Photos', detail.photos], ['Videos', detail.videos], ['Posts', detail.comments]]) {
    if (!items?.length) continue;
    const list = element('div');
    for (const item of items) {
      const row = element('div', '', 'detail-media');
      if (item.text) row.append(element('p', 'Ascent comment · ' + item.text));
      if (item.caption) row.append(element('p', 'Caption · ' + item.caption));
      for (const [title, url] of [[label === 'Photos' ? 'Photo' : 'Video', item.url],
        ['Thumbnail', item.thumbnailUrl], ['Post ' + item.postId, item.sourceUrl],
        ['Post photo', item.photoUrl], ['Post video', item.videoUrl]]) {
        if (safeUrl(url)) row.append(externalLink(title + ' ↗', url));
      }
      if (!row.childElementCount) continue;
      if (item.credit) row.append(element('small', 'Credit · ' + item.credit));
      for (const target of item.targets ?? []) row.append(element('small', 'Tagged ' + target.type + ' · ' + target.id));
      list.append(row);
    }
    if (list.childElementCount) body.append(element('h3', label + ' · sample'), list);
  }
  if (detail.topos?.length) {
    body.append(element('h3', 'Topos'));
    for (const topo of detail.topos) body.append(element('p', `Topo ${topo.id} · ${topo.width} × ${topo.height}`));
  }
  if (!body.childElementCount) body.textContent = 'No additional details supplied.';
}

async function openDetail(source, kind) {
  const controller = detailController = new AbortController();
  detailTitle.textContent = source.sourceLabel;
  detailBody.textContent = 'Loading details…';
  detailDialog.showModal();
  const params = new URLSearchParams({ source: source.providerId, kind, id: source.externalId });
  if (source.providerId === 'kaya' || (source.providerId === 'eight-a' && kind === 'climb')) params.set('url', source.url);
  const headers = {};
  if (source.adapterId === 'thecrag-api') {
    if (key.disabled || !key.value.trim()) {
      detailBody.textContent = 'Enter the application key again to read this API result.';
      return;
    }
    headers['X-TheCrag-Key'] = key.value.trim();
  } else if (source.providerId === 'thecrag' && cragSession) {
    headers['X-TheCrag-Session'] = cragSession;
  }
  try {
    const response = await fetch('/detail?' + params, { signal: controller.signal, redirect: 'error', headers });
    if (controller.signal.aborted) return;
    if (response.status === 401 && headers['X-TheCrag-Session']) {
      clearSession('Sign-in expired. Sign in again.');
      cragLogin.open = true;
      return;
    }
    if (!response.ok) throw new Error();
    const data = await response.json();
    if (!controller.signal.aborted) showDetail(data);
  } catch {
    if (!controller.signal.aborted) detailBody.textContent = 'Details are unavailable right now.';
  }
  if (!controller.signal.aborted) detailBody.prepend(externalLink(source.sourceLabel + ' ↗', source.url));
}

function areaLink({ name, id, sources = [] }) {
  const [first, ...others] = sources;
  if (!first) return link(name, '/?' + new URLSearchParams(id ? { browse: id, source: 'mountain-project', label: name } : { region: name }));
  const params = new URLSearchParams({ browse: first.externalId, source: first.providerId, label: name });
  const mountainProject = sources.find(source => source.providerId === 'mountain-project');
  if (mountainProject?.childAreasCount !== undefined) params.set('mp-child-count', String(mountainProject.childAreasCount));
  for (const s of others) params.append(s.providerId, s.externalId);
  return link(name, '/?' + params);
}

function areaParams({ name, sources }) {
  const [first, ...others] = sources;
  const params = new URLSearchParams({ id: first.externalId, source: first.providerId, label: name });
  const mountainProject = sources.find(source => source.providerId === 'mountain-project');
  if (mountainProject?.childAreasCount !== undefined) params.set('mp-child-count', String(mountainProject.childAreasCount));
  for (const s of others) params.append(s.providerId, s.externalId);
  return params.toString();
}

// A search result links to /<section>/<place>/... when its location path
// reaches a directory place. Earlier segments resolve only if a breadcrumb is followed.
function searchAreaLink(item) {
  if (!directoryList || !item.sources?.length) return areaLink(item);
  const names = [...(item.ancestors ?? []), item.name];
  const start = names.findIndex(name => directoryList.some(entry => entry.name === name));
  if (start < 0) return areaLink(item);
  const places = directoryList.filter(entry => entry.name === names[start]);
  const place = places.find(entry => mentionsSection(names.slice(0, start), entry.section)) || places[0];
  const trail = [
    ...place.prefix,
    { name: place.name, seg: place.slug },
    ...names.slice(start + 1).map(name => ({ name, seg: slug(name) })),
  ];
  trail[trail.length - 1].params = areaParams(item);
  return trailLink(item.name, pathFor(trail), trail);
}

function childLink(label, child) {
  return trailLink(label, pathFor(child), child);
}

function areaRow(item, showPath, provisional = false, child) {
  const row = element('article');
  const info = element('div');
  info.append(child ? childLink(item.name, child) : searchAreaLink(item));
  if (showPath && item.ancestors.length) info.append(element('p', item.ancestors.join(' › ')));
  if (item.unconfirmed) info.append(element('small', 'Location not confirmed'));
  row.append(info, sourceLinks(item.sources, 'area', provisional));
  return row;
}

function climbRow(item, provisional = false, child) {
  const row = element('article');
  const info = element('div');
  const path = item.sources.map(s => s.areas).sort((a, b) => b.length - a.length)[0];
  const confidence = [...new Set(item.sources.map(s => s.confidence).filter(Boolean))];
  info.append(child ? childLink(item.name || 'Unnamed climb', child) : element('strong', item.name || 'Unnamed climb'));
  if (path.length) info.append(element('p', path.join(' › ')));
  info.append(element('small', [item.kind, ...confidence.map(c => c + ' match'), item.unconfirmed && 'location not confirmed'].filter(Boolean).join(' · ')));
  row.append(info, sourceLinks(item.sources, 'climb', provisional));
  return row;
}

function resultHeading(title, count, issues = []) {
  const header = element('div', '', 'result-heading');
  const heading = element('h3', title);
  heading.append(element('span', count));
  header.append(heading);
  const reasons = {
    denied: 'Access denied', failed: 'Unavailable', unnamed: 'Unnamed area skipped',
    stale: 'Older local data', unsupported: 'No area lookup', truncated: 'Later pages timed out',
  };
  const guides = new Map();
  for (const { sourceLabel, status } of issues) {
    if (!reasons[status]) continue;
    const label = sourceLabel === 'theCrag website' ? 'theCrag' : sourceLabel;
    const notes = guides.get(label) || new Set();
    notes.add(reasons[status]);
    guides.set(label, notes);
  }
  if (!guides.size) return header;
  const details = element('details', '', 'coverage');
  const list = element('dl');
  for (const [guide, notes] of guides) {
    list.append(element('dt', guide), element('dd', [...notes].join(' · ')));
  }
  const partial = issues.some(i => ['failed', 'denied', 'unnamed', 'stale', 'truncated'].includes(i.status));
  details.append(element('summary', partial ? 'Partial results' : 'Guide status'), list);
  header.append(details);
  return header;
}

function breadcrumb(trail) {
  const crumbs = element('div');
  crumbs.append(link('All regions', '/#directory'));
  trail.forEach((entry, i) => crumbs.append(' › ', childLink(entry.name, trail.slice(0, i + 1))));
  return crumbs;
}

// Sibling segments share one namespace, areas first, so an area keeps the
// plain name when a climb has the same one.
function siblingSlugs(data) {
  return assignSlugs([...data.areas.map(a => a.name), ...data.climbs.map(c => c.name || 'Unnamed climb')]);
}

function childTrails(data, trail) {
  if (!trail) return { areas: [], climbs: [] };
  const segs = siblingSlugs(data);
  return {
    areas: data.areas.map((area, i) => [...trail, { name: area.name, seg: segs[i], params: areaParams(area) }]),
    climbs: data.climbs.map((climb, i) => [...trail, {
      name: climb.name || 'Unnamed climb', seg: segs[data.areas.length + i], climb,
    }]),
  };
}

function render(data, browsing, trail) {
  results.replaceChildren();
  if (data.provisional) results.append(element('p', 'Provisional results from local climbing data. Checking guides…'));
  if (browsing) {
    let crumbs;
    if (trail) crumbs = breadcrumb(trail.slice(0, -1));
    else {
      crumbs = element('div');
      crumbs.append(link('All regions', '/#directory'));
      if (data.parent) crumbs.append(' › ', areaLink(data.parent));
    }
    results.append(crumbs, element('h2', data.name), sourceLinks(data.sources, 'area', data.provisional));
    for (const source of data.sources) {
      if (!source.statistics?.length) continue;
      const stats = element('details', '', 'area-statistics');
      stats.append(element('summary', source.sourceLabel + ' statistics'),
        element('p', source.statistics.map(stat => stat.label + ' · ' + stat.value).join(' / ')));
      results.append(stats);
    }
    if (data.nearby?.length) {
      results.append(element('small', 'Includes nearby places with the same name within 1 km from ' + data.nearby.join(', ') + '.'));
    }
    form.elements.region.value = data.name;
  } else if (data.name) {
    results.append(element('h2', data.name), sourceLinks(data.sources, 'area', data.provisional));
  }
  if (data.ambiguous) {
    results.append(element('p', data.areas.length === 1
      ? 'The guides did not return this region itself. This place has the same name.'
      : 'Several places match this name. Pick one.'));
  }
  const children = childTrails(data, trail);
  if (data.areas.length) {
    results.append(resultHeading(data.name ? 'Subareas' : 'Areas', data.areas.length, data.issues),
      ...data.areas.map((area, i) => areaRow(area, !data.name, data.provisional, children.areas[i])));
  }
  if (data.climbs.length) {
    results.append(resultHeading('Climbs', data.climbs.length, data.areas.length ? [] : data.issues),
      ...data.climbs.map((climb, i) => climbRow(climb, data.provisional, children.climbs[i])));
  }
  if (!data.areas.length && !data.climbs.length) {
    results.append(resultHeading('Results', 0, data.issues),
      element('p', data.name ? 'No direct subareas or climbs returned.' : 'No matches returned. Try a different name or clear a filter.'));
  }
  if (data.otherAreas?.length) {
    results.append(element('h3', 'Other areas with this name'), ...data.otherAreas.map(area => areaRow(area, true, data.provisional)));
  }
  const labels = new Set(data.areas.map(a => a.name).concat(
    data.climbs.flatMap(c => c.sources.flatMap(s => s.areas))));
  document.querySelector('#regions').replaceChildren(...Array.from(labels, label => new Option(label)));
}

function renderClimb(trail) {
  const climb = trail.at(-1).climb;
  const info = element('div');
  info.append(element('h2', climb.name || 'Unnamed climb'));
  const path = climb.sources.map(s => s.areas).sort((a, b) => b.length - a.length)[0];
  if (path?.length) info.append(element('p', path.join(' › ')));
  const confidence = [...new Set(climb.sources.map(s => s.confidence).filter(Boolean))];
  info.append(element('small', [climb.kind, ...confidence.map(c => c + ' match')].filter(Boolean).join(' · ')));
  results.replaceChildren(breadcrumb(trail.slice(0, -1)), info, sourceLinks(climb.sources, 'climb'));
  form.elements.region.value = trail.at(-2).name;
}

// Place names are unique within a section.
async function loadDirectory(options) {
  if (!directoryList) {
    directoryData = await fetch('/directory.json', options).then(response => response.json());
    directoryList = Object.entries(directoryData).flatMap(([section, places]) => {
      const slugs = assignSlugs(places);
      return places.map((name, i) => ({ section, prefix: sectionTrail(section), name, slug: slugs[i] }));
    });
  }
  return directoryList;
}

async function showDirectory(options) {
  directory.hidden = false;
  if (directory.querySelector('.places')) return;
  const entries = await loadDirectory(options);
  const groups = [];
  for (const region of Object.keys(directoryData)) {
    const section = element('section');
    const grid = element('div', '', 'places');
    grid.append(...entries.filter(entry => entry.section === region).map(entry => {
      const trail = [...entry.prefix, { name: entry.name, seg: entry.slug }];
      return trailLink(entry.name, pathFor(trail), trail);
    }));
    section.append(element('h3', region), grid);
    groups.push(section);
    directory.append(section);
  }
  document.querySelector('#filter').oninput = event => {
    const value = event.target.value.toLowerCase().trim();
    for (const group of groups) {
      const showAll = group.querySelector('h3').textContent.toLowerCase().includes(value);
      for (const a of group.querySelectorAll('a')) {
        a.hidden = !showAll && !a.textContent.toLowerCase().includes(value);
      }
      group.hidden = !group.querySelector('a:not([hidden])');
    }
    document.querySelector('#empty').hidden = groups.some(group => !group.hidden);
  };
}

function notFound(text, href, label) {
  results.replaceChildren(element('p', text), link(label, href));
}

// Resolve a directory place to the cross-guide area with exactly its name.
async function placeEntry(place, options) {
  const response = await fetch('/search?' + new URLSearchParams({ region: place.name, choices: '1' }), options);
  if (response.status !== 200) return null;
  const { areas } = await response.json();
  const exact = areas.filter(area => area.sources?.length && slug(area.name) === slug(place.name));
  // Guides can file one place under different continents, so consider every source's path.
  const paths = area => [...area.ancestors, ...area.sources.flatMap(source => source.ancestors ?? [])];
  const score = area => mentionsSection(paths(area), place.section) ? 2
    : Object.keys(directoryData).some(other => mentionsSection(paths(area), other)) ? 0 : 1;
  // Prefer the section's area, then the one more guides agree on. A namesake known to be in another
  // section is not the place when the guides did not return the place itself.
  const [area] = exact.filter(area => area.resolved || score(area)).sort((a, b) => score(b) - score(a) || b.sources.length - a.sources.length);
  return area ? { name: area.name, seg: place.slug, params: areaParams(area) } : null;
}

async function listingEntry(parent, segment, options) {
  for (const url of ['/browse?' + parent.params + '&local=1', '/browse?' + parent.params]) {
    const response = await fetch(url, options);
    if (response.status !== 200) continue;
    const data = await response.json();
    const index = siblingSlugs(data).indexOf(segment);
    if (index < 0) continue;
    if (index < data.areas.length) {
      const area = data.areas[index];
      return { name: area.name, seg: segment, params: areaParams(area) };
    }
    const climb = data.climbs[index - data.areas.length];
    return { name: climb.name || 'Unnamed climb', seg: segment, climb };
  }
  return null;
}

// Reuse the deepest entry the history already resolved and walk only below it.
async function resolveTrail(segments, saved, options) {
  let trail = [];
  for (let k = segments.length - 1; k >= 0; k--) {
    const prefix = saved.slice(0, k + 1);
    if (prefix.length === k + 1 && (saved[k].params || saved[k].climb)
        && prefix.every((entry, i) => entry?.seg === segments[i])) {
      trail = prefix;
      break;
    }
  }
  while (!trail.length || trail.at(-1).section) {
    const next = saved[trail.length];
    if (!next?.section || next.seg !== segments[trail.length]) break;
    // History saved before a directory change may name a node that no longer exists.
    const resumed = [...trail, next];
    const entries = await loadDirectory(options);
    if (!entries.some(entry => resumed.every((step, j) => entry.prefix[j]?.seg === step.seg))) break;
    trail.push(next);
  }
  for (let i = trail.length; i < segments.length; i++) {
    const segment = segments[i];
    results.textContent = `Finding ${segment}…`;
    if (trail.every(entry => entry.section)) {
      // Still in the directory: a nested section or a place in this one.
      const entries = await loadDirectory(options);
      const under = prefix => trail.every((entry, j) => prefix[j]?.seg === entry.seg);
      const section = entries.map(entry => entry.prefix)
        .find(prefix => prefix.length > i && under(prefix) && prefix[i].seg === segment)?.[i];
      if (section) {
        trail.push(section);
        continue;
      }
      const place = entries.find(entry => entry.prefix.length === i && under(entry.prefix) && entry.slug === segment);
      if (!place) {
        return trail.length ? notFound(`Couldn't find "${segment}" in ${trail.at(-1).name}.`, pathFor(trail), 'Back to ' + trail.at(-1).name)
          : notFound(`Couldn't find "${segment}" in the directory.`, '/#directory', 'All regions');
      }
      const found = await placeEntry(place, options);
      if (!found) return notFound(`No area named "${place.name}" was found.`, '/?' + new URLSearchParams({ region: place.name }), 'Search for ' + place.name);
      trail.push(found);
    } else {
      const parent = trail[i - 1];
      const found = !parent.climb && await listingEntry(parent, segment, options);
      if (!found) return notFound(`Couldn't find "${segment}" in ${parent.name}.`, pathFor(trail), 'Back to ' + parent.name);
      trail.push(found);
    }
  }
  return trail;
}

async function fetchResults(endpoint, params, options, controller, trail) {
  const browsing = endpoint === '/browse?';
  results.textContent = 'Searching climbing guides…';
  let finished = false;
  let previewShown = false;
  const preview = new URLSearchParams(params);
  preview.set('local', '1');
  const previewReady = fetch(endpoint + preview, options).then(async response => {
    if (response.status !== 200) return;
    const data = await response.json();
    if (finished || controller.signal.aborted) return;
    const hasListing = browsing && data.providerStatuses.some(item =>
      item.operation === 'getAreaRoutes' && ['local', 'stale'].includes(item.status));
    if (!hasListing && !data.areas.length && !data.climbs.length) return;
    render({ ...data, provisional: true }, browsing, trail);
    previewShown = true;
  }).catch(() => {});

  try {
    const response = await fetch(endpoint + params, options);
    if (controller.signal.aborted) return;
    if (response.status === 401 && cragSession) {
      clearSession('Sign-in expired. Sign in again.');
      cragLogin.open = true;
      finished = true;
      return;
    }
    if (response.status === 400) {
      const message = await response.text();
      finished = true;
      if (!controller.signal.aborted) results.textContent = message;
      return;
    }
    if (!response.ok) throw new Error();
    const data = await response.json();
    finished = true;
    if (!controller.signal.aborted) render(data, browsing, trail);
  } catch {
    await previewReady;
    if (controller.signal.aborted) return;
    if (previewShown) results.firstElementChild.textContent = 'Provisional local results. The guide search was unavailable.';
    else results.textContent = 'Search failed. Check your connection and try again.';
  }
}

// Show only these directory sections, or all of them.
function showSections(names) {
  document.querySelector('#filter').value = '';
  for (const group of directory.querySelectorAll('section')) {
    group.hidden = Boolean(names) && !names.includes(group.querySelector('h3').textContent);
    for (const a of group.querySelectorAll('a')) a.hidden = false;
  }
  document.querySelector('#empty').hidden = true;
}

let pending;
async function loadPage() {
  closeDetail();
  pending?.abort();
  const controller = new AbortController();
  pending = controller;
  const params = new URLSearchParams(location.search);
  const pathPage = location.pathname !== '/';
  const browsing = !pathPage && params.has('browse');
  const home = !pathPage && !browsing && !['name', 'region', 'area'].some(field => params.has(field));
  for (const input of form.querySelectorAll('input')) input.value = params.get(input.name) || '';
  document.body.classList.toggle('searching', !home);
  directory.hidden = !home;
  refine.replaceChildren();
  results.replaceChildren();
  const options = {
    headers: {
      ...(!key.disabled && key.value.trim() ? { 'X-TheCrag-Key': key.value.trim() } : {}),
      ...(cragSession ? { 'X-TheCrag-Session': cragSession } : {}),
    },
    redirect: 'error', signal: controller.signal,
  };
  if (home) {
    try {
      await showDirectory(options);
      if (directory.dataset.section) showSections();
      delete directory.dataset.section;
    } catch {
      if (!controller.signal.aborted) results.textContent = 'Directory unavailable. Try searching by region above.';
    }
    if (!controller.signal.aborted && location.hash === '#directory') directory.scrollIntoView();
    return;
  }
  // Result links use name paths once the directory is known.
  await loadDirectory(options).catch(() => {});
  if (controller.signal.aborted) return;
  if (!pathPage) {
    if (browsing) {
      params.set('id', params.get('browse'));
      params.delete('browse');
    } else {
      for (const field of ['region', 'area']) {
        if (!params.get(field)) continue;
        const clear = element('button', 'Clear ' + field + ' ×');
        clear.onclick = () => {
          form.elements[field].value = '';
          if (Array.from(new FormData(form).values()).some(value => value.trim())) form.requestSubmit();
          else location.href = '/';
        };
        refine.append(clear);
      }
    }
    return fetchResults(browsing ? '/browse?' : '/search?', params, options, controller);
  }

  let trail;
  try {
    const segments = location.pathname.slice(1).split('/').filter(Boolean).map(decodeURIComponent);
    const saved = Array.isArray(history.state?.trail) ? history.state.trail : [];
    trail = await resolveTrail(segments, saved, options);
  } catch {
    if (!controller.signal.aborted) results.textContent = 'This address could not be looked up. Check your connection and try again.';
    return;
  }
  if (!trail || controller.signal.aborted) return;
  history.replaceState({ trail }, '', location.href);
  const last = trail.at(-1);
  if (last.section) {
    results.replaceChildren();
    document.body.classList.remove('searching');
    try { await showDirectory(options); } catch { return; }
    directory.dataset.section = last.name;
    showSections(Object.keys(directoryData).filter(section =>
      trail.every((entry, j) => sectionTrail(section)[j]?.seg === entry.seg)));
  } else if (last.climb) renderClimb(trail);
  else await fetchResults('/browse?', new URLSearchParams(last.params), options, controller, trail);
}

function navigate(href, trail) {
  history.pushState(trail ? { trail } : null, '', href);
  window.scrollTo(0, 0);
  loadPage();
}

document.addEventListener('click', event => {
  const a = event.target.closest('a');
  if (!a || a.origin !== location.origin || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  navigate(a.href, trailLinks.get(a));
});
form.onsubmit = event => {
  event.preventDefault();
  const params = new URLSearchParams(new FormData(form));
  for (const [field, value] of [...params]) if (!value.trim()) params.delete(field);
  if (!params.size) {
    form.elements.name.setCustomValidity('Enter a climb, region or local area.');
    form.reportValidity();
    form.elements.name.setCustomValidity('');
    return;
  }
  navigate('/?' + params);
};
document.querySelector('#clear').onclick = () => { key.value = ''; };

function clearSession(message) {
  closeDetail();
  pending?.abort();
  signingIn?.abort();
  if (cragSession) results.replaceChildren();
  cragSession = signingIn = undefined;
  cragForm.reset();
  cragForm.hidden = signIn.disabled = false;
  disconnect.hidden = true;
  cragStatus.textContent = message;
}

cragForm.onsubmit = async event => {
  event.preventDefault();
  if (cragSession || signingIn) return;
  const controller = signingIn = new AbortController();
  signIn.disabled = true;
  cragStatus.textContent = 'Signing in…';
  const session = await fetch('/session', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(Object.fromEntries(new FormData(cragForm))),
    redirect: 'error', signal: controller.signal,
  }).then(response => response.status === 201 ? response.json() : null).catch(() => null);
  if (controller.signal.aborted) return;
  signingIn = undefined;
  signIn.disabled = false;
  cragForm.elements.password.value = '';
  if (!session?.id) {
    cragStatus.textContent = 'Sign-in failed. Check your details and try again.';
    return;
  }
  cragSession = session.id;
  cragForm.hidden = true;
  disconnect.hidden = false;
  cragStatus.textContent = 'Signed in for 30 minutes in this tab.';
  loadPage();
};

function disconnectSession() {
  const id = cragSession;
  clearSession(id ? 'Disconnected.' : '');
  if (id) fetch('/session', {
    method: 'DELETE', headers: { 'X-TheCrag-Session': id }, keepalive: true, redirect: 'error',
  }).catch(() => {});
}
disconnect.onclick = disconnectSession;
window.addEventListener('pagehide', () => {
  key.value = '';
  disconnectSession();
});
window.addEventListener('pageshow', event => { if (event.persisted && !results.firstElementChild) loadPage(); });
window.addEventListener('popstate', loadPage);
loadPage();
