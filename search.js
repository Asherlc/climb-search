import { slug, assignSlugs } from '/paths.js';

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

const trailLinks = new WeakMap();
let directoryData, directoryList;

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

function trailLink(label, path, trail) {
  const anchor = link(label, path);
  trailLinks.set(anchor, trail);
  return anchor;
}

function pathFor(trail) {
  return '/' + trail.map(entry => encodeURIComponent(entry.seg ?? slug(entry.name))).join('/');
}

function areaParams(item) {
  const { name, id, sources = [] } = item;
  const [first, ...others] = sources;
  const mountainProject = sources.find(source => source.providerId === 'mountain-project');
  const params = new URLSearchParams({ id: first?.externalId || id, label: name });
  if (mountainProject?.childAreasCount !== undefined) {
    params.set('mp-child-count', String(mountainProject.childAreasCount));
  }
  if (first && first.providerId !== 'mountain-project') params.set('source', first.providerId);
  for (const s of others) params.set(s.providerId, s.externalId);
  return params;
}

function areaLink(item) {
  const params = areaParams(item);
  params.set('browse', params.get('id'));
  params.delete('id');
  return link(item.name, '/?' + params);
}

function searchAreaLink(item) {
  if (item.sources?.[0]?.providerId !== 'mountain-project' || !item.ancestors?.length || !directoryList) {
    return areaLink(item);
  }
  const start = item.ancestors.findIndex(name => directoryList.some(e => e.name === name));
  if (start < 0) return areaLink(item);
  const first = directoryList.find(e => e.name === item.ancestors[start]);
  const ancestors = [item.ancestors[start], ...item.ancestors.slice(start + 1)];
  const segs = [first.slug, ...ancestors.slice(1).map(slug)];
  const seg = slug(item.name);
  const path = '/' + [...segs, seg].map(encodeURIComponent).join('/');
  const trail = [...ancestors.map((name, i) => ({ name, seg: segs[i] })),
    { name: item.name, params: areaParams(item).toString(), seg }];
  return trailLink(item.name, path, trail);
}

function sourceLinks(sources) {
  const links = element('div', '', 'sources');
  const seen = new Set();
  for (const source of sources) {
    if (seen.has(source.url)) continue;
    seen.add(source.url);
    const label = [source.sourceLabel, source.grade].filter(Boolean).join(' · ');
    const anchor = link(label + ' ↗', source.url);
    if (source.areas?.length) anchor.title = source.areas.join(' › ');
    links.append(anchor);
  }
  return links;
}

function childLink(label, child) {
  const trail = child.trail.concat(child.entry);
  return trailLink(label, child.path + '/' + encodeURIComponent(child.seg), trail);
}

function areaRow(item, showPath, child) {
  const row = element('article');
  const info = element('div');
  info.append(child ? childLink(item.name, child) : searchAreaLink(item));
  if (showPath && item.ancestors.length) info.append(element('p', item.ancestors.join(' › ')));
  row.append(info, sourceLinks(item.sources));
  return row;
}

function climbRow(item, child) {
  const row = element('article');
  const info = element('div');
  const path = item.sources.map(s => s.areas).sort((a, b) => b.length - a.length)[0];
  const confidence = [...new Set(item.sources.map(s => s.confidence).filter(Boolean))];
  info.append(child ? childLink(item.name || 'Unnamed climb', child) : element('strong', item.name || 'Unnamed climb'));
  if (path.length) info.append(element('p', path.join(' › ')));
  info.append(element('small', [item.kind, ...confidence.map(c => c + ' match')].filter(Boolean).join(' · ')));
  row.append(info, sourceLinks(item.sources));
  return row;
}

function resultHeading(title, count, issues = []) {
  const header = element('div', '', 'result-heading');
  const heading = element('h3', title);
  heading.append(element('span', count));
  header.append(heading);
  const reasons = {
    denied: 'Access denied', failed: 'Unavailable', unnamed: 'Unnamed area skipped',
    incomplete: 'May be incomplete', stale: 'Older local data', unsupported: 'No area lookup',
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
  const partial = issues.some(i => ['failed', 'denied', 'unnamed', 'stale'].includes(i.status));
  details.append(element('summary', partial ? 'Partial results' : 'Guide status'), list);
  header.append(details);
  return header;
}

function breadcrumb(trail) {
  const crumbs = element('div');
  crumbs.append(link('All regions', '/#directory'));
  for (let i = 0; i < trail.length; i++) {
    crumbs.append(' › ', trailLink(trail[i].name, pathFor(trail.slice(0, i + 1)), trail.slice(0, i + 1)));
  }
  return crumbs;
}

function children(data, context) {
  if (!context) return { areas: [], climbs: [] };
  const names = [...data.areas.map(a => a.name), ...data.climbs.map(c => c.name || 'Unnamed climb')];
  const slugs = assignSlugs(names);
  return {
    areas: data.areas.map((area, i) => ({
      seg: slugs[i], path: context.path, trail: context.trail,
      entry: { name: area.name, params: areaParams(area).toString(), seg: slugs[i] },
    })),
    climbs: data.climbs.map((climb, j) => ({
      seg: slugs[data.areas.length + j], path: context.path, trail: context.trail,
      entry: { name: climb.name || 'Unnamed climb', climb, seg: slugs[data.areas.length + j] },
    })),
  };
}

function render(data, browsing, context = null) {
  results.replaceChildren();
  if (data.provisional) results.append(element('p', 'Provisional results from local climbing data. Checking guides…'));
  if (browsing) {
    const trail = element('div');
    trail.append(link('All regions', '/#directory'));
    if (context) {
      for (let i = 0; i < context.trail.length - 1; i++) {
        trail.append(' › ', trailLink(context.trail[i].name,
          pathFor(context.trail.slice(0, i + 1)), context.trail.slice(0, i + 1)));
      }
    } else if (data.parent) {
      trail.append(' › ', areaLink(data.parent));
    }
    results.append(trail, element('h2', data.name), sourceLinks(data.sources));
    if (data.nearby?.length) {
      results.append(element('small', 'Includes nearby places with the same name within 1 km of ' + data.nearby.join(', ') + '.'));
    }
    form.elements.region.value = data.name;
  }
  const child = children(data, context);
  if (data.areas.length) {
    results.append(resultHeading(browsing ? 'Subareas' : 'Areas', data.areas.length, data.issues),
      ...data.areas.map((area, i) => areaRow(area, !browsing, child.areas[i])));
  }
  if (data.climbs.length) {
    results.append(resultHeading('Climbs', data.climbs.length, data.areas.length ? [] : data.issues),
      ...data.climbs.map((climb, i) => climbRow(climb, child.climbs[i])));
  }
  if (!data.areas.length && !data.climbs.length) {
    results.append(resultHeading('Results', 0, data.issues),
      element('p', browsing ? 'No direct subareas or climbs returned.' : 'No matches returned. Try a different name or clear a filter.'));
  }
  if (data.otherAreas?.length) {
    results.append(element('h3', 'Other areas with this name'), ...data.otherAreas.map(area => areaRow(area, true)));
  }
  const labels = new Set(data.areas.map(a => a.name).concat(
    data.climbs.flatMap(c => c.sources.flatMap(s => s.areas))));
  document.querySelector('#regions').replaceChildren(...Array.from(labels, label => new Option(label)));
}

function renderClimb(climb, trail) {
  results.replaceChildren();
  const info = element('div');
  info.append(element('h2', climb.name || 'Unnamed climb'));
  const path = climb.sources.map(s => s.areas).sort((a, b) => b.length - a.length)[0];
  const areas = path?.length ? path : trail.slice(0, -1).map(e => e.name);
  if (areas.length) info.append(element('p', areas.join(' › ')));
  const confidence = [...new Set(climb.sources.map(s => s.confidence).filter(Boolean))];
  info.append(element('small', [climb.kind, ...confidence.map(c => c + ' match')].filter(Boolean).join(' · ')));
  results.append(breadcrumb(trail.slice(0, -1)), info, sourceLinks(climb.sources));
  form.elements.region.value = trail.at(-2)?.name || '';
}

function directoryEntries(data) {
  const groups = Object.entries(data);
  const slugs = assignSlugs(groups.flatMap(([, places]) => Object.keys(places)));
  const entries = [];
  let index = 0;
  for (const [region, places] of groups) {
    for (const [name, id] of Object.entries(places)) {
      entries.push({ region, name, id, slug: slugs[index++], params: areaParams({ name, id }).toString() });
    }
  }
  return entries;
}

async function loadDirectory(options) {
  if (!directoryList) {
    directoryData = await fetch('/directory.json', options).then(response => response.json());
    directoryList = directoryEntries(directoryData);
  }
  return directoryList;
}

async function showDirectory(options) {
  directory.hidden = false;
  if (directory.querySelector('.places')) return;
  const entries = await loadDirectory(options);
  const groups = [];
  let index = 0;
  for (const [region, places] of Object.entries(directoryData)) {
    const section = element('section');
    const grid = element('div', '', 'places');
    const names = Object.keys(places);
    grid.append(...names.map(name => {
      const entry = entries[index++];
      return trailLink(name, '/' + encodeURIComponent(entry.slug), [{ name, params: entry.params, seg: entry.slug }]);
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

function siblingSlugs(data) {
  return assignSlugs([...data.areas.map(a => a.name), ...data.climbs.map(c => c.name || 'Unnamed climb')]);
}

async function listingEntry(parentParams, segment, options) {
  const match = async response => {
    if (response.status !== 200) return null;
    const data = await response.json();
    const index = siblingSlugs(data).indexOf(segment);
    if (index < 0) return null;
    if (index < data.areas.length) {
      const area = data.areas[index];
      return { name: area.name, params: areaParams(area).toString(), seg: segment };
    }
    const climb = data.climbs[index - data.areas.length];
    return { name: climb.name || 'Unnamed climb', climb, seg: segment };
  };
  const local = await match(await fetch('/browse?' + parentParams + '&local=1', options));
  return local || match(await fetch('/browse?' + parentParams, options));
}

function notFound(segment, parent, parentPath) {
  results.replaceChildren();
  results.append(element('p', `Couldn't find "${segment}" in ${parent}.`), ' ',
    link(parentPath ? 'Back to ' + parent : 'All regions', parentPath || '/#directory'));
}

let pending;
async function fetchResults(params, browsing, options, controller, context) {
  results.textContent = 'Searching climbing guides…';
  let finished = false;
  let previewShown = false;
  const endpoint = browsing ? '/browse?' : '/search?';
  const preview = new URLSearchParams(params);
  preview.set('local', '1');
  const previewReady = fetch(endpoint + preview, options).then(async response => {
    if (response.status !== 200) return;
    const data = await response.json();
    if (finished || controller.signal.aborted) return;
    const hasListing = browsing && data.providerStatuses.some(item =>
      item.operation === 'getAreaRoutes' && ['local', 'stale'].includes(item.status));
    if (!hasListing && !data.areas.length && !data.climbs.length) return;
    render({ ...data, provisional: true }, browsing, context);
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
    if (!controller.signal.aborted) render(data, browsing, context);
  } catch {
    await previewReady;
    if (controller.signal.aborted) return;
    if (previewShown) results.firstElementChild.textContent = 'Provisional local results. The guide search was unavailable.';
    else results.textContent = 'Search failed. Check your connection and try again.';
  }
}

async function resolveTrail(segments, stateTrail, options) {
  let trail = [];
  let start = 0;
  for (let k = segments.length - 1; k >= 0; k--) {
    const known = stateTrail[k];
    if (!known || !(known.params || known.climb) || (known.seg ?? slug(known.name)) !== segments[k]) continue;
    const prefix = segments.slice(0, k + 1).map((segment, i) => {
      const entry = stateTrail[i];
      return entry && (entry.seg ?? slug(entry.name)) === segment ? entry : null;
    });
    if (prefix.every(Boolean)) {
      trail = prefix;
      start = k + 1;
    }
    break;
  }
  for (let i = start; i < segments.length; i++) {
    const segment = segments[i];
    results.textContent = `Finding ${segment}…`;
    let found;
    if (i === 0) {
      const entries = await loadDirectory(options);
      const entry = entries.find(e => e.slug === segment);
      found = entry && { name: entry.name, params: entry.params, seg: entry.slug };
      if (!found) {
        notFound(segment, 'the directory', null);
        return null;
      }
    } else {
      const parent = trail[i - 1];
      const parentPath = pathFor(trail.slice(0, i));
      if (parent.climb) {
        notFound(segment, parent.name, parentPath);
        return null;
      }
      found = await listingEntry(parent.params, segment, options);
      if (!found) {
        notFound(segment, parent.name, parentPath);
        return null;
      }
    }
    trail.push(found);
  }
  return trail;
}

async function loadPage() {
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
    try { await showDirectory(options); }
    catch {
      if (!controller.signal.aborted) results.textContent = 'Directory unavailable. Try searching by region above.';
    }
    if (!controller.signal.aborted && location.hash === '#directory') directory.scrollIntoView();
    return;
  }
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
    await fetchResults(params, browsing, options, controller);
    return;
  }

  let segments;
  try { segments = location.pathname.slice(1).split('/').map(decodeURIComponent); }
  catch { results.textContent = 'Invalid address.'; return; }
  const stateTrail = Array.isArray(history.state?.trail) ? history.state.trail : [];
  let trail;
  try { trail = await resolveTrail(segments, stateTrail, options); }
  catch {
    if (!controller.signal.aborted) results.textContent = 'Lookup failed. Check your connection and try again.';
    return;
  }
  if (!trail || controller.signal.aborted) return;
  history.replaceState({ trail }, '', location.href);
  const last = trail.at(-1);
  if (last.climb) {
    renderClimb(last.climb, trail);
    return;
  }
  await fetchResults(new URLSearchParams(last.params), true, options, controller,
    { trail, path: pathFor(trail) });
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
