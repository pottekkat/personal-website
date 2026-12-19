#!/usr/bin/env node
// Sends Webmentions for the links in pages that changed in this deploy, so the
// sites this one links to (and replies to, likes, bookmarks) get notified.
// Runs in .github/workflows/deploy-to-netlify.yml after `netlify deploy --prod`.
//
// Which pages changed comes from public/webmention-sources.xml, a sitemap-shaped
// list of every rendered page (layouts/_default/index.webmentionsources.xml).
// It is sitemap.xml plus the pages kept out of it, such as the /links/
// bookmarks. The deploy workflow moves it out of public/ before the upload, so
// it is never published, and passes its new path as --current.
// Changes are found the way scripts/indexnow.mjs finds them: a page is a
// source when it is new, its <lastmod> moved, or it disappeared since the
// last run. Only individual entries are sources: pages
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
//     --previous .webmention/sources.xml --previous-targets .webmention/targets.json \
//     --current webmention-sources.xml --targets-out .webmention-next/targets.json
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
//   --all           treat every current entry as new, ignoring --previous
//   --only <prefix> only send from entries whose URL starts with <prefix>
//
// A one-off backfill, such as the /links/ bookmarks that existed before they
// had pages, runs locally against the built site once those pages are live:
//
//   node scripts/send-webmentions.mjs --all --force \
//     --only https://navendu.me/links/ [--dry-run]
//
// With no usable --previous file (and no --all) it sends nothing: the first run only
// records the baseline, so the whole archive isn't re-announced.
//
// Exit code is 0 even when some targets fail. A receiver being down is not a
// reason to re-send everything else on the next deploy.

import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { parseArgs } from "node:util";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import http from "node:http";
import https from "node:https";
import zlib from "node:zlib";
import { pipeline } from "node:stream";

const { values: opts } = parseArgs({
  options: {
    previous: { type: "string" },
    "previous-targets": { type: "string" },
    current: { type: "string", default: "public/webmention-sources.xml" },
    "targets-out": { type: "string" },
    public: { type: "string", default: "public" },
    "dry-run": { type: "boolean", default: false },
    "max-pages": { type: "string", default: "25" },
    force: { type: "boolean", default: false },
    all: { type: "boolean", default: false },
    only: { type: "string" },
  },
});
// A filtered run would write a targets file missing every other entry's
// targets, and the next run would lose their update notifications.
if (opts.only && opts["targets-out"]) {
  console.error("--only cannot be used with --targets-out");
  process.exit(2);
}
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

// HTML scanning, in one forward pass so the cost stays linear in the page
// size: target pages are other people's HTML, and a backtracking regex over 2MB
// of unclosed "<script" or '"' runs for minutes. Not a full parser, but it
// follows the tokenizer where it matters here:
// - a tag runs to the first ">" outside a quoted value; an unclosed quote or
//   tag swallows the rest of the page, as it does in a browser;
// - comments and the bodies of script, style, template, textarea and title
//   are skipped, so a "rel=webmention" in a string is never read as markup;
// - an "<a" inside another tag's attribute value is part of that value.
const RAW_TEXT = new Set(["script", "style", "template", "textarea", "title"]);
function scanTags(html) {
  const out = [];
  const name = /[a-z][a-z0-9-]*/iy;
  let lower = null;
  let i = 0;
  while ((i = html.indexOf("<", i)) !== -1) {
    if (html.startsWith("<!--", i)) {
      const e = html.indexOf("-->", i + 4);
      if (e === -1) break;
      i = e + 3;
      continue;
    }
    if (html[i + 1] === "!" || html[i + 1] === "?") {
      const e = html.indexOf(">", i); // <!doctype>, bogus comments
      if (e === -1) break;
      i = e + 1;
      continue;
    }
    const isEnd = html[i + 1] === "/";
    name.lastIndex = i + 1 + isEnd;
    const m = name.exec(html);
    if (!m) {
      i++;
      continue;
    }
    let k = name.lastIndex;
    while (k < html.length && html[k] !== ">") {
      if (html[k] === '"' || html[k] === "'") {
        const q = html.indexOf(html[k], k + 1);
        if (q === -1) k = html.length;
        else k = q + 1;
      } else k++;
    }
    if (k >= html.length) break;
    const tagName = m[0].toLowerCase();
    out.push({ name: isEnd ? "/" + tagName : tagName, tag: html.slice(i, k + 1), index: i });
    i = k + 1;
    if (!isEnd && RAW_TEXT.has(tagName)) {
      // ASCII-only folding keeps every offset valid in html: toLowerCase()
      // can change the length ("İ" becomes two code units).
      lower ??= html.replace(/[A-Z]+/g, (s) => s.toLowerCase());
      // The end tag is "</name" followed by whitespace, "/" or ">", so
      // "</scriptlet>" inside a script doesn't end it.
      let e = i;
      while ((e = lower.indexOf("</" + tagName, e)) !== -1) {
        const after = lower[e + 2 + tagName.length];
        if (after === undefined || after === ">" || after === "/" || WS.test(after)) break;
        e += 2;
      }
      if (e === -1) break;
      i = e; // its end tag is read next
    }
  }
  return out;
}
const startTags = (html, names) => {
  const want = names && new Set(names.split("|"));
  return scanTags(html).filter((t) => t.name[0] !== "/" && (!want || want.has(t.name)));
};
// Attributes of one start tag, first occurrence wins. A linear walk too, in
// the tokenizer's terms: an unquoted value runs to whitespace, so the slash in
// href=/p/> is part of the value.
const WS = /[\t\n\f\r ]/;
function attrs(tag) {
  const out = {};
  const n = tag.length - 1; // the closing ">"
  let i = 1;
  while (i < n && !WS.test(tag[i]) && tag[i] !== "/") i++; // the tag name
  while (i < n) {
    if (WS.test(tag[i]) || tag[i] === "/") {
      i++;
      continue;
    }
    const from = i++; // a leading "=" belongs to the name
    while (i < n && !WS.test(tag[i]) && tag[i] !== "/" && tag[i] !== "=") i++;
    const key = tag.slice(from, i).toLowerCase();
    let j = i;
    while (j < n && WS.test(tag[j])) j++;
    let value = "";
    if (tag[j] === "=") {
      j++;
      while (j < n && WS.test(tag[j])) j++;
      if (tag[j] === '"' || tag[j] === "'") {
        const e = tag.indexOf(tag[j], j + 1);
        const stop = e === -1 || e > n ? n : e;
        value = tag.slice(j + 1, stop);
        j = stop + 1;
      } else {
        const v = j;
        while (j < n && !WS.test(tag[j])) j++;
        value = tag.slice(v, j);
      }
      i = j;
    }
    if (!(key in out)) out[key] = decodeEntities(value);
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
  const html = rawHtml;
  const scanned = scanTags(html);
  const all = scanned.filter((t) => t.name[0] !== "/");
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
  const stop =
    all.find((t) => t.index > start && attrs(t.tag).id === "webmentions-container") ||
    scanned.find((t) => t.index > start && t.name === "/article");
  const end = stop ? stop.index : html.length;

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
  for (const { tag, index } of all.filter((t) => t.name === "a")) {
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
// The addresses a URL's host resolves to, all of them public, or an error.
async function publicAddresses(url) {
  const u = new URL(url);
  if (!/^https?:$/.test(u.protocol)) throw new Error(`not http(s): ${url}`);
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost")) throw new Error(`private address: ${url}`);
  const addrs = isIP(host) ? [{ address: host, family: isIP(host) }] : await lookup(host, { all: true, verbatim: true });
  if (!addrs.length || addrs.some((a) => privateIP(a.address))) throw new Error(`private address: ${url}`);
  return addrs;
}

// One HTTP request, connected only to addresses publicAddresses() checked.
// fetch() would resolve the name again when it connects, and a DNS answer
// that changes in between (rebinding) could point that second lookup at the
// runner's own network. Passing the checked list as `lookup` means the socket
// never asks DNS again; the Host header and the TLS name (SNI and certificate
// check) still come from the URL. Redirects are not followed here.
async function request(url, { method = "GET", headers = {}, body } = {}) {
  const addrs = await publicAddresses(url);
  const u = new URL(url);
  const pinned = (hostname, options, cb) => {
    if (typeof options === "function") [cb, options] = [options, {}];
    const list = options.family ? addrs.filter((a) => a.family === options.family) : addrs;
    if (!list.length) return cb(Object.assign(new Error(`no address for ${hostname}`), { code: "ENOTFOUND" }));
    if (options.all) cb(null, list); // net's happy-eyeballs connect asks for all of them
    else cb(null, list[0].address, list[0].family);
  };
  return new Promise((resolve, reject) => {
    const req = (u.protocol === "https:" ? https : http).request(u, {
      method,
      headers: { "User-Agent": UA, ...headers },
      lookup: pinned,
      signal: AbortSignal.timeout(TIMEOUT),
    });
    req.on("response", resolve);
    req.on("error", reject);
    req.end(body);
  });
}

// GET with every redirect hop checked before it is followed.
async function get(url) {
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await request(url, {
      headers: { Accept: "text/html,application/xhtml+xml", "Accept-Encoding": "gzip, deflate, br" },
    });
    const loc = res.headers.location;
    if (res.statusCode >= 300 && res.statusCode < 400 && loc) {
      res.destroy();
      url = new URL(loc, url).href;
      continue;
    }
    return { res, url };
  }
  throw new Error("too many redirects");
}

const DECODERS = {
  identity: true,
  gzip: zlib.createGunzip,
  "x-gzip": zlib.createGunzip,
  deflate: zlib.createInflate,
  br: zlib.createBrotliDecompress,
};

// Endpoint discovery, per https://www.w3.org/TR/webmention/#sender-discovers-receiver-webmention-endpoint:
// the Link header first, then the first <link> or <a> with rel=webmention in
// document order. Relative URLs resolve against the final URL after redirects.
async function discover(target) {
  const page = new URL(target);
  page.hash = "";
  const { res, url: base } = await get(page.href);
  for (const part of [res.headers.link || ""].flat().join(",").split(/,(?=\s*<)/)) {
    const m = part.match(/<([^>]*)>(.*)/);
    const rel = m && m[2].match(/;\s*rel\s*=\s*(?:"([^"]*)"|([^;\s]+))/i);
    if (rel && tokens((rel[1] ?? rel[2]).toLowerCase()).includes("webmention")) {
      res.destroy();
      return new URL(m[1], base).href;
    }
  }
  if (!/html/i.test(res.headers["content-type"] || "")) {
    res.destroy();
    return null;
  }
  // http.request hands back the bytes as sent, so a compressed page is
  // decoded here. MAX_HTML counts decoded bytes, which also caps a small
  // compressed body that expands to gigabytes.
  const decoder = DECODERS[(res.headers["content-encoding"] || "identity").trim().toLowerCase()];
  if (!decoder) {
    res.destroy();
    return null;
  }
  // pipeline, not pipe: pipe leaves the decoder open when the response
  // errors or closes early, and the loop below would wait forever.
  const body = decoder === true ? res : pipeline(res, decoder(), () => {});
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of body) {
      chunks.push(chunk);
      size += chunk.length;
      if (size >= MAX_HTML) break;
    }
  } finally {
    body.destroy();
    res.destroy();
  }
  for (const { tag } of startTags(Buffer.concat(chunks).toString("utf8"), "link|a")) {
    const a = attrs(tag);
    if ("href" in a && tokens(a.rel?.toLowerCase()).includes("webmention")) {
      return new URL(a.href, base).href; // href="" means the page itself
    }
  }
  return null;
}

async function send(endpoint, source, target) {
  const res = await request(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ source, target }).toString(),
  });
  res.destroy();
  return res.statusCode;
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

const previous = opts.all ? new Map() : readSitemap(opts.previous);
if (!previous) {
  log("no previous sources file; recording the baseline and sending nothing");
  process.exit(0);
}
const previousTargets = opts.all ? {} : readTargets(opts["previous-targets"]);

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
if (opts.only) for (const url of sources.keys()) if (!url.startsWith(opts.only)) sources.delete(url);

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
        await publicAddresses(endpoint);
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
