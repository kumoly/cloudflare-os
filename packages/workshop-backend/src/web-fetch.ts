// Built-in WebFetch capability for the agent.
//
// Provides an HTTP GET against public HTTPS URLs, sent through a FetchLoopback (see
// fetch-loopback.ts), which applies the workspace's fetch policy to every hop: in a workspace that
// has observed restricted data, only the hosts an admin trusts are reachable. There is
// intentionally no support for POST/PUT/DELETE/PATCH or for forwarding credentials.
//
// Document-to-Markdown conversion is delegated to Cloudflare Workers AI's
// `env.WORKERS_AI.toMarkdown()` utility, which handles HTML, PDF, DOCX, XLSX/XLS, ODT/ODS,
// CSV, XML, and Apple Numbers documents. Image conversion is intentionally NOT exposed here
// because it uses paid Workers AI models. Plain-text, JSON, and other unknown content types
// pass through unconverted. Without Workers AI, HTML uses the local reader; other supported
// documents fail explicitly rather than returning binary content as text.
//
// SSRF protection: relies on workerd's post-DNS-lookup IP address filtering. The
// `global_fetch_strictly_public` compatibility flag (set in wrangler.jsonc) restricts
// `fetch()` to public IP addresses; reserved ranges (loopback, RFC1918, link-local,
// cloud-metadata, etc.) are rejected by the runtime, *after* the hostname has been
// resolved. This is the only correct place to enforce such restrictions, since a symbolic
// hostname can resolve to anything. `wrangler dev` reconfigures its global outbound to
// permit fetching from any address (so localhost services stay reachable), so the flag
// only takes effect in production -- an acceptable tradeoff for dev.

import type { AiGatewayConfig } from "./ai-gateway";
import { htmlToReadableText } from "./web-fetch-html";

/**
 * The bits of the Workers AI binding and gateway config that `webFetch` needs. Kept narrow
 * so the caller can pass a stub in tests without constructing a full Cloudflare.Env.
 */
export type WebFetchEnv = {
  ai?: Ai;
  gateway: AiGatewayConfig | null;
  /** Sends each request: a FetchLoopback for the chat, which decides what it may reach. */
  fetcher: Fetcher;
};

export type WebFetchInput = {
  url: string;
  /**
   * If true, return the exact response bytes (decoded as UTF-8) without any document
   * conversion. If false or omitted, supported document formats (HTML, PDF, DOCX, ...) are
   * converted to Markdown via env.WORKERS_AI.toMarkdown(). Without that binding, HTML is
   * extracted locally; other supported document formats require a configured converter.
   */
  raw?: boolean;
  /** Caller-requested cap on body length (characters). Server enforces its own hard cap on top. */
  maxBytes?: number;
};

export type WebFetchResult = {
  status: number;
  finalUrl: string;
  contentType: string;
  body: string;
  truncated: boolean;
  /** Present on agent-facing pages; offsets count UTF-16 code units of converted text. */
  page?: {
    startChar: number;
    nextStartChar: number | null;
    contentHash: string;
    inputTruncated: boolean;
  };
};

// Hard server-side limits.
const HARD_MAX_BYTES = 5 * 1024 * 1024;     // 5 MiB after which we always truncate
const DEFAULT_MAX_BYTES = 1 * 1024 * 1024;  // 1 MiB default cap when caller didn't specify
const FETCH_TIMEOUT_MS = 30_000;
// The Fetch standard's limit, which `redirect: "follow"` applies too.
const MAX_REDIRECTS = 20;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
/**
 * The `accept` header `webFetch` sends, and the only caller header a FetchLoopback sends in a
 * workspace that has observed restricted data.
 */
export const WEB_FETCH_ACCEPT =
    "text/markdown,text/html;q=0.9,text/plain;q=0.9,application/json;q=0.9,application/xhtml+xml;q=0.9,*/*;q=0.8";

/** Marks a FetchLoopback's refusal, as `denied` or `approval-requested` (see fetch-loopback.ts). */
export const FETCH_REFUSED_HEADER = "cloudflare-os-fetch-refused";

/** Names the URL a FetchLoopback's response came from, when it followed redirects itself. */
export const FETCH_URL_HEADER = "cloudflare-os-fetch-url";

// A `cdn-cgi` segment anywhere in the path, since an origin may resolve `..` before routing it.
const CDN_CGI_PATH = /(^|[/\\])cdn-cgi([/\\]|$)/i;

// Decodes each `%XX` escape once, as Cloudflare's edge does: it sends /%63dn-cgi/ to /cdn-cgi/ but
// serves /%2563dn-cgi/ as an ordinary path. Unlike decodeURIComponent, it leaves a stray `%` as is.
function decodeEscapes(path: string): string {
  return path.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

/**
 * Validate a URL string for use with webFetch, whether the agent asked for it or a redirect led
 * to it. Throws on bad input. Returns the parsed URL on success.
 *
 * Note: we do NOT inspect the hostname for "looks-internal" patterns here. That kind of
 * blocklist is fundamentally unsound because a symbolic hostname can resolve to any IP at
 * fetch time. SSRF protection is provided post-DNS-lookup by workerd (see the file header).
 */
export function validateWebFetchUrl(input: string, allowedHosts?: ReadonlySet<string>): URL {
  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch {
    throw new Error(`Invalid URL: ${input}`);
  }

  if (parsed.protocol !== "https:") {
    throw new Error(
      `Only https:// URLs are allowed; got ${parsed.protocol}//. ` +
        `Use the HTTPS version of this URL.`,
    );
  }

  if (parsed.username || parsed.password) {
    throw new Error("URLs with embedded credentials are not allowed.");
  }

  if (allowedHosts) {
    if (!allowedHosts.has(parsed.host)) {
      throw new Error(
        `This workspace has observed sensitive data, so it may only fetch from ` +
          `${[...allowedHosts].join(", ")}.`,
      );
    }
    // A query string can make a trusted host act on data the agent chose, as a reflected search
    // or a `?url=` proxy does.
    if (parsed.search) {
      throw new Error(
        "This workspace has observed sensitive data, so it may not fetch URLs with a query string.",
      );
    }
    // Cloudflare answers /cdn-cgi/ on every zone it proxies, and some of it (Image Transformations,
    // for one) can fetch another origin named in the path, which trusting the host doesn't cover.
    if (CDN_CGI_PATH.test(decodeEscapes(parsed.pathname))) {
      throw new Error("This workspace has observed sensitive data, so it may not fetch /cdn-cgi/ paths.");
    }
  }

  return parsed;
}

/** The `location` of a redirect a client follows, or null if `response` is not one. */
export function redirectLocation(response: Response): string | null {
  return REDIRECT_STATUSES.has(response.status) ? response.headers.get("location") : null;
}

/**
 * Requests `url` with `send`, following redirects by hand so that each hop passes
 * validateWebFetchUrl before it is sent. Resolves to the final response and the URL it came from.
 */
export async function fetchFollowingRedirects(
  url: URL,
  send: (url: URL) => Promise<Response>,
): Promise<{ response: Response; url: URL }> {
  for (let redirects = 0; ; ++redirects) {
    const response = await send(url);
    const location = redirectLocation(response);
    if (location === null) return { response, url };

    await response.body?.cancel();
    if (redirects === MAX_REDIRECTS) {
      throw new Error(`Gave up after ${MAX_REDIRECTS} redirects.`);
    }
    const next = URL.parse(location, url.href);
    if (next === null) {
      throw new Error(`The site redirected to an invalid URL: ${location}`);
    }
    try {
      url = validateWebFetchUrl(next.href);
    } catch (err) {
      throw new Error(`The site redirected to ${next.href}, which is not allowed: ` +
          (err instanceof Error ? err.message : String(err)), { cause: err });
    }
  }
}

// Read up to `maxBytes` from the body of a response. Returns the raw bytes (so callers can
// hand them to either a text decoder or a Blob) and a flag indicating whether the stream
// was truncated.
async function readBodyCapped(
  response: Response,
  maxBytes: number,
): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (!response.body) {
    return { bytes: new Uint8Array(0), truncated: false };
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;

      if (total + value.byteLength > maxBytes) {
        // Take a partial slice to fill the budget exactly, then stop.
        const remaining = maxBytes - total;
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
        }
        truncated = true;
        break;
      }

      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    // If we stopped early, cancel the rest of the stream to free server-side resources.
    if (truncated) {
      try {
        await reader.cancel();
      } catch {
        // Ignore.
      }
    }
    reader.releaseLock();
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    combined.set(c, offset);
    offset += c.byteLength;
  }
  return { bytes: combined, truncated };
}

function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: false, ignoreBOM: false }).decode(bytes);
}

// Strip parameters from a Content-Type header (e.g. `text/html; charset=utf-8` -> `text/html`).
function baseContentType(contentType: string): string {
  const i = contentType.indexOf(";");
  return (i >= 0 ? contentType.slice(0, i) : contentType).trim().toLowerCase();
}

// MIME types that `env.WORKERS_AI.toMarkdown()` can convert for free (no Workers AI model
// usage). Derived from the public list of supported formats:
// https://developers.cloudflare.com/workers-ai/features/markdown-conversion/supported-formats/
//
// Image MIME types are intentionally excluded -- image conversion uses paid Workers AI
// models (object detection + Gemma-3 for image-to-text), and we don't want webFetch to
// silently incur per-fetch costs.
const TO_MARKDOWN_MIME_TYPES = new Set([
  "text/html",
  "application/xhtml+xml",
  "application/pdf",
  "application/xml",
  "text/xml",
  "text/csv",
  // Office / OpenDocument
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document", // .docx
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",       // .xlsx
  "application/vnd.ms-excel",                                                // .xls
  "application/vnd.ms-excel.sheet.macroenabled.12",                          // .xlsm
  "application/vnd.ms-excel.sheet.binary.macroenabled.12",                   // .xlsb
  "application/vnd.oasis.opendocument.spreadsheet",                          // .ods
  "application/vnd.oasis.opendocument.text",                                 // .odt
  "application/vnd.apple.numbers",                                           // .numbers
]);

// `toMarkdown()` uses the Workers AI binding, and binding calls only reach gateways in the
// Worker's own account -- so apply the platform gateway only when AiGatewayConfig resolves it
// as same-account (CF_AI_GATEWAY_USE_BINDING=false marks it cross-account).
function buildGatewayOptions(
  gateway: AiGatewayConfig | null,
): GatewayOptions | undefined {
  if (!gateway) return undefined;
  if (!gateway.sameAccountGateway) return undefined;
  return { id: gateway.sameAccountGateway, metadata: { tool: "webFetch", automated: true } };
}

// Attempt to convert a document to Markdown using the Workers AI binding. Returns the
// Markdown body on success, or null if the document's MIME type isn't in the supported
// allow-list. Throws (with a contextual error) if the conversion itself fails.
async function convertToMarkdown(
  env: WebFetchEnv,
  bytes: Uint8Array,
  contentType: string,
  url: URL,
): Promise<string | null> {
  const mime = baseContentType(contentType);
  if (!TO_MARKDOWN_MIME_TYPES.has(mime)) {
    return null;
  }

  if (!env.ai) {
    if (mime === "text/html" || mime === "application/xhtml+xml") {
      return htmlToReadableText(decodeUtf8(bytes), url);
    }
    throw new Error(`Document conversion is unavailable for ${mime}: WORKERS_AI is not configured.`);
  }

  // Build a name from the URL path so toMarkdown's format detection has a hint.
  const pathBasename = url.pathname.split("/").filter(Boolean).pop() || "document";

  const result = await env.ai.toMarkdown(
    {
      name: pathBasename,
      blob: new Blob([bytes], { type: mime }),
    },
    {
      gateway: buildGatewayOptions(env.gateway),
      conversionOptions: {
        // Resolve relative links against the page's own origin.
        html: {
          hostname: url.origin,
          // Skip per-image summarization (which would invoke paid Workers AI models). The
          // agent gets a Markdown skeleton with image alt text and src URLs, which is
          // sufficient for documentation-lookup use cases.
          images: { convert: false, convertOGImage: false },
        },
      },
    },
  );

  if (result.format === "error") {
    throw new Error(`Markdown conversion failed: ${result.error}`);
  }
  return result.data;
}


/**
 * Format a `WebFetchResult` as a single string for the agent: a small YAML frontmatter
 * header followed by `---` then the body. This is friendlier to LLMs than a JSON-wrapped
 * object, since the body lives inline rather than as an escaped JSON string.
 */
export function formatWebFetchResult(result: WebFetchResult): string {
  const lines = [
    "---",
    `url: ${result.finalUrl}`,
    `status: ${result.status}`,
    `content-type: ${result.contentType || "(unspecified)"}`,
    `truncated: ${result.truncated}`,
    ...(result.page ? [
      `startChar: ${result.page.startChar}`,
      `nextStartChar: ${result.page.nextStartChar}`,
      `contentHash: ${result.page.contentHash}`,
      `inputTruncated: ${result.page.inputTruncated}`,
    ] : []),
    "---",
    "",
    result.body,
  ];
  return lines.join("\n");
}

/** Slices a bounded fetch for the model, pinning continuation to the same fetched content. */
export async function pageWebFetchResult(
  result: WebFetchResult,
  input: { startChar?: number; expectedContentHash?: string },
  maxChars: number,
): Promise<WebFetchResult> {
  const start = input.startChar ?? 0;
  if (!Number.isSafeInteger(start) || start < 0 || start > result.body.length)
    throw new Error("Invalid webFetch startChar; use the returned nextStartChar.");
  if (start > 0 && !input.expectedContentHash)
    throw new Error("Continuing webFetch requires the previous contentHash as expectedContentHash.");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(
    JSON.stringify([result.finalUrl, result.status, result.contentType, result.truncated, result.body]),
  ));
  const contentHash = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
  if (input.expectedContentHash && input.expectedContentHash !== contentHash)
    throw new Error("Page content changed since the previous read. Restart at startChar 0; do not combine versions.");
  const first = result.body.charCodeAt(start);
  if (start > 0 && first >= 0xdc00 && first <= 0xdfff &&
      result.body.charCodeAt(start - 1) >= 0xd800 && result.body.charCodeAt(start - 1) <= 0xdbff)
    throw new Error("startChar splits a Unicode character; use the returned nextStartChar.");
  let end = Math.min(result.body.length, start + maxChars);
  // Account for the complete header (including continuation offsets), not only body text.
  for (;;) {
    const last = result.body.charCodeAt(end - 1);
    if (end < result.body.length && last >= 0xd800 && last <= 0xdbff) --end;
    const page = {
      ...result,
      body: result.body.slice(start, end),
      truncated: result.truncated || end < result.body.length,
      page: {
        startChar: start,
        nextStartChar: end < result.body.length ? end : null,
        contentHash,
        inputTruncated: result.truncated,
      },
    };
    const overflow = formatWebFetchResult(page).length - maxChars;
    if (overflow <= 0) return page;
    end -= overflow;
    if (end <= start) throw new Error("webFetch response metadata exceeds the tool output limit.");
  }
}

/**
 * Fetches `input.url` through `env.fetcher`. Resolves to the page, or, where the fetcher asked the
 * user to approve a URL, to the message telling the agent so; its turn then ends.
 */
export async function webFetch(
  env: WebFetchEnv,
  input: WebFetchInput,
): Promise<WebFetchResult | { approvalMessage: string }> {
  const requested = validateWebFetchUrl(input.url);

  const requestedMax = input.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxBytes = Math.min(
    Math.max(1, Math.floor(requestedMax)),
    HARD_MAX_BYTES,
  );

  const abortController = new AbortController();
  const timeoutId = setTimeout(() => abortController.abort(), FETCH_TIMEOUT_MS);

  let response: Response;
  let finalUrl: URL;
  try {
    ({ response, url: finalUrl } = await fetchFollowingRedirects(requested, url =>
        env.fetcher.fetch(url.href, {
          method: "GET",
          redirect: "manual",
          headers: { "accept": WEB_FETCH_ACCEPT },
          signal: abortController.signal,
        })));
  } catch (err) {
    if (abortController.signal.aborted) {
      throw new Error(`Fetch timed out after ${FETCH_TIMEOUT_MS}ms`, { cause: err });
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
  }

  const refused = response.headers.get(FETCH_REFUSED_HEADER);
  if (refused !== null) {
    const message = await response.text();
    if (refused === "approval-requested") return { approvalMessage: message };
    throw new Error(finalUrl.href === requested.href ? message
        : `The site redirected to ${finalUrl.href}, which is not allowed: ${message}`);
  }
  // The fetcher follows an approved URL's redirects itself.
  finalUrl = new URL(response.headers.get(FETCH_URL_HEADER) ?? finalUrl);

  const contentType = response.headers.get("content-type") ?? "";

  // A page's scripts/head can exceed the output budget before any readable text appears.
  // Only the local HTML reader separates the bounded input budget from the requested output cap.
  const mime = baseContentType(contentType);
  const localHtml = !input.raw && !env.ai &&
    (mime === "text/html" || mime === "application/xhtml+xml");
  const { bytes, truncated: inputTruncated } = await readBodyCapped(
    response, localHtml ? HARD_MAX_BYTES : maxBytes,
  );

  let body: string;
  if (input.raw) {
    body = decodeUtf8(bytes);
  } else {
    const md = await convertToMarkdown(env, bytes, contentType, finalUrl);
    body = md !== null ? md : decodeUtf8(bytes);
  }

  let truncated = inputTruncated;
  if (localHtml && body.length > maxBytes) {
    // Avoid returning half of a UTF-16 surrogate pair.
    const last = body.charCodeAt(maxBytes - 1);
    body = body.slice(0, last >= 0xd800 && last <= 0xdbff ? maxBytes - 1 : maxBytes);
    truncated = true;
  }

  return {
    status: response.status,
    finalUrl: finalUrl.toString(),
    contentType,
    body,
    truncated,
  };
}
