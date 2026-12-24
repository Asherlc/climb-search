import { execute, parse } from 'graphql';
import { catalogueSchema, createCatalogueRoot } from '@dofek/climbing-catalogue/graphql';
import { areaProviders, createNativeAdapter, until, validAreaId } from './shadow-guides.js';
import { MountainProjectCatalogueAdapter } from '@dofek/climbing-catalogue/mountain-project';

const common = `
  provider id name url rating photoCount description access
  sources { providerId externalId sourceLabel url }
  sections { sourceKey label text inheritedFrom publisherId copyrightId credit }
  photos(first: 5) { id url credit targets { id type } }
  videos(first: 5) { id url thumbnailUrl }
  comments(first: 5) { sourceUrl postId text caption photoUrl videoUrl }
  topos { id width height }
`;
const documents = {
  area: parse(`query Area($provider: Provider!, $id: ID!, $url: String) {
    area(provider: $provider, id: $id, url: $url) { ${common} }
  }`),
  climb: parse(`query Climb($provider: Provider!, $id: ID!, $url: String) {
    climb(provider: $provider, id: $id, url: $url) { ${common} grade protection firstAscent }
  }`),
};

export function detailTarget(params) {
  const source = params.get('source');
  const kind = params.get('kind');
  const id = params.get('id');
  if (!areaProviders.includes(source) || !['area', 'climb'].includes(kind)) return;
  const validId = source === 'eight-a' && kind === 'climb'
    ? /^[1-9]\d{0,14}$/.test(id)
    : validAreaId(source, id);
  if (!validId) return;
  // Only these adapters need a slug. They validate the native path and returned identity.
  const needsUrl = source === 'kaya' || (source === 'eight-a' && kind === 'climb');
  const url = needsUrl ? URL.parse(params.get('url')) : null;
  if (needsUrl && (!url || url.username || url.password || url.search || url.hash || url.href.length > 2048 ||
      url.origin !== (source === 'kaya' ? 'https://kaya-app.kayaclimb.com' : 'https://www.8a.nu'))) return;
  if (source === 'kaya' && !(kind === 'area' ? /^\/location\/[^/]+$/ : /^\/climb\/[^/]+$/).test(url.pathname)) return;
  return { source, kind, id, url: url?.href };
}

export async function readDetail(guides, { source, kind, id, url }, { signal, key, signedIn, localOnly, refresh }) {
  // theCrag text and topos can be permissioned, even when the native ID is public.
  const store = source === 'thecrag' ? undefined : guides.store;
  const cached = await store?.detail(source, kind, id).catch(() => store.reportError());
  if (localOnly || (cached?.fresh && !refresh)) {
    return cached && { detail: cached.payload, status: cached.fresh ? 'local' : 'stale' };
  }

  async function load() {
    const deadline = AbortSignal.timeout(5000);
    const upstream = store ? deadline : AbortSignal.any([deadline, signal]);
    const transport = (input, init) => until(upstream, () =>
      guides.request(input, { ...init, redirect: 'error', signal: upstream }));
    const adapter = source === 'mountain-project'
      ? new MountainProjectCatalogueAdapter(transport)
      : createNativeAdapter(source, transport, source === 'thecrag' ? key : null, signedIn).adapter;
    const { data, errors } = await until(upstream, () => execute({
      schema: catalogueSchema, document: documents[kind], rootValue: createCatalogueRoot([adapter]),
      variableValues: { provider: source.toUpperCase().replaceAll('-', '_'), id, url },
    }), true);
    const detail = data?.[kind];
    // Provider and ID alone are echoed even when every remote field failed.
    if (!detail?.url && !detail?.photos?.length && !detail?.videos?.length && !detail?.comments?.length) {
      if (errors?.length) throw new Error('Guide detail unavailable.');
      return { detail: null, status: 'empty' };
    }
    if (errors?.length) return { detail, status: 'partial' };
    await store?.saveDetail(source, kind, id, detail).catch(() => store.reportError());
    return { detail, status: 'live' };
  }

  try {
    if (!store) return await load();
    return await until(signal, () => guides.sharedLoad(JSON.stringify(['detail', source, kind, id, url]), load));
  } catch (error) {
    if (!cached) throw error;
    return { detail: cached.payload, status: 'stale' };
  }
}
