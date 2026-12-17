#!/usr/bin/env node
// Sends Webmentions for the links in pages that changed in this deploy, so the
// sites this one links to (and replies to, likes, bookmarks) get notified.
// Runs in .github/workflows/deploy-to-netlify.yml after `netlify deploy --prod`.
//
// Which pages changed comes from the sitemap, the same way scripts/indexnow.mjs
// does it: a page is sent when it is new or its <lastmod> (from git) moved
// since the last run. Only h-entry pages are read, and only their content:
// the links from the start of e-content to the received-webmentions block,
// plus the reply/like/repost/bookmark targets in the response context.
// Links back to this site are skipped.
//
//   node scripts/send-webmentions.mjs --previous <sitemap.xml> --current public/sitemap.xml
//
// Options:
//   --public <dir>  the built site (default public)
//   --dry-run       discover endpoints but POST nothing
//   --max-pages <n> refuse to send when more pages than this changed
//                   (default 25), since a sitewide front matter edit moves
//                   every lastmod and would re-send thousands of mentions
//   --force         send even past --max-pages
//
// With no usable --previous sitemap it sends nothing: the first run only
// records the baseline, so the whole archive isn't re-announced.
//
// Exit code is 0 even when some targets fail. A receiver being down is not a
// reason to re-send everything else on the next deploy.

import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

const { values: opts } = parseArgs({
  options: {
    previous: { type: "string" },
    current: { type: "string", default: "public/sitemap.xml" },
    public: { type: "string", default: "public" },
    "dry-run": { type: "boolean", default: false },
    "max-pages": { type: "string", default: "25" },
    force: { type: "boolean", default: false },
  },
});
const dryRun = opts["dry-run"];
const maxPages = Number(opts["max-pages"]);
const site = new URL(process.env.SITE_URL || "https://navendu.me/");
const TIMEOUT = 15000;
const MAX_HTML = 2 * 1024 * 1024; // enough to find a <link> in any <head>
const UA = "navendu.me webmention sender (+https://navendu.me/)";

const log = (msg) => console.log(`webmention: ${msg}`);
const warn = (msg) => console.log(`::warning title=Webmention::${msg}`);

const unescapeXml = (s) =>
  s.trim()
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'").replace(/&amp;/g, "&");

function readSitemap(file) {
  if (!file || !existsSync(file)) return null;
  let xml;
  try {
    xml = readFileSync(file, "utf8");
  } catch {
    return null;
  }
  if (!xml.includes("<urlset")) return null;
  const urls = new Map();
  for (const [, block] of xml.matchAll(/<url>([\s\S]*?)<\/url>/g)) {
    const loc = block.match(/<loc>([\s\S]*?)<\/loc>/);
    if (!loc) continue;
    const lastmod = block.match(/<lastmod>([\s\S]*?)<\/lastmod>/);
    urls.set(unescapeXml(loc[1]), lastmod ? lastmod[1].trim() : "");
  }
  return urls;
}

// Attribute value from one start tag, quoted or not (the build is minified).
function attr(tag, name) {
  const m = tag.match(new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i"));
  return m ? unescapeXml(m[2] ?? m[3] ?? m[4] ?? "") : null;
}
const hasClass = (tag, cls) => (attr(tag, "class") || "").split(/\s+/).includes(cls);

// The outbound links of one built page. Pages without h-entry markup (lists,
// the about page) send nothing.
function linksOf(html, pageUrl) {
  const start = html.search(/<[a-z]+\s[^>]*class\s*=\s*["']?[^>]*\be-content\b/i);
  if (start < 0 || !/\bh-entry\b/.test(html)) return [];
  let end = html.search(/id\s*=\s*["']?webmentions-container/i);
  if (end < start) end = html.indexOf("</article>", start);
  if (end < start) end = html.length;

  const out = new Set();
  const add = (href) => {
    if (!href) return;
    let u;
    try {
      u = new URL(href, pageUrl);
    } catch {
      return;
    }
    if (!/^https?:$/.test(u.protocol)) return;
    if (u.hostname.replace(/^www\./, "") === site.hostname.replace(/^www\./, "")) return;
    u.hash = "";
    out.add(u.href);
  };
  for (const [tag] of html.slice(start, end).matchAll(/<a\s[^>]*>/gi)) add(attr(tag, "href"));
  // Response context sits before e-content.
  for (const [tag] of html.matchAll(/<a\s[^>]*>/gi)) {
    if (["u-in-reply-to", "u-like-of", "u-repost-of", "u-bookmark-of"].some((c) => hasClass(tag, c))) {
      add(attr(tag, "href"));
    }
  }
  return [...out];
}

// Endpoint discovery, per https://www.w3.org/TR/webmention/#sender-discovers-receiver-webmention-endpoint:
// the Link header first, then the first <link> or <a> with rel=webmention.
async function discover(target) {
  const res = await fetch(target, {
    redirect: "follow",
    headers: { "User-Agent": UA, Accept: "text/html,application/xhtml+xml" },
    signal: AbortSignal.timeout(TIMEOUT),
  });
  const base = res.url || target;
  for (const part of (res.headers.get("link") || "").split(/,(?=\s*<)/)) {
    const m = part.match(/<([^>]*)>(.*)/);
    if (m && /;\s*rel\s*=\s*("[^"]*"|[^;\s]+)/i.test(m[2])) {
      const rel = m[2].match(/;\s*rel\s*=\s*("([^"]*)"|([^;\s]+))/i);
      if ((rel[2] ?? rel[3]).split(/\s+/).includes("webmention")) return new URL(m[1], base).href;
    }
  }
  if (!/html/i.test(res.headers.get("content-type") || "")) {
    res.body?.cancel();
    return null;
  }
  // Read at most MAX_HTML bytes.
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  while (size < MAX_HTML) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
  }
  reader.cancel().catch(() => {});
  const html = Buffer.concat(chunks).toString("utf8").replace(/<!--[\s\S]*?-->/g, "");
  for (const [tag] of html.matchAll(/<(?:link|a)\s[^>]*>/gi)) {
    const rel = attr(tag, "rel");
    const href = attr(tag, "href");
    if (rel && href !== null && rel.toLowerCase().split(/\s+/).includes("webmention")) {
      return new URL(href, base).href; // href="" means the page itself
    }
  }
  return null;
}

// Never POST to a loopback or private address a page points us at.
function safeEndpoint(endpoint) {
  const h = new URL(endpoint).hostname;
  return !(
    h === "localhost" || h.endsWith(".localhost") || h === "[::1]" ||
    /^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(h) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(h)
  );
}

async function send(endpoint, source, target) {
  const res = await fetch(endpoint, {
    method: "POST",
    redirect: "manual",
    headers: { "User-Agent": UA, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ source, target }),
    signal: AbortSignal.timeout(TIMEOUT),
  });
  res.body?.cancel();
  return res.status;
}

const current = readSitemap(opts.current);
if (!current) {
  warn(`cannot read ${opts.current}`);
  process.exit(1);
}
const previous = readSitemap(opts.previous);
if (!previous) {
  log("no previous sitemap; recording the baseline and sending nothing");
  process.exit(0);
}

const changed = [...current].filter(([url, lastmod]) => previous.get(url) !== lastmod).map(([url]) => url);
log(`${changed.length} changed page(s)`);
if (changed.length > maxPages && !opts.force) {
  warn(`${changed.length} pages changed, over --max-pages ${maxPages}; looks like a bulk edit, sending nothing (rerun with --force to send)`);
  process.exit(0);
}

const jobs = [];
for (const url of changed) {
  const path = new URL(url).pathname;
  const file = join(opts.public, decodeURIComponent(path), path.endsWith("/") ? "index.html" : "");
  if (!existsSync(file)) continue;
  for (const target of linksOf(readFileSync(file, "utf8"), url)) jobs.push({ source: url, target });
}
log(`${jobs.length} link(s) to check`);

const endpoints = new Map(); // target -> endpoint promise, so a repeated link is fetched once
let sent = 0, none = 0, failed = 0;
const queue = [...jobs];
async function worker() {
  for (let job = queue.shift(); job; job = queue.shift()) {
    const { source, target } = job;
    try {
      if (!endpoints.has(target)) endpoints.set(target, discover(target));
      const endpoint = await endpoints.get(target);
      if (!endpoint) {
        none++;
        continue;
      }
      if (!safeEndpoint(endpoint)) {
        log(`skip ${target}: endpoint ${endpoint} is a private address`);
        continue;
      }
      if (dryRun) {
        log(`would send ${source} -> ${target} via ${endpoint}`);
        sent++;
        continue;
      }
      const status = await send(endpoint, source, target);
      if (status >= 200 && status < 300) {
        log(`sent ${source} -> ${target} (${status})`);
        sent++;
      } else {
        warn(`${target} refused the mention from ${source} (HTTP ${status})`);
        failed++;
      }
    } catch (e) {
      log(`${target}: ${e.message}`);
      failed++;
    }
  }
}
await Promise.all(Array.from({ length: 4 }, worker));
log(`${dryRun ? "would send" : "sent"} ${sent}, no endpoint ${none}, failed ${failed}`);
