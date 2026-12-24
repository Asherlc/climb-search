import { ShadowStore } from './shadow-store.js';
import { ShadowGuides, areaProviders, validAreaId } from './shadow-guides.js';

export async function warmAreas(guides, configuredIds, report = console.log) {
  const keys = (configuredIds ?? '').split(',').map(value => value.trim()).filter(Boolean)
    .map(value => value.includes(':') ? value : 'mountain-project:' + value);
  const entries = [...new Set(keys)].map(value => {
    const separator = value.indexOf(':');
    return [value.slice(0, separator), value.slice(separator + 1)];
  });
  if (!entries.length || entries.length > 50 || entries.some(([provider, id]) =>
    !areaProviders.includes(provider) || !validAreaId(provider, id))) {
    throw new Error('Set POPULAR_AREA_IDS to 1–50 native area IDs or provider:id pairs.');
  }

  let failed = false;
  for (const [provider, id] of entries) {
    const label = provider + ':' + id;
    try {
      const result = await guides.warm(provider, id);
      report(label + ' saved ' + result.candidates.length + ' climbs and ' +
        (result.childAreas?.areas.length ?? 0) + ' child areas' +
        (result.complete && result.childAreas?.complete ? '.' : ' (incomplete).'));
    } catch {
      failed = true;
      report(label + ' could not be fully refreshed.');
    }
  }
  if (failed) throw new Error('One or more configured areas failed to warm.');
}

if (import.meta.main) {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required for warmup.');
  const store = new ShadowStore(process.env.DATABASE_URL);
  try {
    await store.init();
    await warmAreas(new ShadowGuides(fetch, store), process.env.POPULAR_AREA_IDS);
  } catch (error) {
    console.error('Warmup failed. Verify database access, provider availability and POPULAR_AREA_IDS.');
    process.exitCode = 1;
  } finally {
    await store.close();
  }
}
