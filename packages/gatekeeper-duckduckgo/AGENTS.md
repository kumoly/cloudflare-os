# DuckDuckGo Search

Read the root instructions and the write-gatekeeper skill. This is an optional, key-free HTML search provider. Keep the approved `search(query, options?)` interface compatible with the Research Gadget's SEARCH binding.

- Pin the search endpoint and redirects. Never accept a caller-selected provider URL or hide challenge/rate-limit failures as empty results.
- Every read, including cache hits, authorizes an observation with explicit `subresources: []`. Results are public. Keep getHistoricalSubresources() read-only and empty, with compatibility observer methods as no-ops.
- Cache and rate-limit by account, not by workspace or module globals. Revocation rejects existing capabilities and late results.
- Never print queries or provider bodies to server logs or errors. Do not implement CAPTCHA bypass or implicit fallback providers.
- Normal tests are offline. test:live intentionally contacts DuckDuckGo and is an opt-in acceptance command.
