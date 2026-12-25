import { Pool } from 'pg';
import { normalizeCatalogueName } from '@dofek/climbing-catalogue/matching';

const schema = `
CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;
CREATE TABLE IF NOT EXISTS shadow_entities (
  provider text NOT NULL, kind text NOT NULL, native_id text NOT NULL, name text NOT NULL,
  payload jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, kind, native_id)
);
CREATE INDEX IF NOT EXISTS shadow_entity_name_trgm ON shadow_entities USING gin (name public.gin_trgm_ops);
CREATE TABLE IF NOT EXISTS shadow_listings (
  provider text NOT NULL, area_id text NOT NULL, entity_kind text NOT NULL, entity_id text NOT NULL,
  PRIMARY KEY (provider, area_id, entity_kind, entity_id)
);
CREATE TABLE IF NOT EXISTS shadow_listing_state (
  provider text NOT NULL, area_id text NOT NULL, checked_at timestamptz NOT NULL,
  complete boolean NOT NULL, PRIMARY KEY (provider, area_id)
);
ALTER TABLE shadow_listing_state ADD COLUMN IF NOT EXISTS context jsonb;
CREATE TABLE IF NOT EXISTS shadow_details (
  provider text NOT NULL, kind text NOT NULL, native_id text NOT NULL,
  payload jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, kind, native_id)
);
`;

const day = 24 * 60 * 60 * 1000;

async function upsert(client, provider, rows) {
  if (!rows.length) return;
  const unique = new Map(rows.map(row => [row.kind + ':' + row.id, row]));
  await client.query(`
    INSERT INTO shadow_entities (provider, kind, native_id, name, payload)
    SELECT $1, kind, id, name, payload
    FROM jsonb_to_recordset($2::jsonb) AS entry(kind text, id text, name text, payload jsonb)
    ORDER BY kind, id
    ON CONFLICT (provider, kind, native_id) DO UPDATE SET
      name = excluded.name, updated_at = now(),
      payload = CASE WHEN excluded.kind = 'area' THEN
        excluded.payload || jsonb_build_object(
          'ancestors', coalesce(nullif(excluded.payload->'ancestors', '[]'::jsonb),
            nullif(shadow_entities.payload->'ancestors', 'null'::jsonb), '[]'::jsonb),
          'coordinates', coalesce(nullif(excluded.payload->'coordinates', 'null'::jsonb),
            shadow_entities.payload->'coordinates', 'null'::jsonb)
        )
        || jsonb_strip_nulls(jsonb_build_object(
          'childAreasCount', coalesce(nullif(excluded.payload->'childAreasCount', 'null'::jsonb),
            shadow_entities.payload->'childAreasCount'),
          'regionKind', coalesce(excluded.payload->'regionKind', shadow_entities.payload->'regionKind')
        ))
      ELSE excluded.payload END
  `, [provider, JSON.stringify([...unique.values()])]);
}

function entity(kind, payload) {
  return { kind, id: payload.externalId, name: normalizeCatalogueName(payload.name ?? ''), payload };
}

export class ShadowStore {
  constructor(url, { schema: namespace = 'public' } = {}) {
    if (!/^[a-z_][a-z0-9_]*$/.test(namespace)) throw new Error('Invalid shadow database schema.');
    this.pool = new Pool({
      connectionString: url,
      max: 8,
      connectionTimeoutMillis: 1000,
      statement_timeout: 1000,
      query_timeout: 1500,
      options: '-c search_path=' + namespace,
    });
    this.pool.on('error', () => this.reportError());
  }

  reportError() {
    if (Date.now() < (this.lastError ?? 0) + 30_000) return;
    this.lastError = Date.now();
    console.warn('Shadow database operation failed.');
  }

  async transaction(action) {
    const client = await this.pool.connect();
    let failed = false;
    try {
      await client.query('BEGIN');
      const value = await action(client);
      await client.query('COMMIT');
      return value;
    } catch (error) {
      failed = true;
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release(failed);
    }
  }

  init() {
    if (!this.ready) {
      this.ready = this.transaction(async client => {
        await client.query('SELECT pg_advisory_xact_lock(619440152)');
        await client.query(schema);
      }).catch(error => {
        setTimeout(() => { this.ready = undefined; }, 5000).unref();
        throw error;
      });
    }
    return this.ready;
  }

  async search(provider, kind, name) {
    const term = normalizeCatalogueName(name);
    if (!term) return [];
    await this.init();
    const { rows } = await this.pool.query(`
      SELECT payload, name = $3 AS exact,
        updated_at > now() - $4::bigint * interval '1 millisecond' AS fresh
      FROM shadow_entities
      WHERE provider = $1 AND kind = $2
        AND (name LIKE '%' || $3 || '%' OR ($2 = 'climb' AND name OPERATOR(public.%) $3))
        AND updated_at > now() - $5::int * interval '1 day'
      ORDER BY exact DESC, (name LIKE '%' || $3 || '%') DESC,
        public.similarity(name, $3) DESC, fresh DESC, native_id LIMIT 250
    `, [provider, kind, term, kind === 'climb' ? day : 30 * day, kind === 'climb' ? 7 : 90]);
    return rows;
  }

  async area(provider, id) {
    await this.init();
    const { rows: [row] } = await this.pool.query(`
      SELECT payload FROM shadow_entities WHERE provider = $1 AND kind = 'area' AND native_id = $2
    `, [provider, id]);
    return row?.payload;
  }

  async saveSearch(provider, kind, items) {
    if (!items.length) return;
    await this.init();
    await upsert(this.pool, provider, items.map(item => entity(kind, item)));
  }

  async listing(provider, id) {
    await this.init();
    const { rows: [state] } = await this.pool.query(`
      SELECT s.complete, s.context, anchor.payload AS area,
        coalesce(items.climbs, '[]') AS climbs, coalesce(items.areas, '[]') AS areas,
        extract(epoch FROM now() - s.checked_at) * 1000 AS age
      FROM shadow_listing_state s
      LEFT JOIN shadow_entities anchor
        ON (anchor.provider, anchor.kind, anchor.native_id) = (s.provider, 'area', s.area_id)
      LEFT JOIN LATERAL (
        SELECT jsonb_agg(e.payload ORDER BY e.native_id) FILTER (WHERE e.kind = 'climb') AS climbs,
          jsonb_agg(e.payload ORDER BY e.native_id) FILTER (WHERE e.kind = 'area') AS areas
        FROM shadow_listings m
        JOIN shadow_entities e
          ON (e.provider, e.kind, e.native_id) = (m.provider, m.entity_kind, m.entity_id)
        WHERE m.provider = s.provider AND m.area_id = s.area_id
      ) items ON true
      WHERE s.provider = $1 AND s.area_id = $2 AND s.context IS NOT NULL
    `, [provider, id]);
    if (!state) return;
    const { searchArea, childrenComplete, childrenFailed, metadata } = state.context;
    const empty = !state.areas.length && !state.climbs.length;
    return {
      result: {
        searchArea: state.area ? { ...searchArea, name: state.area.name, coordinates: state.area.coordinates } : searchArea,
        candidates: state.climbs,
        complete: state.complete,
        ...(childrenComplete !== null || state.areas.length
          ? { childAreas: { areas: state.areas, complete: childrenComplete === true } } : {}),
        ...(childrenFailed && !state.areas.length ? { childAreasFailed: true } : {}),
      },
      metadata,
      stale: childrenFailed || state.age >= (empty && state.complete && childrenComplete ? day / 24 : 7 * day),
    };
  }

  async saveListing(provider, id, result, metadata, area) {
    await this.init();
    const members = [
      ...result.candidates.map(item => entity('climb', item)),
      ...(result.childAreas?.areas ?? []).map(item => entity('area', item)),
    ];
    const childrenComplete = result.childAreas ? result.childAreas.complete : null;
    const context = {
      searchArea: result.searchArea, childrenComplete, childrenFailed: Boolean(result.childAreasFailed), metadata,
    };
    await this.transaction(async client => {
      // Lock this listing before changing its membership, including on first fill.
      const state = await client.query(`
        INSERT INTO shadow_listing_state (provider, area_id, checked_at, complete, context)
        SELECT $1, $2, now(), $3, $4 WHERE $5::boolean OR EXISTS (
          SELECT FROM shadow_listing_state WHERE provider = $1 AND area_id = $2
        )
        ON CONFLICT (provider, area_id) DO UPDATE SET
          checked_at = now(), complete = excluded.complete, context = excluded.context
      `, [provider, id, result.complete, context, members.length > 0 || (result.complete && childrenComplete)]);
      await upsert(client, provider, [...members, ...(area ? [entity('area', area)] : [])]);
      if (!state.rowCount) return;

      // A partial provider response cannot authoritatively remove known members.
      await client.query(`
        DELETE FROM shadow_listings WHERE provider = $1 AND area_id = $2
          AND ((entity_kind = 'climb' AND $3) OR (entity_kind = 'area' AND $4))
      `, [provider, id, result.complete, childrenComplete === true]);
      if (members.length) {
        await client.query(`
          INSERT INTO shadow_listings (provider, area_id, entity_kind, entity_id)
          SELECT $1, $2, kind, id FROM jsonb_to_recordset($3::jsonb) AS member(kind text, id text)
          ON CONFLICT DO NOTHING
        `, [provider, id, JSON.stringify(members.map(({ kind, id }) => ({ kind, id })))]);
      } else if (!result.complete || !childrenComplete) {
        await client.query(`
          DELETE FROM shadow_listing_state WHERE provider = $1 AND area_id = $2
            AND NOT EXISTS (SELECT FROM shadow_listings WHERE provider = $1 AND area_id = $2)
        `, [provider, id]);
      }
    });
  }

  async detail(provider, kind, id) {
    await this.init();
    const { rows: [row] } = await this.pool.query(`
      SELECT payload, updated_at > now() - interval '1 day' AS fresh
      FROM shadow_details WHERE provider = $1 AND kind = $2 AND native_id = $3
    `, [provider, kind, id]);
    return row;
  }

  async saveDetail(provider, kind, id, payload) {
    if (!payload) return;
    await this.init();
    await this.pool.query(`
      INSERT INTO shadow_details (provider, kind, native_id, payload) VALUES ($1,$2,$3,$4)
      ON CONFLICT (provider,kind,native_id) DO UPDATE SET payload=excluded.payload, updated_at=now()
    `, [provider, kind, id, payload]);
  }

  close() {
    return this.pool.end();
  }
}
