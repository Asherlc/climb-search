# Climb Search

Look up outdoor routes and boulders on OpenBeta, Mountain Project, KAYA, 8a.nu and theCrag. The Node server uses the read-only adapters from `@dofek/climbing-catalogue`. No database or sign-in is required.

## Run locally

Use Node.js 24.2 or later within majors 24–26 and npm.

```sh
npm ci
npm start
```

Open http://127.0.0.1:3000. Try **Midnight Lightning** in **Yosemite** and narrow to **Big Columbia Boulder**. To find places, leave the climb name blank. Run `npm test` for offline tests with simulated provider responses.

The lockfile pins the published npm release of `@dofek/climbing-catalogue` at 0.1.10.

## Shadow database

Set `DATABASE_URL` to a PostgreSQL connection URL to enable the shadow store. Locally, put it in the ignored `.env` file. On Render, set it as a secret environment variable on the web service. Use a database role that can connect and create tables and indexes in the database’s `public` schema. The app creates the schema objects idempotently and enables `pg_trgm` in `public`. If your service role cannot install extensions, have a database administrator run `CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public` first. With no `DATABASE_URL`, searches and browse use the guides directly. Database outages fall back to guide lookups and log a rate-limited database warning.

The store records individual anonymous climbs and areas by guide and native ID. A browse listing holds membership and coverage for that native area. A grade or name learned from another lookup is reflected when the listing is next reconstructed. Search terms, response bodies, search coverage and empty search results are never stored. An application-key request bypasses the shadow path for theCrag, while the other public guides retain their normal cache behavior.

A guide can answer from a fresh exact match that satisfies the filters. Each other guide can discover more results. Partial terms and filter misses use guide discovery alongside local name matches. The catalogue still groups matches and applies location filters. Local exact matches carry incomplete discovery coverage. To explicitly check for additional namesakes or new entries, add `refresh=1` to the `/search` or `/browse` request.

Climbs are fresh for 24 hours, areas for 30 days, and listings for 7 days. Confirmed empty listings expire after 1 hour. An expired exact match or listing can serve older data while refreshing in the background. Climb names older than 7 days and area names older than 90 days are excluded from local name search. On a provider error, the prior listing remains available. Partial refreshes only remove membership where the guide confirms coverage. Concurrent identical anonymous lookups share a request within one process, and failed lookups back off for 5 seconds.

The browser requests a provider-free preview in parallel and replaces it when the combined response arrives. Expand **Guide status** or **Partial results** to see incomplete coverage and older results. The search and browse JSON includes `providerStatuses` with each guide operation’s status and elapsed time. The store accumulates observed entities and membership over time. There is no scheduled crawl or automatic row eviction.

### Warm popular areas

Set `POPULAR_AREA_IDS` to up to 50 comma-separated area IDs or `provider:id` pairs, then run `npm run warm`. Bare IDs are Mountain Project IDs. Supported prefixes are `mountain-project`, `openbeta`, `kaya`, `eight-a`, and `thecrag`. 8a.nu IDs use the library's `area:<id>:<country-slug>:<area-slug>` or `crag:<id>:<category>:<country-slug>:<crag-slug>` format. The command requires `DATABASE_URL`, refreshes each listed area once using its anonymous guide, and waits for database writes. It reports incomplete listings and exits with an error if a lookup or write fails. It requests only the configured listings, including their direct children.

### Verify with PostgreSQL

Run `npm test` for the offline suite. Set `TEST_DATABASE_URL` to a dedicated PostgreSQL test database to also run the shadow integration tests. They create and drop isolated schemas and simulate all guide requests. Use a test role that can create schemas and install `pg_trgm` in `public`. The suite reads only `TEST_DATABASE_URL` for database access.

## theCrag access

The app does not offer username/password sign-in. By default it uses the anonymous website adapter, which theCrag may deny. Entering an approved [application key](https://www.thecrag.com/en/article/api) selects the application API for that request. [Personal logbook keys](https://www.thecrag.com/article/logbookreadapi) only read your ascents. The upgraded catalogue package also provides a website sign-in API, but the app does not use it.

Use the key field only on trusted localhost or HTTPS deployments. The browser sends the key to this server in a request header. The server passes it only to theCrag application API. Responses use `Cache-Control: no-store`. The app does not store keys. Clear the field or leave the page to remove the key. Keep request headers out of proxy logs.

## Host on Render

Connect the repository to a new [Render Web Service](https://render.com/docs/web-services). Select Node, the **Free** instance, build command `npm ci`, start command `npm start`, and health check path `/`. Render reads the Node range from package.json and supplies `PORT`. Setting `PORT` binds the server to `0.0.0.0` instead of loopback.

[Free services](https://render.com/docs/free) sleep after 15 minutes of inactivity. The next visit may take about a minute to wake the site. Check workspace usage limits before sharing it.

## Interpreting results

- Region and local area filters match labels anywhere in the location path. Both must match when supplied. Missing location labels can hide results. 8a.nu supports climb search and area browsing.
- The homepage starts with a [Mountain Project](https://www.mountainproject.com/route-guide) snapshot in `directory.json`. Selecting a region asks the shared catalogue for matching areas, then loads their direct subareas and climbs together. Links carry each source's native ID. The server normalizes Mountain Project's empty parent and skips unnamed areas before passing the response to the adapter.
- A browse view also includes a single unambiguous same-name listing from another guide within 1 km of the selected pin. These nearby guides are labeled. The catalogue decides whether to group each child or climb. Conflicting records stay separate and each source retains its grade and link.
- KAYA loads climbs and subareas in pages of 25. If a lookup fails, results from other guides remain available.
- Providers can restrict requests, change formats or return partial lists. Public requests have a 12-second overall deadline and individual browse requests time out after 5 seconds. Expand **Partial results** or **Guide status** beside the result count for details.
- Even an exact name can refer to different climbs. Confidence comes from the catalogue. Verify grades, location and access at the linked source.
