#!/usr/bin/env node
// Sends Webmentions for the links in pages that changed in this deploy, so the
// sites this one links to (and replies to, likes, bookmarks) get notified.
// Runs in .github/workflows/deploy-to-netlify.yml after `netlify deploy --prod`.
//
// Which pages changed comes from the sitemap, the same way scripts/indexnow.mjs
// does it: a page is a source when it is new, its <lastmod> (from git) moved, or
// it disappeared since the last run. Only individual entries are sources: pages
// with exactly one h-entry and a u-url pointing at the page itself, which
// leaves out the home page, section lists and /notes/.
// From each entry it takes the links between the start of e-content and the
// received-webmentions block, plus the reply/like/repost/bookmark targets.
// Links back to this site are skipped.
//
// The spec asks senders to also notify targets a page no longer links to, and
// the targets of a deleted page, so the receiver can drop the mention
// (https://www.w3.org/TR/webmention/#sending-webmentions-for-updated-posts).
// Each run writes every entry's targets to --targets-out; the next run reads
// them back with --previous-targets and sends to old and current targets alike.
//
//   node scripts/send-webmentions.mjs \
//     --previous .webmention/sitemap.xml --previous-targets .webmention/targets.json \
//     --current public/sitemap.xml --targets-out .webmention-next/targets.json
//
// Options:
//   --public <dir>  the built site (default public)
//   --dry-run       discover endpoints but POST nothing
//   --max-pages <n> bulk-edit limit (default 25). A sitewide front matter edit
//                   moves every lastmod, and re-sending thousands of mentions
//                   for it is noise. Past the limit only new pages are sent;
//                   edited and deleted ones are skipped for good, since the
//                   baseline still moves on. To send them anyway, run this
//                   locally with --force against the sitemap and targets from
//                   before the edit.
//   --force         ignore --max-pages
//
// With no usable --previous sitemap it sends nothing: the first run only
// records the baseline, so the whole archive isn't re-announced.
//
// Exit code is 0 even when some targets fail. A receiver being down is not a
// reason to re-send everything else on the next deploy.

import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { parseArgs } from "node:util";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

const { values: opts } = parseArgs({
  options: {
    previous: { type: "string" },
    "previous-targets": { type: "string" },
    current: { type: "string", default: "public/sitemap.xml" },
    "targets-out": { type: "string" },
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
const MAX_REDIRECTS = 10;
const MAX_HTML = 2 * 1024 * 1024; // enough to find a <link> in any <head>
const UA = "navendu.me webmention sender (+https://navendu.me/)";

const log = (msg) => console.log(`webmention: ${msg}`);
const warn = (msg) => console.log(`::warning title=Webmention::${msg}`);

const NAMED = { lt: "<", gt: ">", quot: '"', apos: "'", amp: "&", nbsp: " " };
const decodeEntities = (s) =>
  s.replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi, (m, dec, hex, name) => {
    if (dec || hex) {
      const cp = parseInt(dec ?? hex, dec ? 10 : 16);
      return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    }
    return NAMED[name.toLowerCase()] ?? m;
  });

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
    urls.set(decodeEntities(loc[1].trim()), lastmod ? lastmod[1].trim() : "");
  }
  return urls;
}

function readTargets(file) {
  if (!file || !existsSync(file)) return {};
  try {
    const t = JSON.parse(readFileSync(file, "utf8"));
    return t && typeof t === "object" && !Array.isArray(t) ? t : {};
  } catch {
    return {};
  }
}

// HTML scanning. Not a full parser, but tag-aware: a start tag runs to the
// first ">" outside a quoted value, and script/style/template bodies and
// comments are dropped first, so a "rel=webmention" or "class=u-url" inside a
// string or an attribute value is never read as markup.
const stripInert = (html) =>
  html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|template|textarea)\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/\1\s*>/gi, "");
// Every start tag is matched, then filtered by name: matching only <a> would
// let a scan begin inside another tag's quoted value, as in title="<a ...>".
const startTags = (html, names) => {
  const want = names && new Set(names.split("|"));
  return [...html.matchAll(/<([a-z][a-z0-9-]*)\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi)]
    .filter((m) => !want || want.has(m[1].toLowerCase()))
    .map((m) => ({ tag: m[0], index: m.index }));
};
function attrs(tag) {
  const out = {};
  // Only ">" goes: in href=/p/> the slash is part of the unquoted value, and a
  // lone self-closing "/" matches no attribute name below.
  const body = tag.replace(/^<[a-z0-9-]+/i, "").replace(/>$/, "");
  for (const m of body.matchAll(/([^\s"'<>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) {
    const name = m[1].toLowerCase();
    if (!(name in out)) out[name] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? "");
  }
  return out;
}
const tokens = (v) => (v || "").trim().split(/\s+/).filter(Boolean);
const sameDoc = (a, b) => {
  const x = new URL(a), y = new URL(b);
  x.hash = y.hash = "";
  return x.href === y.href;
};

// The outbound links of one built entry, or null when the page isn't an
// individual h-entry (lists, the about page).
function linksOf(rawHtml, pageUrl) {
  const html = stripInert(rawHtml);
  const all = startTags(html);
  // One h-entry, and a u-url pointing at this page. The footer h-card's u-url
  // (marked u-uid) is the home page's own URL, so it doesn't count.
  const isEntry = all.filter(({ tag }) => tokens(attrs(tag).class).includes("h-entry")).length === 1;
  const self = all.some(({ tag }) => {
    if (!/^<a\b/i.test(tag)) return false;
    const a = attrs(tag);
    const cls = tokens(a.class);
    if (!cls.includes("u-url") || cls.includes("u-uid") || !a.href) return false;
    try {
      return sameDoc(new URL(a.href, pageUrl).href, pageUrl);
    } catch {
      return false;
    }
  });
  if (!isEntry || !self) return null;

  const content = all.find(({ tag }) => tokens(attrs(tag).class).includes("e-content"));
  const start = content ? content.index : -1;
  let end = html.search(/\sid\s*=\s*["']?webmentions-container\b/i);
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
    out.add(u.href); // the fragment stays: receivers file post#a and post#b apart
  };
  for (const { tag, index } of startTags(html, "a")) {
    const a = attrs(tag);
    const inContent = start >= 0 && index > start && index < end;
    const response = tokens(a.class).some((c) => ["u-in-reply-to", "u-like-of", "u-repost-of", "u-bookmark-of"].includes(c));
    if (inContent || response) add(a.href);
  }
  return [...out].sort();
}

// Only public addresses. The runner can reach things the internet can't, and
// both the targets' pages and their endpoints come from other people's HTML.
function privateIP(ip) {
  if (isIP(ip) === 4) {
    const [a, b] = ip.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
      (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19));
  }
  const v6 = ip.toLowerCase();
  const mapped = v6.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/) || v6.match(/^64:ff9b::(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return privateIP(mapped[1]);
  if (/^::ffff:[0-9a-f]+:[0-9a-f]+$/.test(v6) || v6.startsWith("64:ff9b:")) return true; // hex-form mapped: reject
  return v6 === "::" || v6 === "::1" || /^f[cd]/.test(v6) || /^fe[89ab]/.test(v6) || /^ff/.test(v6);
}
async function assertPublic(url) {
  const u = new URL(url);
  if (!/^https?:$/.test(u.protocol)) throw new Error(`not http(s): ${url}`);
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost")) throw new Error(`private address: ${url}`);
  const addrs = isIP(host) ? [{ address: host }] : await lookup(host, { all: true, verbatim: true });
  if (!addrs.length || addrs.some((a) => privateIP(a.address))) throw new Error(`private address: ${url}`);
}

// GET with every redirect hop checked before it is followed.
async function get(url) {
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    await assertPublic(url);
    const res = await fetch(url, {
      redirect: "manual",
      headers: { "User-Agent": UA, Accept: "text/html,application/xhtml+xml" },
      signal: AbortSignal.timeout(TIMEOUT),
    });
    const loc = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && loc) {
      res.body?.cancel();
      url = new URL(loc, url).href;
      continue;
    }
    return { res, url };
  }
  throw new Error("too many redirects");
}

// Endpoint discovery, per https://www.w3.org/TR/webmention/#sender-discovers-receiver-webmention-endpoint:
// the Link header first, then the first <link> or <a> with rel=webmention in
// document order. Relative URLs resolve against the final URL after redirects.
async function discover(target) {
  const page = new URL(target);
  page.hash = "";
  const { res, url: base } = await get(page.href);
  for (const part of (res.headers.get("link") || "").split(/,(?=\s*<)/)) {
    const m = part.match(/<([^>]*)>(.*)/);
    const rel = m && m[2].match(/;\s*rel\s*=\s*(?:"([^"]*)"|([^;\s]+))/i);
    if (rel && tokens((rel[1] ?? rel[2]).toLowerCase()).includes("webmention")) {
      res.body?.cancel();
      return new URL(m[1], base).href;
    }
  }
  if (!/html/i.test(res.headers.get("content-type") || "")) {
    res.body?.cancel();
    return null;
  }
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
  const html = stripInert(Buffer.concat(chunks).toString("utf8"));
  for (const { tag } of startTags(html, "link|a")) {
    const a = attrs(tag);
    if ("href" in a && tokens(a.rel?.toLowerCase()).includes("webmention")) {
      return new URL(a.href, base).href; // href="" means the page itself
    }
  }
  return null;
}

async function send(endpoint, source, target) {
  await assertPublic(endpoint);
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

// --- what to send -----------------------------------------------------------

const current = readSitemap(opts.current);
if (!current) {
  warn(`cannot read ${opts.current}`);
  process.exit(1);
}

// Every current entry's targets: the next run's --previous-targets.
const currentTargets = {};
for (const url of current.keys()) {
  const path = decodeURIComponent(new URL(url).pathname);
  const file = join(opts.public, path, path.endsWith("/") ? "index.html" : "");
  if (!existsSync(file)) continue;
  const links = linksOf(readFileSync(file, "utf8"), url);
  if (links) currentTargets[url] = links;
}
if (opts["targets-out"]) {
  mkdirSync(dirname(opts["targets-out"]), { recursive: true });
  writeFileSync(opts["targets-out"], JSON.stringify(currentTargets, null, 1) + "\n");
}

const previous = readSitemap(opts.previous);
if (!previous) {
  log("no previous sitemap; recording the baseline and sending nothing");
  process.exit(0);
}
const previousTargets = readTargets(opts["previous-targets"]);

// Sources: entries now or before (an entry that became a list still owes its
// old targets an update). New = not in the previous sitemap at all.
const sources = new Map(); // url -> { kind, targets }
for (const [url, lastmod] of current) {
  if (previous.get(url) === lastmod) continue;
  if (!currentTargets[url] && !previousTargets[url]) continue;
  sources.set(url, { kind: previous.has(url) ? "edited" : "new" });
}
for (const url of Object.keys(previousTargets)) {
  if (!current.has(url)) sources.set(url, { kind: "deleted" });
}

const count = (k) => [...sources.values()].filter((s) => s.kind === k).length;
log(`${sources.size} changed entr${sources.size === 1 ? "y" : "ies"}: ${count("new")} new, ${count("edited")} edited, ${count("deleted")} deleted`);
if (sources.size > maxPages && !opts.force) {
  for (const [url, s] of sources) if (s.kind !== "new") sources.delete(url);
  if (sources.size > maxPages) {
    warn(`${sources.size} new entries, over --max-pages ${maxPages}; sending nothing (see --force in scripts/send-webmentions.mjs)`);
    process.exit(0);
  }
  warn(`over --max-pages ${maxPages}, so this looks like a bulk edit: sending for the ${sources.size} new entr${sources.size === 1 ? "y" : "ies"} only and skipping edited and deleted ones (see --force in scripts/send-webmentions.mjs)`);
}

const jobs = [];
for (const url of sources.keys()) {
  const targets = new Set([...(currentTargets[url] || []), ...(previousTargets[url] || [])]);
  for (const target of targets) jobs.push({ source: url, target });
}
log(`${jobs.length} target(s) to check`);

// --- send -------------------------------------------------------------------

const endpoints = new Map(); // page URL without fragment -> endpoint promise
let sent = 0, none = 0, failed = 0;
const queue = [...jobs];
async function worker() {
  for (let job = queue.shift(); job; job = queue.shift()) {
    const { source, target } = job;
    try {
      const key = target.split("#")[0];
      if (!endpoints.has(key)) endpoints.set(key, discover(target));
      const endpoint = await endpoints.get(key);
      if (!endpoint) {
        none++;
        continue;
      }
      if (dryRun) {
        await assertPublic(endpoint);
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
