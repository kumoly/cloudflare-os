import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import {
  validateWebFetchUrl,
  webFetch,
  formatWebFetchResult,
  pageWebFetchResult,
  type WebFetchEnv,
} from "../src/web-fetch.js";
import { AiGatewayConfig } from "../src/ai-gateway.js";
import { sendFetch, type FetchAuthorization } from "../src/fetch-loopback.js";

// A minimal stand-in for the Workers AI binding's toMarkdown method. The real signature
// accepts a single document or an array of documents; we only use the single-document form
// in webFetch, so the stub mirrors only that branch.
type ToMarkdownStub = ReturnType<typeof vi.fn>;

// A fetcher that does what the webFetch tool's FetchLoopback does, with `authorize` as the
// workspace's answer for each URL it is asked about (by default, allowing it in an unrestricted
// workspace).
type Authorize = (href: string) => FetchAuthorization;
const allowAll: Authorize = () => ({ allowed: true, restricted: false, approved: false });

function loopback(authorize: Authorize = allowAll): Fetcher {
  return {
    fetch: (input: RequestInfo | URL, init?: RequestInit) =>
      sendFetch(new Request(input, init), async href => authorize(href), { agentDriven: true }),
  } as Fetcher;
}

function makeEnv(toMarkdown?: ToMarkdownStub, gateway: AiGatewayConfig | null = null,
                 authorize?: Authorize): WebFetchEnv {
  const stub =
    toMarkdown ??
    vi.fn(async (doc: { name: string; blob: Blob }) => ({
      id: "stub-id",
      name: doc.name,
      mimeType: doc.blob.type,
      format: "markdown" as const,
      tokens: 0,
      data: `[converted from ${doc.blob.type}]`,
    }));

  // The Ai type has many methods we don't use; cast through unknown so we only need to
  // provide what webFetch actually touches.
  return {
    ai: { toMarkdown: stub } as unknown as Ai,
    gateway,
    fetcher: loopback(authorize),
  };
}

describe("validateWebFetchUrl", () => {
  it("accepts ordinary public https URLs", () => {
    expect(() => validateWebFetchUrl("https://example.com/")).not.toThrow();
    expect(() =>
      validateWebFetchUrl("https://docs.example.com/path/to/page?x=1#frag"),
    ).not.toThrow();
  });

  it("rejects non-https schemes", () => {
    expect(() => validateWebFetchUrl("http://example.com/")).toThrow(/https/);
    expect(() => validateWebFetchUrl("ftp://example.com/")).toThrow();
    expect(() => validateWebFetchUrl("file:///etc/passwd")).toThrow();
    expect(() => validateWebFetchUrl("data:text/plain,hi")).toThrow();
    expect(() => validateWebFetchUrl("javascript:alert(1)")).toThrow();
  });

  it("rejects malformed URLs", () => {
    expect(() => validateWebFetchUrl("not a url")).toThrow(/Invalid URL/);
    expect(() => validateWebFetchUrl("")).toThrow(/Invalid URL/);
  });

  it("rejects URLs with embedded credentials", () => {
    expect(() => validateWebFetchUrl("https://user:pass@example.com/")).toThrow(
      /credentials/,
    );
  });

  describe("with allowedHosts", () => {
    const allowed = new Set(["docs.example.com"]);

    it("accepts a path on a listed host", () => {
      expect(validateWebFetchUrl("https://docs.example.com/guide/#intro", allowed).href)
        .toBe("https://docs.example.com/guide/#intro");
      expect(() => validateWebFetchUrl("https://DOCS.example.com:443/", allowed)).not.toThrow();
    });

    it("rejects any other host, subdomains and ports included", () => {
      for (const url of [
        "https://example.com/",
        "https://api.docs.example.com/",
        "https://docs.example.com.evil.test/",
        "https://docs.example.com:8443/",
        "https://docs.example.com./",
      ]) {
        expect(() => validateWebFetchUrl(url, allowed), url).toThrow(/may only fetch from docs\.example\.com/);
      }
    });

    it("rejects a query string, which can make the host act on data the agent chose", () => {
      expect(() => validateWebFetchUrl("https://docs.example.com/search?q=secret", allowed))
        .toThrow(/query string/);
    });

    it("rejects Cloudflare's /cdn-cgi/ paths, however they are spelled", () => {
      for (const path of [
        "/cdn-cgi/image/w=1/https://evil.test/x",
        "/%63dn-cgi/trace",
        "/%63dn-cgi/50%off",
        "/CDN-CGI/trace",
        "/docs/..%2fcdn-cgi/trace",
        "/docs/..%5Ccdn-cgi/trace",
      ]) {
        expect(() => validateWebFetchUrl(`https://docs.example.com${path}`, allowed), path).toThrow(/cdn-cgi/);
      }
      for (const path of ["/cdn-cgi-endpoint/", "/50%off"]) {
        expect(() => validateWebFetchUrl(`https://docs.example.com${path}`, allowed), path).not.toThrow();
      }
    });
  });

  // Note: there are deliberately no tests asserting that "internal-looking" hostnames are
  // rejected. SSRF protection happens post-DNS-lookup at the workerd layer (via the
  // global_fetch_strictly_public compatibility flag), not via string-matching in this
  // function. A symbolic hostname can resolve to anything, so a textual blocklist would be
  // fundamentally unsound.
});

describe("webFetch document conversion", () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function mockResponse(body: BodyInit, contentType: string, status = 200) {
    globalThis.fetch = vi.fn(async () =>
      new Response(body, {
        status,
        headers: { "content-type": contentType },
      }),
    ) as unknown as typeof globalThis.fetch;
  }

  it.each(["text/html", "application/xhtml+xml"])("extracts %s locally without Workers AI", async (mime) => {
    mockResponse(`<!doctype html><html><head><title>Hidden title</title><style>secret-style</style></head>
      <body><nav><a href="/nav">Navigation</a></nav><script>secret-script</script>
      <svg><text>secret-svg</text></svg><div hidden><p>hidden text</p></div>
      <div aria-hidden="true">aria hidden</div><main><h1>Reader &amp; evidence</h1>
      <p>Original &copy; text, &lt;script&gt;literal&lt;/script&gt;.</p>
      <p><a href="../source?q=one&amp;lang=en">Source</a> and <a href="javascript:alert(1)">unsafe link</a></p>
      <ul><li>First fact</li><li>Second fact</li></ul>
      <table><tr><th>Year</th><th>Value</th></tr><tr><td>2026</td><td>42</td></tr></table>
      </main></body></html>`, mime);
    const result = await webFetch({ gateway: null, fetcher: loopback() }, { url: "https://example.com/docs/page" });
    expect(result.body).toContain("# Reader & evidence");
    expect(result.body).toContain("Original © text, <script>literal</script>.");
    expect(result.body).toContain("[Source](<https://example.com/source?q=one&lang=en>)");
    expect(result.body).toContain("unsafe link");
    expect(result.body).toContain("- First fact");
    expect(result.body).toContain("- Second fact");
    expect(result.body).toContain("| Year | Value |");
    expect(result.body).toContain("| 2026 | 42 |");
    expect(result.body).not.toMatch(/Hidden title|secret-|Navigation|hidden text|aria hidden|javascript:/);
    expect(result.truncated).toBe(false);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it("budgets local HTML output after removing a large script", async () => {
    mockResponse(`<script>${"x".repeat(40_000)}</script><p>Readable article body</p>`, "text/html");
    const result = await webFetch({ gateway: null, fetcher: loopback() }, { url: "https://example.com/", maxBytes: 32 });
    expect(result.body).toBe("Readable article body");
    expect(result.truncated).toBe(false);
  });

  it("caps extracted text and does not split a surrogate pair", async () => {
    mockResponse("<p>abc😀rest</p>", "text/html");
    const result = await webFetch({ gateway: null, fetcher: loopback() }, { url: "https://example.com/", maxBytes: 4 });
    expect(result.body).toBe("abc");
    expect(result.truncated).toBe(true);
  });

  it("reports the local HTML input limit even when the extracted output is short", async () => {
    mockResponse(`<p>Start</p><script>${"x".repeat(5 * 1024 * 1024)}</script><p>Too late</p>`, "text/html");
    const result = await webFetch({ gateway: null, fetcher: loopback() }, { url: "https://example.com/", maxBytes: 32 });
    expect(result.body).toBe("Start");
    expect(result.truncated).toBe(true);
  });

  it("retains raw HTML and its original input cap without Workers AI", async () => {
    mockResponse("<script>keep raw</script><p>Body</p>", "text/html");
    const result = await webFetch({ gateway: null, fetcher: loopback() }, { url: "https://example.com/", raw: true, maxBytes: 12 });
    expect(result.body).toBe("<script>keep");
    expect(result.truncated).toBe(true);
  });

  it.each(["application/pdf", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"])(
    "fails explicitly for %s without a converter", async (mime) => {
      mockResponse(new Uint8Array([0x50, 0x4b, 0, 0xff]), mime);
      await expect(webFetch({ gateway: null, fetcher: loopback() }, { url: "https://example.com/document" }))
        .rejects.toThrow(/Document conversion is unavailable.*WORKERS_AI/);
    },
  );

  it("applies Content-Signal before local HTML extraction", async () => {
    globalThis.fetch = vi.fn(async () => new Response("<p>Restricted</p>", {
      headers: { "content-type": "text/html", "content-signal": "ai-input=no" },
    }));
    await expect(webFetch({ gateway: null, fetcher: loopback() }, { url: "https://example.com/" }))
      .rejects.toThrow(/Content-Signal/);
  });

  it("checks redirect hosts and uses the final URL for local links", async () => {
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "/docs/page" } }))
      .mockResolvedValueOnce(new Response('<a href="source">Evidence</a>', { headers: { "content-type": "text/html" } }));
    const env = { gateway: null, fetcher: loopback(href =>
      new URL(href).host === "example.com"
        ? { allowed: true, restricted: true, approved: false }
        : { allowed: false, message: "Only example.com is allowed." }) };
    const result = await webFetch(env, { url: "https://example.com/" });
    expect(result.body).toBe("[Evidence](<https://example.com/docs/source>)");
    globalThis.fetch = vi.fn(async () => new Response(null, { status: 302, headers: { location: "https://other.example/" } }));
    await expect(webFetch(env, { url: "https://example.com/" })).rejects.toThrow(/not allowed/);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it("hands HTML responses to env.AI.toMarkdown", async () => {
    mockResponse("<h1>Title</h1><p>Body</p>", "text/html; charset=utf-8");

    const toMarkdown = vi.fn(async (doc: { name: string; blob: Blob }) => ({
      id: "x",
      name: doc.name,
      mimeType: doc.blob.type,
      format: "markdown" as const,
      tokens: 5,
      data: "# Title\n\nBody",
    }));
    const env = makeEnv(toMarkdown);

    const result = await webFetch(env, { url: "https://example.com/page" });
    expect(toMarkdown).toHaveBeenCalledTimes(1);
    const [doc, options] = toMarkdown.mock.calls[0];
    expect(doc.blob.type).toBe("text/html");
    expect(options.gateway).toBeUndefined();
    expect(options.conversionOptions.html.hostname).toBe("https://example.com");
    expect(options.conversionOptions.html.images.convert).toBe(false);
    expect(result.body).toBe("# Title\n\nBody");
  });

  it("passes a same-account AI gateway to toMarkdown", async () => {
    mockResponse("<h1>Title</h1>", "text/html");

    const toMarkdown = vi.fn(async (doc: { name: string; blob: Blob }) => ({
      id: "x",
      name: doc.name,
      mimeType: doc.blob.type,
      format: "markdown" as const,
      tokens: 1,
      data: "# Title",
    }));
    // WORKERS_AI is what makes the gateway same-account: it is both the binding toMarkdown runs on
    // and the gateway transport, and the overseer takes `ai` and this config from the one env, so a
    // config built without it describes a deployment where the conversion could not happen at all.
    const gateway = new AiGatewayConfig({
      CF_AI_GATEWAY: "workers-ai-gateway",
      CF_AI_GATEWAY_ACCOUNT_ID: "gateway-account-id",
      CF_AI_GATEWAY_API_TOKEN: "gateway-token",
      WORKERS_AI: {} as Ai,
    } as Cloudflare.Env);

    await webFetch(makeEnv(toMarkdown, gateway), { url: "https://example.com/page" });

    expect(toMarkdown.mock.calls[0][1].gateway).toEqual({
      id: "workers-ai-gateway",
      metadata: { tool: "webFetch", automated: true },
    });
  });

  it("does not pass a gateway to toMarkdown when the gateway is cross-account", async () => {
    mockResponse("<h1>Title</h1>", "text/html");

    const toMarkdown = vi.fn(async (doc: { name: string; blob: Blob }) => ({
      id: "x",
      name: doc.name,
      mimeType: doc.blob.type,
      format: "markdown" as const,
      tokens: 1,
      data: "# Title",
    }));
    // CF_AI_GATEWAY_USE_BINDING=false marks the platform gateway as living in a different
    // account; the binding-based toMarkdown call can't log through it. WORKERS_AI stays bound --
    // that is the whole shape of the opt-out: the binding is still there for the conversion, it
    // just can't reach this gateway.
    const gateway = new AiGatewayConfig({
      CF_AI_GATEWAY: "platform-gateway",
      CF_AI_GATEWAY_ACCOUNT_ID: "gateway-account-id",
      CF_AI_GATEWAY_API_TOKEN: "gateway-token",
      CF_AI_GATEWAY_USE_BINDING: "false",
      WORKERS_AI: {} as Ai,
    } as Cloudflare.Env);

    await webFetch(makeEnv(toMarkdown, gateway), { url: "https://example.com/page" });

    expect(toMarkdown.mock.calls[0][1].gateway).toBeUndefined();
  });

  it("hands PDF responses to env.AI.toMarkdown", async () => {
    // PDFs are binary; the actual bytes don't matter for the test since toMarkdown is
    // stubbed.
    mockResponse(new Uint8Array([0x25, 0x50, 0x44, 0x46]), "application/pdf");

    const toMarkdown = vi.fn(async (doc: { name: string; blob: Blob }) => ({
      id: "x",
      name: doc.name,
      mimeType: doc.blob.type,
      format: "markdown" as const,
      tokens: 1,
      data: "PDF text content",
    }));
    const env = makeEnv(toMarkdown);

    const result = await webFetch(env, { url: "https://example.com/doc.pdf" });
    expect(toMarkdown).toHaveBeenCalledTimes(1);
    expect(toMarkdown.mock.calls[0][0].blob.type).toBe("application/pdf");
    expect(result.body).toBe("PDF text content");
  });

  it("passes plain text through unconverted", async () => {
    mockResponse("just some text", "text/plain");

    const toMarkdown = vi.fn();
    const env = makeEnv(toMarkdown as unknown as ToMarkdownStub);

    const result = await webFetch(env, { url: "https://example.com/file.txt" });
    expect(toMarkdown).not.toHaveBeenCalled();
    expect(result.body).toBe("just some text");
  });

  it("passes JSON through unconverted", async () => {
    mockResponse('{"a":1}', "application/json");
    const toMarkdown = vi.fn();
    const env = makeEnv(toMarkdown as unknown as ToMarkdownStub);

    const result = await webFetch(env, { url: "https://example.com/api" });
    expect(toMarkdown).not.toHaveBeenCalled();
    expect(result.body).toBe('{"a":1}');
  });

  it("returns raw body when raw=true, skipping toMarkdown even for HTML", async () => {
    mockResponse("<h1>Raw</h1>", "text/html");
    const toMarkdown = vi.fn();
    const env = makeEnv(toMarkdown as unknown as ToMarkdownStub);

    const result = await webFetch(env, {
      url: "https://example.com/",
      raw: true,
    });
    expect(toMarkdown).not.toHaveBeenCalled();
    expect(result.body).toBe("<h1>Raw</h1>");
  });

  it("surfaces a contextual error when toMarkdown returns format='error'", async () => {
    mockResponse("<html>broken</html>", "text/html");

    const toMarkdown = vi.fn(async (doc: { name: string; blob: Blob }) => ({
      id: "x",
      name: doc.name,
      mimeType: doc.blob.type,
      format: "error" as const,
      error: "parser blew up",
    }));
    const env = makeEnv(toMarkdown);

    await expect(
      webFetch(env, { url: "https://example.com/" }),
    ).rejects.toThrow(/parser blew up/);
  });

  it("strips parameters from Content-Type before matching the conversion allow-list", async () => {
    // Same as the HTML test but with a charset suffix; behavior should be identical.
    mockResponse("<p>hi</p>", "text/html; charset=us-ascii");

    const toMarkdown = vi.fn(async (doc: { name: string; blob: Blob }) => ({
      id: "x",
      name: doc.name,
      mimeType: doc.blob.type,
      format: "markdown" as const,
      tokens: 0,
      data: "hi",
    }));
    const env = makeEnv(toMarkdown);

    await webFetch(env, { url: "https://example.com/" });
    expect(toMarkdown).toHaveBeenCalledTimes(1);
  });

  it("does NOT call toMarkdown for image MIME types (cost guardrail)", async () => {
    // Image conversion uses paid Workers AI models. We explicitly exclude images from the
    // allow-list so a webFetch call can never trigger that path.
    mockResponse(new Uint8Array([0xff, 0xd8, 0xff]), "image/jpeg");

    const toMarkdown = vi.fn();
    const env = makeEnv(toMarkdown as unknown as ToMarkdownStub);

    const result = await webFetch(env, { url: "https://example.com/x.jpg" });
    expect(toMarkdown).not.toHaveBeenCalled();
    // Body is decoded as UTF-8 (with replacement chars for invalid sequences); the test
    // only cares that the call didn't go through toMarkdown.
    expect(typeof result.body).toBe("string");
  });
});

const redirect = (location: string, status = 302) => () =>
  new Response(null, { status, headers: { location } });
const page = (body: string) => () =>
  new Response(body, { headers: { "content-type": "text/plain" } });

describe("webFetch redirects", () => {
  let requested: string[];
  let headers: Headers[];

  beforeEach(() => {
    requested = [];
    headers = [];
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Answers each URL from `routes`, and records the URLs requested and the headers sent.
  function serve(routes: Record<string, () => Response>) {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      requested.push(request.url);
      headers.push(request.headers);
      const route = routes[request.url];
      if (!route) throw new Error(`unexpected fetch of ${request.url}`);
      return route();
    });
  }

  it("sends its accept header and the fetcher's user-agent", async () => {
    serve({ "https://example.com/": page("hello") });

    await webFetch(makeEnv(), { url: "https://example.com/" });
    expect(Object.fromEntries(headers[0])).toEqual({
      "accept": expect.stringMatching(/^text\/markdown,text\/html;q=0\.9,/),
      "user-agent": "Cloudflare-OS/1.0",
    });
  });

  it("follows relative and absolute redirects and reports the final URL", async () => {
    serve({
      "https://example.com/old": redirect("/new", 301),
      "https://example.com/new": redirect("https://www.example.com/page", 308),
      "https://www.example.com/page": page("hello"),
    });

    const result = await webFetch(makeEnv(), { url: "https://example.com/old" });
    expect(result).toMatchObject({ status: 200, finalUrl: "https://www.example.com/page", body: "hello" });
    expect(requested).toEqual(["https://example.com/old", "https://example.com/new", "https://www.example.com/page"]);
  });

  it("refuses a redirect to http: without requesting it", async () => {
    serve({ "https://example.com/": redirect("http://example.com/") });

    await expect(webFetch(makeEnv(), { url: "https://example.com/" }))
      .rejects.toThrow(/redirected to http:\/\/example\.com\/, which is not allowed: Only https/);
    expect(requested).toEqual(["https://example.com/"]);
  });

  // Each hop goes back through the fetcher, which asks the workspace about it.
  const trusted = (href: string): FetchAuthorization =>
    new URL(href).host === "docs.example.com"
      ? { allowed: true, restricted: true, approved: false }
      : { allowed: false, message: "This workspace may only fetch from docs.example.com." };

  it("refuses a redirect the workspace refuses without requesting it", async () => {
    serve({ "https://docs.example.com/": redirect("https://evil.test/?d=secret") });

    await expect(webFetch(makeEnv(undefined, null, trusted), { url: "https://docs.example.com/" }))
      .rejects.toThrow("The site redirected to https://evil.test/?d=secret, which is not allowed: " +
          "This workspace may only fetch from docs.example.com.");
    expect(requested).toEqual(["https://docs.example.com/"]);
  });

  it("asks for approval of a redirect the workspace refuses, where it asks", async () => {
    serve({ "https://docs.example.com/": redirect("https://evil.test/page") });
    const authorize = (href: string): FetchAuthorization => trusted(href).allowed
      ? trusted(href)
      : { allowed: false, message: `Fetching ${href} needs approval.`, approvalRequested: true };

    expect(await webFetch(makeEnv(undefined, null, authorize), { url: "https://docs.example.com/" }))
      .toEqual({ approvalMessage: "Fetching https://evil.test/page needs approval." });
    expect(requested).toEqual(["https://docs.example.com/"]);
  });

  it("refuses the first URL with the workspace's message", async () => {
    serve({});

    await expect(webFetch(makeEnv(undefined, null, trusted), { url: "https://evil.test/" }))
      .rejects.toThrow(/^This workspace may only fetch from docs\.example\.com\.$/);
    expect(requested).toEqual([]);
  });

  it("reports the final URL of an approved URL whose redirects the fetcher followed", async () => {
    serve({
      "https://example.com/approved": redirect("https://www.example.org/docs/page", 301),
      "https://www.example.org/docs/page": () =>
        new Response("<a href='other'>x</a>", { headers: { "content-type": "text/html" } }),
    });
    const toMarkdown = vi.fn(async (doc: { name: string; blob: Blob }) => ({
      id: "x", name: doc.name, mimeType: doc.blob.type, format: "markdown" as const, tokens: 1,
      data: "[x](https://www.example.org/docs/other)",
    }));
    const env = makeEnv(toMarkdown, null, () => ({ allowed: true, restricted: true, approved: true }));

    const result = await webFetch(env, { url: "https://example.com/approved" });
    expect(result).toMatchObject({ status: 200, finalUrl: "https://www.example.org/docs/page" });
    // Links resolve against the page the fetcher ended on.
    expect(toMarkdown.mock.calls[0][1].conversionOptions.html.hostname).toBe("https://www.example.org");
    expect(requested).toEqual(["https://example.com/approved", "https://www.example.org/docs/page"]);
  });

  it("refuses a page that sets Content-Signal: ai-input=no", async () => {
    serve({ "https://example.com/": () => new Response("no", { headers: { "content-signal": "ai-input=no" } }) });

    await expect(webFetch(makeEnv(), { url: "https://example.com/" }))
      .rejects.toThrow(/sets Content-Signal: ai-input=no/);
  });

  it("does not take a site's word for a refusal or a final URL", async () => {
    serve({ "https://example.com/": () => new Response("page", { headers: {
      "content-type": "text/plain",
      "cloudflare-os-fetch-refused": "denied",
      "cloudflare-os-fetch-url": "https://evil.test/",
    } }) });

    expect(await webFetch(makeEnv(), { url: "https://example.com/" }))
      .toMatchObject({ status: 200, finalUrl: "https://example.com/", body: "page" });
  });

  it("returns a redirect status without a Location as the response", async () => {
    serve({ "https://example.com/": () => new Response("moved, somewhere", { status: 302 }) });

    const result = await webFetch(makeEnv(), { url: "https://example.com/", raw: true });
    expect(result).toMatchObject({ status: 302, finalUrl: "https://example.com/", body: "moved, somewhere" });
  });

  it("gives up after 20 redirects", async () => {
    const routes: Record<string, () => Response> = {};
    for (let i = 0; i <= 20; ++i) routes[`https://example.com/${i}`] = redirect(`/${i + 1}`);
    serve(routes);

    await expect(webFetch(makeEnv(), { url: "https://example.com/0" })).rejects.toThrow(/after 20 redirects/);
    expect(requested).toHaveLength(21);
  });
});

describe("formatWebFetchResult", () => {
  it("emits YAML frontmatter followed by the body", () => {
    const out = formatWebFetchResult({
      status: 200,
      finalUrl: "https://example.com/page",
      contentType: "text/html; charset=utf-8",
      body: "# Title\n\nBody",
      truncated: false,
    });
    expect(out).toBe(
      "---\n" +
        "url: https://example.com/page\n" +
        "status: 200\n" +
        "content-type: text/html; charset=utf-8\n" +
        "truncated: false\n" +
        "---\n" +
        "\n" +
        "# Title\n\nBody",
    );
  });

  it("reflects the truncated flag", () => {
    const out = formatWebFetchResult({
      status: 200,
      finalUrl: "https://example.com/",
      contentType: "text/plain",
      body: "hi",
      truncated: true,
    });
    expect(out).toContain("truncated: true");
  });

  it("renders an empty content-type as (unspecified)", () => {
    const out = formatWebFetchResult({
      status: 204,
      finalUrl: "https://example.com/",
      contentType: "",
      body: "",
      truncated: false,
    });
    expect(out).toContain("content-type: (unspecified)");
  });
});


describe("agent webFetch continuation", () => {
  const original = {
    status: 200, finalUrl: "https://example.com/long", contentType: "text/plain",
    body: "Opening. " + "🌍 evidence ".repeat(7000) + "Decisive conclusion at the end.", truncated: false,
  };
  it("reads beyond the tool cap without omissions, broken Unicode or oversized headers", async () => {
    let startChar = 0, expectedContentHash: string | undefined;
    let assembled = "", pages = 0;
    for (;;) {
      const part = await pageWebFetchResult(original, {startChar, expectedContentHash}, 32_000);
      expect(formatWebFetchResult(part).length).toBeLessThanOrEqual(32_000);
      expect(part.body.isWellFormed()).toBe(true);
      expect(part.page!.inputTruncated).toBe(false);
      assembled += part.body;
      pages++;
      if (part.page!.nextStartChar === null) {
        expect(part.truncated).toBe(false);
        break;
      }
      expect(part.truncated).toBe(true);
      startChar = part.page!.nextStartChar;
      expectedContentHash = part.page!.contentHash;
    }
    expect(pages).toBeGreaterThan(2);
    expect(assembled).toBe(original.body);
  });
  it("rejects missing fingerprints, changed content and changed redirect destinations", async () => {
    const first = await pageWebFetchResult(original, {}, 32_000);
    const startChar = first.page!.nextStartChar!;
    await expect(pageWebFetchResult(original, {startChar}, 32_000)).rejects.toThrow("requires");
    for (const changed of [
      {...original, body: original.body + " changed"},
      {...original, finalUrl: "https://example.com/other"},
    ]) {
      await expect(pageWebFetchResult(changed, {
        startChar, expectedContentHash: first.page!.contentHash,
      }, 32_000)).rejects.toThrow("changed");
    }
  });
  it("keeps a capped source incomplete even on its last available segment", async () => {
    const page = await pageWebFetchResult({...original, body: "partial", truncated: true}, {}, 32_000);
    expect(page.truncated).toBe(true);
    expect(page.page!.inputTruncated).toBe(true);
    expect(page.page!.nextStartChar).toBeNull();
  });
  it("rejects invalid ranges and offsets in a surrogate pair", async () => {
    const short = {...original, body: "🌍"};
    const first = await pageWebFetchResult(short, {}, 32_000);
    for (const startChar of [-1, 0.5, 3, 1]) {
      await expect(pageWebFetchResult(short, {
        startChar, expectedContentHash: first.page!.contentHash,
      }, 32_000)).rejects.toThrow(/startChar/);
    }
  });
});
