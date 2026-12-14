# DuckDuckGo Search

An optional, standard CFOS Gatekeeper for public DuckDuckGo HTML search. It runs directly in a Worker and requires no API key, Workers AI binding or OpenClaw service. It is experimental: DuckDuckGo can return verification pages or change its HTML at any time.

Install the `duckduckgo` connector, then opt into it in Workshop's Connectors page. Its auto-provisioned account provides `DUCKDUCKGO_SEARCH` to regular agent chats. A gadget can explicitly bind the connection as `SEARCH`:

```js
const results = await env.SEARCH.search("passive house ventilation", {
  count: 5,
  region: "us-en",
  safeSearch: "moderate",
});
// [{ title, url, description? }]
```

Only the query is required. Search snippets are discovery material, not page bodies. This connector does not repair the deployment's separate `webFetch` conversion capability.

The [design record](../../plans/duckduckgo-gatekeeper.md) contains the approved interface and acceptance plan. The core returns only public results, records each query as an observation with explicit `subresources: []`, and admits collaborators without introducing private-data access. It does not auto-enable itself or change existing Web Search bindings.

Every account has a separate durable cache (five minutes, at most 64 entries), at most two provider requests in flight, and at most 30 uncached requests per minute. Failed provider requests count toward that limit and are not cached. Repeated reads from cache still create separate observations. Revocation clears cached results and rejects old capabilities, including results arriving after revocation.

The transport pins the endpoint, allows only same-origin search-path redirects, sets an honest CFOS User-Agent, and bounds the whole request to 20 seconds and the response to 1 MiB. HTML is parsed with Workers HTMLRewriter, entities decoded with `entities`, URLs validated and deduplicated. Explicit no-results pages return `[]`; challenges, HTTP failures and unrecognized pages throw distinct messages. No provider-response bodies are included in errors.

This implementation uses OpenClaw's documented request shape as a reference, including `q`, `kl` and `kp`; it does not import OpenClaw or copy its Node/SDK implementation. See [OpenClaw's provider documentation](https://docs.openclaw.ai/tools/duckduckgo-search). The Worker lifecycle follows CFOS's native Web Search connector; account caching and revocation follow the account-scoped capability model.

## Checks

- `pnpm --filter @gadgets/gatekeeper-duckduckgo test:run`: offline Workers tests, including parser, refusal, caching, isolation, limits and revocation.
- `pnpm --filter @gadgets/gatekeeper-duckduckgo build`: type check.
- `pnpm --filter @gadgets/gatekeeper-duckduckgo test:live`: explicit opt-in live provider tests; never part of the normal suite. Sends three non-code queries and fails if any does not yield results.

On 2026-11-22, live Workers acceptance returned results for one query and verification-challenge failures for two. Error reporting worked, but provider availability did not pass the three-query gate. A subsequent OpenClaw comparison and a single Workers rerun both returned results for one previously challenged query. The initial three-query gate still failed; the cause of the transient difference is not established. No Cloudflare-hosted egress acceptance has run. Do not claim production search reliability or completed Research Gadget acceptance from the fixture suite.

A fresh 2026-11-28 local Workers run again returned results for one of three queries and verification-challenge/refusal errors for two. This confirms that provider reliability remains unaccepted; successful research must report individual search failures and must not hide them as empty results.
