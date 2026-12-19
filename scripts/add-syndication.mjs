// Adds a syndication URL to a content file's front matter:
//
//   node scripts/add-syndication.mjs content/notes/x.md https://floss.social/@pottekkat/123
//
// The Bridgy POSSE job in update-and-deploy.yml runs this with the URL Bridgy
// returns for each published note, so the note page gets its u-syndication
// links (layouts/partials/syndication.html).
//
// It edits the YAML as text rather than parsing and re-dumping it, so the rest
// of the front matter keeps its exact formatting and the diff is one or two
// lines. It handles a missing key, an empty "syndication:" or "syndication: []",
// and a block list written the way this script writes one: two-space indent,
// one URL per item. Anything else (a flow list with items, a plain string, a
// quoted key, another indent, a multi-line item) fails without writing, so a
// hand-written value is never mangled. A URL already listed is a no-op.
// Exits 0 and prints "added" or "present".

import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";

const [file, url] = process.argv.slice(2);
if (!file || !/^https:\/\/\S+$/.test(url || "")) {
  console.error("usage: add-syndication.mjs <file> <https-url>");
  process.exit(2);
}

const text = readFileSync(file, "utf8");
const eol = text.includes("\r\n") ? "\r\n" : "\n";
const lines = text.split(eol);
if (lines[0] !== "---") throw new Error(`${file}: no YAML front matter`);
const end = lines.indexOf("---", 1);
if (end < 0) throw new Error(`${file}: front matter is not closed`);

const item = `  - ${JSON.stringify(url)}`;
const fail = (why) => {
  throw new Error(`${file}: ${why}; add ${url} by hand`);
};
const front = lines.slice(1, end);
if (front.some((l) => /^["']syndication["']\s*:/.test(l))) fail("syndication has a quoted key");
const key = lines.findIndex((l, i) => i > 0 && i < end && /^syndication\s*:/.test(l));

if (key < 0) {
  lines.splice(end, 0, "syndication:", item);
} else {
  const value = lines[key].replace(/^syndication\s*:/, "").replace(/\s+#.*$/, "").trim();
  if (value !== "" && value !== "[]") fail(`syndication is "${value}", not a block list`);
  // The value runs over every following line that is indented, blank, a
  // comment or a "-" item at the key's own column (an indentless list). Each
  // item must be a single line at two spaces, or the edit could break the YAML.
  let last = key;
  for (let i = key + 1; i < end && /^(\s|-|#|$)/.test(lines[i]); i++) {
    if (lines[i].trim() === "" || lines[i].trim().startsWith("#")) continue;
    const m = lines[i].match(/^ {2}- (?:"([^"\\]*)"|'([^']*)'|([^\s"'#][^\s#]*))\s*$/);
    if (!m || value === "[]") fail(`syndication line ${i + 1} is not a simple list item`);
    last = i;
    if ((m[1] ?? m[2] ?? m[3]) === url) {
      console.log("present");
      process.exit(0);
    }
  }
  lines[key] = "syndication:";
  lines.splice(last + 1, 0, item);
}

// Write a sibling and rename it over the note, so a failed write can't leave
// a truncated note for the workflow to commit.
const tmp = `${file}.syndication-tmp`;
try {
  writeFileSync(tmp, lines.join(eol));
  renameSync(tmp, file);
} catch (err) {
  rmSync(tmp, { force: true });
  throw err;
}
console.log("added");
