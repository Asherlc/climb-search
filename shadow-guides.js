import { addAbortListener } from 'node:events';
import { MountainProjectCatalogueAdapter } from '@dofek/climbing-catalogue/mountain-project';
import { OpenBetaCatalogueAdapter } from '@dofek/climbing-catalogue/openbeta';
import { KayaCatalogueAdapter } from '@dofek/climbing-catalogue/kaya';
import { VerticalLifeCatalogueAdapter } from '@dofek/climbing-catalogue/vertical-life';
import { TheCragCatalogueAdapter, TheCragApiCatalogueAdapter } from '@dofek/climbing-catalogue/thecrag';

const answerLifetime = 24 * 60 * 60 * 1000;
export const areaProviders = ['mountain-project', 'openbeta', 'kaya', 'eight-a', 'thecrag'];

export function validAreaId(provider, id) {
  if (typeof id !== 'string') return false;
  if (provider === 'eight-a') {
    const area = /^area:([1-9]\d*):[\p{L}\p{N}_+-]+:[\p{L}\p{N}_+-]+(?:\/[\p{L}\p{N}_+-]+)*$/u.exec(id);
    const crag = /^crag:([1-9]\d*):[01]:[\p{L}\p{N}_+-]+:[\p{L}\p{N}_+-]+$/u.exec(id);
    const match = area ?? crag;
    return Boolean(match && Number.isSafeInteger(Number(match[1])));
  }
  return provider === 'openbeta'
    ? /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id)
    : /^[1-9]\d{0,14}$/.test(id);
}

export async function until(signal, action, deferAbort = false) {
  signal.throwIfAborted();
  let listener;
  try {
    const aborted = new Promise((_, reject) => {
      listener = addAbortListener(signal, () => {
        if (deferAbort) setImmediate(() => reject(signal.reason));
        else reject(signal.reason);
      });
    });
    return await Promise.race([action(), aborted]);
  } finally {
    listener[Symbol.dispose]();
  }
}

export function createNativeAdapter(provider, transport, key, signedIn) {
  const metadata = {};
  const paths = new Map();

  async function mountainProject(url, init) {
    const response = await transport(url, init);
    if (!response.ok) return response;
    const data = await response.json();
    if (Array.isArray(data.hits)) {
      data.hits = data.hits.filter(({ _source: hit }) => hit.title?.trim());
      for (const { _source: hit } of data.hits) {
        if (hit.type === 'Route' && typeof hit.breadcrumbs === 'string') {
          paths.set(hit.url, hit.breadcrumbs.split(' > ').filter(Boolean));
        }
      }
    } else {
      if (data.parent?.id === 0) data.parent = null;
      const count = data.children.length;
      data.children = data.children.filter(child => child.type !== 'Area' || child.title?.trim());
      metadata.skippedUnnamed = count !== data.children.length;
      metadata.parent = data.parent && { id: data.parent.id, name: data.parent.name };
      metadata.ancestors = typeof data.breadcrumbs === 'string' ? data.breadcrumbs.split(' > ').filter(Boolean) : [];
      if (metadata.ancestors.at(-1) === data.title) metadata.ancestors.pop();
    }
    return Response.json(data);
  }

  async function cragRequest(url, init) {
    if (new URL(url).origin !== 'https://www.thecrag.com') throw new Error('Invalid theCrag origin');
    const headers = new Headers(init?.headers);
    if (key) headers.set('X-CData-Key', `key=${key};`);
    const response = await transport(url, { ...init, headers, redirect: 'error' });
    if ([401, 403].includes(response.status)) metadata.denied = true;
    return response;
  }

  const factories = {
    'mountain-project': () => new MountainProjectCatalogueAdapter(mountainProject),
    openbeta: () => new OpenBetaCatalogueAdapter(transport),
    kaya: () => new KayaCatalogueAdapter(transport, async () => null),
    'eight-a': () => new VerticalLifeCatalogueAdapter(transport),
    'thecrag-web': () => signedIn ?? new TheCragCatalogueAdapter({ environment: 'production', request: cragRequest }),
    'thecrag-api': () => new TheCragApiCatalogueAdapter({ environment: 'production', request: cragRequest }),
  };
  const adapter = provider === 'thecrag'
    ? (key ? factories['thecrag-api']() : factories['thecrag-web']())
    : factories[provider]();
  return { adapter, metadata, paths };
}

function listingArea(provider, result, metadata) {
  const { searchArea, candidates, childAreas } = result;
  if (!searchArea.name) return;
  const url = searchArea.context?.url ?? (provider === 'thecrag'
    ? 'https://www.thecrag.com/en/climbing/world/area/' + searchArea.externalId
    : undefined);
  if (!url) return;
  const childAncestors = childAreas?.areas.find(area => area.ancestors.at(-1) === searchArea.name)?.ancestors.slice(0, -1);
  const routePath = candidates[0]?.locations.filter(location => location.scope === 'area' && location.name);
  const routeAncestors = routePath?.at(-1)?.name === searchArea.name ? routePath.slice(0, -1).map(location => location.name) : [];
  return {
    externalId: searchArea.externalId, scope: 'area', name: searchArea.name,
    coordinates: searchArea.coordinates, childAreasCount: searchArea.childAreasCount,
    url, ancestors: metadata.ancestors ?? childAncestors ?? routeAncestors,
  };
}

function uniqueById(items) {
  return [...new Map(items.map(item => [item.externalId, item])).values()];
}

function providerStatus(result, listing) {
  return result.complete && (!listing || result.childAreas?.complete) ? 'live' : 'incomplete';
}

export class ShadowGuides {
  constructor(request, store) {
    this.request = request;
    this.store = store;
    this.inFlight = new Map();
    this.backoff = new Map();
    this.answers = new Map();
  }

  // A guide's own answer to a search. Saved rows cannot stand in for it: they do not show whether
  // the guide returned every namesake, and miss places it filed under another spelling.
  // Copies keep one request from changing what later requests see.
  remember(id, value) {
    this.answers.delete(id);
    if (this.answers.size >= 512) this.answers.delete(this.answers.keys().next().value);
    this.answers.set(id, { time: Date.now(), value: structuredClone(value) });
  }

  recall(id) {
    const answer = this.answers.get(id);
    if (answer && Date.now() - answer.time < answerLifetime) return structuredClone(answer.value);
  }

  sharedLoad(id, action) {
    if (this.inFlight.has(id)) return this.inFlight.get(id);
    const delayed = this.backoff.get(id);
    if (delayed) throw Object.assign(new Error('Provider retry delayed.'), delayed);
    const delayRetry = denied => {
      if (this.backoff.size >= 512) this.backoff.delete(this.backoff.keys().next().value);
      const failure = { denied };
      this.backoff.set(id, failure);
      setTimeout(() => {
        if (this.backoff.get(id) === failure) this.backoff.delete(id);
      }, 5000).unref();
    };
    const flight = action().then(value => {
      if (value.result?.childAreasFailed) delayRetry(Boolean(value.metadata.denied));
      return value;
    }, error => {
      delayRetry(Boolean(error.denied));
      throw error;
    }).finally(() => this.inFlight.delete(id));
    this.inFlight.set(id, flight);
    return flight;
  }

  async native(provider, operation, args, signal, key, signedIn) {
    const transport = (url, init) => this.request(url, { ...init, signal });
    const { adapter, metadata, paths } = createNativeAdapter(provider, transport, key, signedIn);
    try {
      // Give KAYA one event-loop turn to surface completed pages after cancellation.
      const result = await until(signal, () => adapter[operation](...args), provider === 'kaya' && operation === 'getAreaRoutes');
      if (operation === 'search' && paths.size) {
        for (const candidate of result.candidates) {
          const names = paths.get(candidate.url);
          if (names?.length > 1 && candidate.locations.length === 1 && candidate.locations[0].name === names.at(-1)) {
            candidate.locations.unshift(...names.slice(0, -1).map(name =>
              ({ name, scope: 'area', externalId: null, coordinates: null })));
          }
        }
      }
      if (operation === 'getAreaRoutes' && (result.searchArea?.externalId !== args[0] || result.searchArea.scope !== 'area')) {
        throw new Error('Unexpected provider area identity.');
      }
      if (metadata.skippedUnnamed && result.childAreas) result.childAreas.complete = false;
      // KAYA returns its completed pages when a later page is cut off.
      if (provider === 'kaya' && operation === 'getAreaRoutes' && signal.aborted) metadata.truncated = true;
      return { result, metadata };
    } catch (error) {
      if (metadata.denied) throw Object.assign(new Error('Provider denied access.'), { denied: true });
      throw error;
    }
  }

  saveListing(provider, id, { result, metadata }) {
    const { parent, skippedUnnamed, truncated } = metadata;
    return this.store.saveListing(provider, id, result, { parent, skippedUnnamed, truncated }, listingArea(provider, result, metadata));
  }

  async warm(provider, id) {
    const args = [id, { includeChildren: true }];
    const value = await this.native(provider, 'getAreaRoutes', args, AbortSignal.timeout(5000));
    const { result } = value;
    await this.saveListing(provider, id, value);
    if (result.childAreasFailed) throw new Error('Child area lookup failed.');
    return result;
  }

  // `browsing` enables the 5 s per-call timeout so region/browse listings fit within the 12 s request deadline.
  // `reuseAnswers` lets an area search repeat a guide's remembered answer.
  adapters({ key, localOnly, browsing, reuseAnswers, qualifies, refresh, signal, observe, report, signedIn }) {
    const store = this.store;
    return ['mountain-project', 'openbeta', 'kaya', 'eight-a', 'thecrag-web', ...(key ? ['thecrag-api'] : [])].flatMap(adapterId => {
      const provider = adapterId.startsWith('thecrag-') ? 'thecrag' : adapterId;
      const privateRequest = adapterId === 'thecrag-api' || (adapterId === 'thecrag-web' && Boolean(signedIn));
      const listingRequests = new Map();

      async function database(action) {
        try {
          return await action();
        } catch {
          store.reportError();
        }
      }

      const call = async (operation, args) => {
        const start = performance.now();
        const listing = operation === 'getAreaRoutes';
        const kind = operation === 'searchAreas' ? 'area' : 'climb';
        const field = kind === 'area' ? 'areas' : 'candidates';
        const term = operation === 'search' ? args[0].name : args[0];
        let status = 'failed';
        const empty = listing ? {
          searchArea: { externalId: term, scope: 'area', name: null, coordinates: null },
          candidates: [], complete: false,
        } : { [field]: [], complete: false };

        try {
          if (!store || privateRequest) {
            if (localOnly) {
              status = 'miss';
              return empty;
            }
            const upstream = browsing ? AbortSignal.any([signal, AbortSignal.timeout(5000)]) : signal;
            const { result, metadata } = await this.native(adapterId, operation, args, upstream, adapterId === 'thecrag-api' ? key : null, adapterId === 'thecrag-web' ? signedIn : null);
            status = metadata.denied ? 'denied' : providerStatus(result, listing);
            observe(provider, operation, result, metadata, status);
            return result;
          }

          const cached = await database(() => listing ? store.listing(provider, term) : store.search(provider, kind, term));
          const local = listing ? [] : cached ?? [];
          const fresh = local.filter(item => item.fresh);
          const exact = item => item.exact && qualifies(provider, kind, item.payload);
          const hasExact = local.some(exact);
          const freshExact = fresh.some(exact);
          const id = JSON.stringify([provider, operation, term]);
          const reusable = reuseAnswers && operation === 'searchAreas';
          const loadShared = () => this.sharedLoad(id, async () => {
            let loadArgs = args;
            if (listing && provider === 'mountain-project') {
              const trusted = await database(() => store.area(provider, term));
              // Only counts recorded from the provider can affect a shared listing.
              loadArgs = [term, { ...args[1], expectedChildAreasCount: trusted?.childAreasCount ?? undefined }];
            }
            const value = await this.native(adapterId, operation, loadArgs, AbortSignal.timeout(browsing ? 5000 : 12000));
            // OpenBeta reports a query error as an empty, incomplete answer.
            const answered = reusable && !value.metadata.denied && (value.result.complete || value.result.areas.length);
            if (answered) this.remember(id, value);
            await database(() => listing
              ? this.saveListing(provider, term, value)
              : store.saveSearch(provider, kind, value.result[field]));
            return value;
          });

          if (localOnly || (!refresh && (listing ? cached : hasExact))) {
            const stale = listing ? cached?.stale : local.length > 0 && (hasExact ? !freshExact : !fresh.length);
            if (stale && !localOnly) void Promise.resolve().then(loadShared).catch(() => {});
            status = stale ? 'stale' : cached && (listing || local.length) ? 'local' : 'miss';
            if (cached && listing) {
              observe(provider, operation, cached.result, cached.metadata, status);
              return cached.result;
            }
            if (stale) observe(provider, operation, null, {}, status);
            const items = (localOnly || stale ? local : fresh).map(item => item.payload);
            return listing ? empty : { [field]: items, complete: false };
          }

          try {
            const remembered = reusable && !refresh && this.recall(id);
            const { result, metadata } = remembered || await until(signal, loadShared);
            status = remembered ? 'local' : metadata.denied ? 'denied' : providerStatus(result, listing);
            observe(provider, operation, result, metadata, status);
            if (listing || !fresh.length) return result;
            const items = uniqueById([...fresh.map(item => item.payload), ...result[field]]);
            return { [field]: items, complete: result.complete && items.length === result[field].length };
          } catch (error) {
            if (error.denied) status = 'denied';
            if (signal.aborted || !(listing ? cached : local.length)) throw error;
            if (!error.denied) status = 'stale';
            if (listing) {
              observe(provider, operation, cached.result, cached.metadata, 'stale');
              return cached.result;
            }
            observe(provider, operation, null, {}, 'stale');
            return { [field]: local.map(item => item.payload), complete: false };
          }
        } catch (error) {
          if (error.denied) status = 'denied';
          throw error;
        } finally {
          if (status === 'denied') observe(provider, operation, null, {}, status);
          report({ providerId: provider, adapterId, operation, status, durationMs: Math.round(performance.now() - start) });
        }
      };

      const adapter = { providerId: provider, adapterId: adapterId === provider ? undefined : adapterId, search: (...args) => call('search', args) };
      if (areaProviders.includes(provider)) {
        adapter.searchAreas = (...args) => call('searchAreas', args);
        adapter.getAreaRoutes = async (id, options) => {
          if (privateRequest) return call('getAreaRoutes', [id, options]);
          if (!listingRequests.has(id)) listingRequests.set(id, call('getAreaRoutes', [id, options]));
          const result = await listingRequests.get(id);
          const expected = options?.expectedChildAreasCount;
          const children = result.childAreas;
          // A conflicting link only downgrades coverage for this caller.
          if (provider === 'mountain-project' && expected !== undefined && children?.complete &&
              expected !== children.areas.length) {
            return { ...result, childAreas: { ...children, complete: false } };
          }
          return result;
        };
      }
      return [adapter];
    });
  }
}
