import { decodeHTML } from "entities";
import { buildDescription } from "@gadgets/gatekeeper-kit/action-description";
import type { ObservationDescription } from "@gadgets/workshop-shared/gatekeeper";
import type {
  DuckDuckGoSearchOptions,
  DuckDuckGoSearchResult,
} from "./types.js";

const ENDPOINT = "https://html.duckduckgo.com/html";
const MAX_BODY_BYTES = 1_048_576;
const SAFE_SEARCH = { strict: "1", moderate: "-1", off: "-2" };

/** Effective parameters used both for requests and for cache identity. */
export function normalizeSearch(
  query: string,
  options: DuckDuckGoSearchOptions = {},
) {
  if (!query.trim() || query.length > 1024)
    throw new Error("Search query must be 1 to 1024 characters.");
  const count = options.count ?? 5;
  if (!Number.isInteger(count) || count < 1 || count > 10)
    throw new Error("Search count must be 1 to 10.");
  const region = options.region?.toLowerCase();
  if (region !== undefined && !/^[a-z]{2}-[a-z]{2}$/.test(region))
    throw new Error("Invalid search region.");
  return {
    query,
    options: { count, region, safeSearch: options.safeSearch ?? "moderate" },
  };
}

/** Public-search observations explicitly require no observer subresources. */
export function searchObservation(
  input: ReturnType<typeof normalizeSearch>,
): ObservationDescription & { subresources: string[] } {
  const { description, fields } = buildDescription(
    "Searches public DuckDuckGo HTML results; snippets are not original pages.",
  )
    .inline("Query", input.query)
    .inline("Region", input.options.region ?? "default")
    .inline("Safe Search", input.options.safeSearch)
    .inline("Maximum results", String(input.options.count))
    .finish();
  return { title: "Search DuckDuckGo", description, fields, subresources: [] };
}

function destination(raw: string): string | undefined {
  try {
    let url = new URL(decodeHTML(raw), ENDPOINT);
    if (
      url.hostname === "duckduckgo.com" ||
      url.hostname === "html.duckduckgo.com"
    ) {
      const target = url.searchParams.get("uddg");
      if (target) url = new URL(target);
    }
    if (
      !["https:", "http:"].includes(url.protocol) ||
      url.username ||
      url.password
    )
      return;
    return url.href;
  } catch {
    return;
  }
}

const clean = (text: string, limit: number) =>
  decodeHTML(text).replace(/\s+/g, " ").trim().slice(0, limit);

/** Parses the provider HTML with the Workers parser, without executing page scripts. */
export async function parseResults(
  html: string,
  count: number,
): Promise<DuckDuckGoSearchResult[]> {
  const candidates: { url?: string; title: string; description: string }[] = [];
  let current: (typeof candidates)[number] | undefined;
  let explicitEmpty = false;
  let challenged = false;
  const parser = new HTMLRewriter()
    .on("a.result__a", {
      element(element) {
        current = {
          url: destination(element.getAttribute("href") ?? ""),
          title: "",
          description: "",
        };
        candidates.push(current);
      },
      text(chunk) {
        if (current) current.title += chunk.text;
      },
    })
    .on(".result__snippet", {
      text(chunk) {
        if (current) current.description += chunk.text;
      },
    })
    .on(".no-results", {
      element() {
        explicitEmpty = true;
      },
    })
    .on("#challenge-form, form[name=challenge], .g-recaptcha", {
      element() {
        challenged = true;
      },
    });
  await parser.transform(new Response(html)).text();
  if (
    challenged ||
    (!candidates.length &&
      /are you a human|bot.detection|anomaly\.js/i.test(html))
  ) {
    throw new Error(
      "DuckDuckGo returned a verification challenge; search is unavailable.",
    );
  }
  const seen = new Set<string>();
  const results: DuckDuckGoSearchResult[] = [];
  for (const candidate of candidates) {
    const title = clean(candidate.title, 1000);
    if (!candidate.url || !title || seen.has(candidate.url)) continue;
    seen.add(candidate.url);
    results.push({
      url: candidate.url,
      title,
      description: clean(candidate.description, 8000),
    });
    if (results.length >= count) break;
  }
  if (!results.length && !explicitEmpty)
    throw new Error("DuckDuckGo returned an unrecognized search page.");
  return results;
}

async function readBody(response: Response): Promise<string> {
  if (Number(response.headers.get("content-length")) > MAX_BODY_BYTES) {
    await response.body?.cancel();
    throw new Error("DuckDuckGo response exceeded the size limit.");
  }
  if (!response.body) throw new Error("DuckDuckGo returned an empty response.");
  const reader = response.body.getReader(),
    decoder = new TextDecoder();
  let bytes = 0,
    text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BODY_BYTES) {
        await reader.cancel();
        throw new Error("DuckDuckGo response exceeded the size limit.");
      }
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    reader.releaseLock();
  }
}

/** Fetches only the pinned search endpoint, with a single timeout covering redirects and body. */
export async function fetchSearch(
  input: ReturnType<typeof normalizeSearch>,
): Promise<DuckDuckGoSearchResult[]> {
  const initial = new URL(ENDPOINT);
  initial.searchParams.set("q", input.query);
  initial.searchParams.set("kp", SAFE_SEARCH[input.options.safeSearch]);
  if (input.options.region)
    initial.searchParams.set("kl", input.options.region);
  let url = initial;
  const signal = AbortSignal.timeout(20_000);
  for (let hop = 0; hop < 3; hop++) {
    let response: Response;
    try {
      response = await fetch(url, {
        redirect: "manual",
        signal,
        headers: {
          "User-Agent":
            "cfos-duckduckgo/1.0 (+https://github.com/kumoly/cloudflare-os)",
          Accept: "text/html",
        },
      });
    } catch {
      throw new Error("DuckDuckGo request failed or timed out.");
    }
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      await response.body?.cancel();
      if (!location)
        throw new Error("DuckDuckGo returned an invalid redirect.");
      const next = new URL(location, url);
      if (
        next.origin !== initial.origin ||
        !["/html", "/html/"].includes(next.pathname) ||
        next.username ||
        next.password
      ) {
        throw new Error("DuckDuckGo redirected outside the search endpoint.");
      }
      url = next;
      continue;
    }
    if (response.status !== 200) {
      await response.body?.cancel();
      if (response.status === 202 || response.status === 403)
        throw new Error(
          "DuckDuckGo returned a verification challenge or refused search.",
        );
      if (response.status === 429)
        throw new Error("DuckDuckGo rate limited search; try again later.");
      throw new Error(`DuckDuckGo search failed with HTTP ${response.status}.`);
    }
    if (
      !response.headers.get("content-type")?.toLowerCase().includes("text/html")
    ) {
      await response.body?.cancel();
      throw new Error("DuckDuckGo returned a non-HTML response.");
    }
    let html: string;
    try {
      html = await readBody(response);
    } catch (error) {
      // Transport causes can include query URLs, so the public timeout intentionally omits them.
      // eslint-disable-next-line preserve-caught-error
      if (signal.aborted) throw new Error("DuckDuckGo response timed out.");
      throw error;
    }
    return parseResults(html, input.options.count);
  }
  throw new Error("DuckDuckGo returned too many redirects.");
}
