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
// and a block list. Anything else (a flow list with items, a plain string)
// fails, so a hand-written value is never mangled. A URL already listed is a
// no-op. Exits 0 and prints "added" or "present".

import { readFileSync, writeFileSync } from "node:fs";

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
const key = lines.findIndex((l, i) => i > 0 && i < end && /^syndication\s*:/.test(l));

if (key < 0) {
  lines.splice(end, 0, "syndication:", item);
} else {
  const value = lines[key].replace(/^syndication\s*:/, "").replace(/\s+#.*$/, "").trim();
  if (value !== "" && value !== "[]") {
    throw new Error(`${file}: syndication is "${value}", not a block list; add ${url} by hand`);
  }
  // The list runs over the indented "- " lines that follow the key.
  let last = key;
  for (let i = key + 1; i < end && /^\s+-\s/.test(lines[i]); i++) {
    last = i;
    const listed = lines[i].replace(/^\s+-\s*/, "").replace(/^["']|["']$/g, "");
    if (listed === url) {
      console.log("present");
      process.exit(0);
    }
  }
  lines[key] = "syndication:";
  lines.splice(last + 1, 0, item);
}

writeFileSync(file, lines.join(eol));
console.log("added");
