# Provider contract checklist — pagination and cursors

Every remote collection endpoint the sync layer touches, with its paging
contract made explicit. No hidden one-page assumptions. When adding an
endpoint, add its row here AND a contract test in `tests/adapter-contract.js`.

| Provider | Endpoint | Paginated? | Cursor type | Page token field | Completion token | Adapter handles |
| --- | --- | --- | --- | --- | --- | --- |
| Google | `calendarList.list` | yes | opaque | `nextPageToken` → `pageToken` | `nextPageToken` absent | yes — duplicate-safe merge, tested (contract:cal-list-paging) |
| Google | `events.list` (incremental sync) | yes | opaque | `nextPageToken` → `pageToken` | `nextSyncToken` on last page | yes — token persisted only after the full round; 410 → full re-pull with dedupe (contract:events-paging) |
| Google | OAuth token client (GIS) | n/a | n/a | n/a | token + `expires_in` | yes (§8) |
| Microsoft | `calendarView/delta` | yes | opaque server state | `@odata.nextLink` (followed verbatim) | `@odata.deltaLink` | yes — initial request carries ONLY the window; nextLink verbatim; deltaLink atomic (contract:ms-delta-paging) |
| Microsoft | `me/calendars` list | yes | skip token | server URL in `@odata.nextLink` | `nextLink` absent | yes — paged with duplicate-safe merge (contract:ms-cal-list-paging) |
| Microsoft | token endpoint | n/a | n/a | n/a | JSON body | yes (§10) — refresh-token rotation |

## Rules encoded in tests

1. A cursor is persisted only after the COMPLETE round (every page) succeeds;
   any page failure keeps the previous cursor (`adapter-contract.js`).
2. Provider-returned `nextLink`/`deltaLink` URLs are followed verbatim — the
   adapter never appends or strips parameters.
3. Initial delta/sync requests send only documented parameters; unsupported
   parameters (e.g. `$select` on delta) must be absent — the test asserts
   their ABSENCE, not the implementation's current behavior (§2).
4. Collections are merged duplicate-safe across pages (keyed by remote id;
   first occurrence wins).
5. Error classification per status: 401/403 → `auth`, 429 → `rate` (+ `Retry-After`),
   5xx → `outage`, 404/410 → `invalid-cursor` / reset, unparseable body → `malformed`.
