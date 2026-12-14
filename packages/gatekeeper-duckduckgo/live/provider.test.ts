import { expect, it } from "vitest";
import { fetchSearch, normalizeSearch } from "../src/search.js";

for (const query of [
  "passive house ventilation heat recovery",
  "heat pump condenser dryer energy comparison",
  "retrieval practice spaced learning study",
]) {
  it(`reads real DuckDuckGo results: ${query}`, async () => {
    const start = Date.now();
    const results = await fetchSearch(normalizeSearch(query, { count: 3 }));
    console.log(
      JSON.stringify({ query, milliseconds: Date.now() - start, results }),
    );
    expect(results.length).toBeGreaterThan(0);
    expect(results.every((r) => r.title && /^https?:\/\//.test(r.url))).toBe(
      true,
    );
  });
}
