import { afterEach, describe, expect, it, vi } from "vitest";
import { env, RpcStub, RpcTarget } from "cloudflare:workers";
import { createExecutionContext, runInDurableObject } from "cloudflare:test";
import type { ObservationDescription } from "@gadgets/workshop-shared/gatekeeper";
import { fetchSearch, normalizeSearch, parseResults } from "../src/search.js";
import { DuckDuckGoSearchSessionImpl } from "../src/worker.js";

const item = (url: string, title: string) =>
  `<a class='result__a' href='${url}'>${title}</a><div class='result__snippet'>${title} snippet</div>`;
const html = `<html><div class="result"><a href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Farticle%3Fa%3D1%26b%3D2" class="result__a">Heat <b>recovery</b> &amp; &#x1F30D;</a><a class="result__snippet">Fresh air &lt; 5 &#176;C.</a></div></html>`;
const response = (body = html) =>
  new Response(body, {
    headers: { "content-type": "text/html; charset=utf-8" },
  });
afterEach(() => vi.restoreAllMocks());

it("parses real-style result blocks, entities, nested emphasis and redirect URLs", async () => {
  expect(await parseResults(html, 5)).toEqual([
    {
      title: "Heat recovery & 🌍",
      url: "https://example.org/article?a=1&b=2",
      description: "Fresh air < 5 °C.",
    },
  ]);
});
it("deduplicates destinations, rejects non-web links and enforces result bounds", async () => {
  const body =
    item("javascript:alert(1)", "bad") +
    item("https://example.org/a", "A") +
    item("https://example.org/a", "duplicate") +
    item("https://example.org/b", "B");
  expect(await parseResults(body, 1)).toEqual([
    { url: "https://example.org/a", title: "A", description: "A snippet" },
  ]);
});
it("distinguishes explicit empty results from challenge and changed markup", async () => {
  expect(
    await parseResults('<div class="no-results">No results</div>', 5),
  ).toEqual([]);
  await expect(
    parseResults('<form id="challenge-form"></form>', 5),
  ).rejects.toThrow("challenge");
  await expect(
    parseResults("<html>Unexpected provider page</html>", 5),
  ).rejects.toThrow("unrecognized");
});
it("uses only the pinned endpoint and all effective options", async () => {
  const mock = vi.spyOn(globalThis, "fetch").mockResolvedValue(response());
  await fetchSearch(
    normalizeSearch("heat pumps", {
      region: "DE-DE",
      safeSearch: "strict",
      count: 2,
    }),
  );
  const [url, init] = mock.mock.calls[0];
  expect(String(url)).toBe(
    "https://html.duckduckgo.com/html?q=heat+pumps&kp=1&kl=de-de",
  );
  expect(init?.redirect).toBe("manual");
  expect(init?.signal).toBeInstanceOf(AbortSignal);
  expect(new Headers(init?.headers).get("User-Agent")).toMatch(
    /^cfos-duckduckgo\//,
  );
});
it.each([202, 403, 429, 500])(
  "rejects provider HTTP %i without leaking its body",
  async (status) => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("sensitive query body", { status }),
    );
    await expect(fetchSearch(normalizeSearch("query"))).rejects.not.toThrow(
      "sensitive",
    );
  },
);
it("refuses redirects to another origin, private address or path", async () => {
  for (const target of [
    "https://example.org/",
    "http://127.0.0.1/",
    "https://html.duckduckgo.com/other",
  ]) {
    const mock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(
        new Response(null, { status: 302, headers: { location: target } }),
      );
    await expect(fetchSearch(normalizeSearch("query"))).rejects.toThrow(
      "outside",
    );
    expect(mock).toHaveBeenCalledTimes(1);
    mock.mockRestore();
  }
});
it("bounds redirects and response bytes, and sanitizes transport failures", async () => {
  const mock = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(
      new Response(null, { status: 302, headers: { location: "/html/" } }),
    );
  await expect(fetchSearch(normalizeSearch("query"))).rejects.toThrow(
    "too many redirects",
  );
  expect(mock).toHaveBeenCalledTimes(3);
  mock.mockResolvedValue(response("x".repeat(1_048_577)));
  await expect(fetchSearch(normalizeSearch("query"))).rejects.toThrow(
    "size limit",
  );
  mock.mockRejectedValue(new Error("url with private query"));
  await expect(fetchSearch(normalizeSearch("query"))).rejects.toThrow(
    "failed or timed out",
  );
});
it("validates semantic limits without changing the original query", () => {
  for (const q of [" ", "x".repeat(1025)])
    expect(() => normalizeSearch(q)).toThrow();
  for (const count of [0, 11, 1.5])
    expect(() => normalizeSearch("q", { count })).toThrow();
  expect(() => normalizeSearch("q", { region: "../../secret" })).toThrow();
  expect(normalizeSearch(" q ").query).toBe(" q ");
});

class Queue extends RpcTarget {
  descriptions: ObservationDescription[] = [];
  refused = false;
  async authorizeObservation(description: ObservationDescription) {
    if (this.refused) throw new Error("Observation refused");
    this.descriptions.push(description);
  }
}
function session(accountId = crypto.randomUUID()) {
  const queue = new Queue();
  const store = env.DUCKDUCKGO_STORE.getByName(accountId);
  return {
    queue,
    store,
    session: new DuckDuckGoSearchSessionImpl(store, new RpcStub(queue)),
  };
}
describe("account capability", () => {
  it("audits before fetching, audits cache hits, isolates caches and expires them", async () => {
    const mock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => response());
    const a = session(),
      b = session();
    a.queue.refused = true;
    await expect(a.session.search("query")).rejects.toThrow("refused");
    expect(mock).not.toHaveBeenCalled();
    a.queue.refused = false;
    const first = await a.session.search("query");
    expect(await a.session.search("query")).toEqual(first);
    expect(mock).toHaveBeenCalledTimes(1);
    expect(a.queue.descriptions).toHaveLength(2);
    expect(a.queue.descriptions[0].subresources).toEqual([]);
    await b.session.search("query");
    expect(mock).toHaveBeenCalledTimes(2);
    await runInDurableObject(a.store, (_instance, state) =>
      state.storage.sql.exec("UPDATE cache SET expires=0").toArray(),
    );
    await a.session.search("query");
    expect(mock).toHaveBeenCalledTimes(3);
    a.session[Symbol.dispose]();
    b.session[Symbol.dispose]();
  });
  it("does not cache failures; revocation rejects existing sessions and clears data", async () => {
    const mock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementationOnce(async () =>
        response('<form id="challenge-form"></form>'),
      )
      .mockImplementation(async () => response());
    const a = session();
    await expect(a.session.search("query")).rejects.toThrow("challenge");
    await a.session.search("query");
    expect(mock).toHaveBeenCalledTimes(2);
    await a.store.revoke();
    await expect(a.session.search("query")).rejects.toThrow("revoked");
    const rows = await runInDurableObject(a.store, (_instance, state) =>
      state.storage.sql.exec("SELECT * FROM cache").toArray(),
    );
    expect(rows).toEqual([]);
    a.session[Symbol.dispose]();
  });
  it("persists rate limits and rejects searches beyond the account budget", async () => {
    const mock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => response());
    const a = session();
    await runInDurableObject(a.store, (_instance, state) =>
      state.storage.kv.put("rate", { start: Date.now(), count: 30 }),
    );
    await expect(a.session.search("query")).rejects.toThrow("limit reached");
    expect(mock).not.toHaveBeenCalled();
    a.session[Symbol.dispose]();
  });
});
it("reports no historical requirements and admits observers of public results", async () => {
  const worker = createExecutionContext().exports;
  const gatekeeper = env.DUCKDUCKGO_GATEKEEPER.getByName(crypto.randomUUID());
  const verifier = await worker
    .DuckDuckGoAccount({ props: { accountId: "observer" } })
    .getVerifier();
  expect(await gatekeeper.getHistoricalSubresources()).toEqual([]);
  expect(
    await gatekeeper.verifyObserverAccess([{ id: "observer", verifier }], []),
  ).toEqual({ allowedObserverIds: ["observer"] });
});

it("decodes URL entities and excludes credential-bearing result URLs", async () => {
  const body = `<a class="result__a" href="https://user:password@example.org/">bad</a><a class="result__a" href="https://example.org/?a=1&amp;b=2">A</a>`;
  expect(await parseResults(body, 5)).toEqual([
    { url: "https://example.org/?a=1&b=2", title: "A", description: "" },
  ]);
});
it("limits concurrent provider work and rejects results if revoked during fetch", async () => {
  const mock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 250));
    return response();
  });
  const a = session();
  const first = a.session.search("one"),
    second = a.session.search("two");
  // Attach rejection handlers before revoking so expected RPC failures cannot escape the test.
  const settled = Promise.allSettled([first, second]);
  await vi.waitFor(() => expect(mock).toHaveBeenCalledTimes(2));
  await expect(a.session.search("three")).rejects.toThrow("limit reached");
  await a.store.revoke();
  const outcomes = await settled;
  expect(
    outcomes.every(
      (o) => o.status === "rejected" && String(o.reason).includes("revoked"),
    ),
  ).toBe(true);
  a.session[Symbol.dispose]();
});
