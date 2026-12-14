import { decodeHTML, decodeHTMLAttribute } from "entities/decode";

const OMIT = "head, script, style, svg, nav, noscript, template, [hidden], [aria-hidden=\"true\"]";
const BLOCK = /^(p|div|section|article|main|header|footer|aside|blockquote|pre|ul|ol|dl|dt|dd|figure|figcaption|table)$/;

/**
 * Extracts readable HTML without executing scripts, fetching resources or calling a model.
 * Keeps document order, headings, links, lists and table row/cell boundaries. This is a
 * structural reader, not a browser layout engine or a model-generated summary.
 */
export async function htmlToReadableText(html: string, url: URL): Promise<string> {
  const cleaned = new HTMLRewriter()
    .on(OMIT, { element(element) { element.remove(); } })
    .on("*", { element(element) {
      if (element.removed) return;
      const tag = element.tagName.toLowerCase();
      let before = "";
      let after = "";
      if (/^h[1-6]$/.test(tag)) {
        before = `\n\n${"#".repeat(Number(tag[1]))} `;
        after = "\n\n";
      } else if (BLOCK.test(tag)) {
        before = after = "\n\n";
      } else if (tag === "br" || tag === "hr") {
        before = "\n";
      } else if (tag === "li") {
        before = "\n- ";
        after = "\n";
      } else if (tag === "tr") {
        before = "\n| ";
        after = "\n";
      } else if (tag === "td" || tag === "th") {
        after = " | ";
      } else if (tag === "a") {
        const href = element.getAttribute("href");
        const target = href === null ? null : URL.parse(decodeHTMLAttribute(href), url.href);
        if (target && ["https:", "http:", "mailto:"].includes(target.protocol) &&
            !target.username && !target.password) {
          before = "[";
          after = `](<${target.href.replace(/</g, "%3C").replace(/>/g, "%3E")}>)`;
        }
      }
      if (before) element.before(before);
      if (after) element.after(after);
      element.removeAndKeepContent();
    } })
    .onDocument({ comments(comment) { comment.remove(); } })
    .transform(new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } }));

  // Parse the transformed stream separately: removed subtrees cannot leak through callbacks,
  // and escaped literal markup stays text. Decode entities only after joining text chunks.
  const parts: string[] = [];
  await new HTMLRewriter()
    .onDocument({ text(text) { parts.push(text.text); } })
    .transform(cleaned).arrayBuffer();
  return decodeHTML(parts.join(""))
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
