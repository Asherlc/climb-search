# Climb Search

Look up outdoor routes and boulders on OpenBeta, Mountain Project, KAYA, 8a.nu and theCrag. The Node server uses the read-only adapters from `@dofek/climbing-catalogue`. No database or sign-in is required.

## Run locally

Use Node.js 24.2 or newer in the 24.x or 26.x major line, and npm.

```sh
npm ci
npm start
```

Open http://127.0.0.1:3000. Try **Midnight Lightning** in **Yosemite** and narrow to **Big Columbia Boulder**. To find places, leave the climb name blank. Run `npm test` for offline tests with simulated provider responses.

The lockfile pins the published npm release of `@dofek/climbing-catalogue` at 0.1.12.

## Shadow database

Set `DATABASE_URL` to a PostgreSQL connection URL to enable the shadow store. Locally, put it in the ignored `.env` file. On Render, set it as a secret environment variable on the web service. Use a database role that can connect and create tables and indexes in the database’s `public` schema. The app creates the schema objects idempotently and enables `pg_trgm` in `public`. If your service role cannot install extensions, have a database administrator run `CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public` first. With no `DATABASE_URL`, searches and browse use the guides directly. Database outages fall back to guide lookups and log a rate-limited database warning.

The store records individual anonymous climbs and areas by guide and native ID. A browse listing holds membership and coverage for that native area. A grade or name learned from another lookup is reflected when the listing is next reconstructed. Search terms, response bodies, search coverage and empty search results are never stored in the database. Signed-in theCrag website requests and keyed API requests bypass the shared cache. Anonymous lookups still use it.

A guide can answer from a fresh exact match that satisfies the filters. Each other guide can discover more results. Partial terms and filter misses use guide discovery alongside local name matches. The catalogue still groups matches and applies location filters. Local exact matches carry unverified discovery coverage. To explicitly check for additional namesakes or new entries, add `refresh=1` to the `/search` or `/browse` request.

Climbs are fresh for 24 hours, areas for 30 days, and listings for 7 days. Confirmed empty listings expire after 1 hour. An expired exact match or listing can serve older data while refreshing in the background. Climb names older than 7 days and area names older than 90 days are excluded from local name search. On a provider error, the prior listing remains available. Partial refreshes only remove membership where the guide confirms coverage. Concurrent identical anonymous lookups share a request within one process, and failed lookups back off for 5 seconds.

The browser requests a provider-free preview in parallel and replaces it when the combined response arrives. Expand **Guide status** or **Partial results** to see unavailable or denied guides and older results. The search and browse JSON includes `providerStatuses` with each guide operation’s status and elapsed time, and its `issues` still carries `incomplete` entries even though the UI hides them. The store accumulates observed entities and membership over time. There is no scheduled crawl or automatic row eviction.

### Source details

Select **Details** beside a guide to open that source’s area or climb. Search, browse, and warming never trigger additional detail requests per row. Area statistics come from the guide’s existing listing. Provisional rows have no detail actions. Closing the dialog or navigating cancels the browser request.

The server runs a fixed in-process query with a new catalogue root for one native source. There is no public GraphQL endpoint. Use `GET /detail` with `source`, `kind` (area or climb), and the original `id`. Include the catalogue `url` for KAYA and for 8a.nu climbs. The server allows five seconds for the result and requests up to five photos, videos and posts each. KAYA uses at most three reads, OpenBeta two, and the other guides one. A photo count or topo ID does not imply image access. Media opens through external links. Check the original source for rights, current conditions and access.

With PostgreSQL, confirmed public fields in `shadow_details` are fresh for one day per provider, kind and native ID. Concurrent reads can share a load. `local=1` only reads stored data (204 on a miss) and `refresh=1` requests a new observation. A partial result shows the available fields without replacing a confirmed record. A failed read returns older data marked stale, or HTTP 502 when unavailable. Without PostgreSQL, each selection reads the guide directly.

All theCrag details bypass storage, previews and shared loads. Website results use the current tab’s local session when available. API results need an approved key. The server selects the API if both credentials are supplied.

### Warm popular areas

Set `POPULAR_AREA_IDS` to up to 50 comma-separated area IDs or `provider:id` pairs, then run `npm run warm`. Bare IDs are Mountain Project IDs. Supported prefixes are `mountain-project`, `openbeta`, `kaya`, `eight-a`, and `thecrag`. 8a.nu IDs use the library's `area:<id>:<country-slug>:<area-slug>` or `crag:<id>:<category>:<country-slug>:<crag-slug>` format. The command requires `DATABASE_URL`, refreshes each listed area once using its anonymous guide, and waits for database writes. It reports incomplete listings and exits with an error if a lookup or write fails. It requests only the configured listings, including their direct children.

### Verify with PostgreSQL

Run `npm test` for the offline suite. Set `TEST_DATABASE_URL` to a dedicated PostgreSQL test database to also run the shadow integration tests. They create and drop isolated schemas and simulate all guide requests. Use a test role that can create schemas and install `pg_trgm` in `public`. The suite reads only `TEST_DATABASE_URL` for database access.

## theCrag access

The website adapter runs anonymously by default. On localhost, **theCrag website sign-in** uses the catalogue’s unofficial `signInToTheCrag` helper. The browser posts your username and password to the local server. The app keeps the session in memory for up to 30 minutes and uses it only in that tab. Select **Disconnect** to end it sooner. The app does not save your password. The provider may deny access.

An approved [application key](https://www.thecrag.com/en/article/api) adds API results alongside the website results. [Personal logbook keys](https://www.thecrag.com/article/logbookreadapi) only read ascents. Use a trusted server over HTTPS or localhost. The server forwards the key only to theCrag’s API. Keep request bodies and credential headers out of logs.

## Host on Render

Connect the repository to a new [Render Web Service](https://render.com/docs/web-services). Select Node, the **Free** instance, build command `npm ci`, start command `npm start`, and health check path `/`. Render reads the Node range from package.json and supplies `PORT`. Setting `PORT` binds the server to `0.0.0.0` instead of loopback.

[Free services](https://render.com/docs/free) sleep after 15 minutes of inactivity. The next visit may take about a minute to wake the site. Check workspace usage limits before sharing it.

## Interpreting results

- A region filter uses the catalogue's `catalogueRegionPlacement`, so "California" does not match "Baja California". Results the guides place elsewhere are left out, and results whose location is unknown come last, marked **Location not confirmed**. The local area filter matches labels anywhere in the location path, so missing labels can hide results. Both must match when supplied. 8a.nu supports climb search and area browsing.
- The homepage's geographic names in `directory.json` are shortcuts only. A region-only search uses `ClimbingCatalogue.searchRegions(region)`: one resolved match opens that region's contents via `getAreaRoutes` (subareas and climbs), and otherwise the matches are offered for you to pick (best first). A lone place that only shares a state or country's name, for example while a guide is down, is offered rather than opened, and unlocated name matches are not shown as inside the region. Because a partial local cache cannot tell a region from its namesakes, saved places can add to a guide's answer to a region-only search but replace it only when the guide fails, and there is no local provisional preview. With PostgreSQL enabled, each guide's successful answer to a region-only search is instead kept in memory for up to 24 hours (at most 512 answers), so a repeat does not ask that guide again. These answers are lost on restart, and `refresh=1` replaces them. Failed or denied lookups and signed-in or keyed theCrag requests are never kept. The names use `countries-list` 3.4.1 (MIT) as a one-time source, with the 50 United States states and useful place names retained from the earlier directory. The list does not define guide coverage.
- Area pages use name paths that start with the continent, such as `/europe/france/fontainebleau` and `/north-america/united-states/california/yosemite-national-park`, ending in a climb page when you pick a climb. Continent and country pages without guide data, like `/europe` or `/north-america/united-states`, list their directory places. A directory place resolves through the same region search to the region with exactly that name. Each deeper segment is resolved from its parent's listing. Links within the app keep each guide's native IDs in browser history; a pasted link without them is resolved one level at a time, which is slow on cold caches and faster with the shadow database. Duplicate sibling names get `-2`, `-3`, and so on. Old `?browse=` links still work.
- A browse view also includes a single unambiguous same-name listing from another guide within 1 km of the selected pin. These nearby guides are labeled. The catalogue decides whether to group each child or climb. Conflicting records stay separate and each source retains its grade and link.
- Native area links state their source and carry every matched native ID, including several from one guide (at most 10 each). Mountain Project links carry the parent's subarea count when available, including zero. With PostgreSQL enabled, shared lookups use counts recorded from the provider. A conflicting count in a link can flag incomplete results for that request without changing the cached listing.
- KAYA loads climbs and subareas in pages of 25. If a later page times out, the app still shows the completed pages and marks KAYA **Later pages timed out** under **Partial results**.
- Providers can restrict requests, change formats or return partial lists. Public requests have a 12-second overall deadline and individual browse or region-only lookups time out after 5 seconds. Expand **Partial results** or **Guide status** beside the result count for details.
- Even an exact name can refer to different climbs. Confidence comes from the catalogue. Verify grades, location and access at the linked source.
