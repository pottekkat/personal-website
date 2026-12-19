import {
    enableDevelopmentMode,
    registerCardImage,
    registerCardDescription,
    registerCardFooter,
    registerPanelView,
    registerCustomField
  } from "https://cdn.jsdelivr.net/npm/@frontmatter/extensibility/+esm";

// enableDevelopmentMode();

registerCardImage(async (filePath, metadata) => {
  const image = metadata.fmPreviewImage ? metadata.fmPreviewImage : `${metadata.fmWebviewUrl}/static/images/preview.png`;
  return `<img src="${image}" alt="${metadata.title}" style="width: 100%; height: auto; object-fit: cover;" />`;
});

// Book files have no summary in front matter; layouts/partials/summary.html
// builds it from the reading status. This builds the same text for the
// dashboard card, so change the wording in both places. Returning undefined
// keeps Front Matter's own description for every other card.
const bookSummaries = {
  "want to read": (book) => `On my reading list: ${book}.`,
  "reading": (book) => `Currently reading ${book}.`,
  "paused": (book) => `Paused partway through ${book}.`,
  "abandoned": (book) => `Stopped reading ${book}.`,
};
const escapeHtml = (text) =>
  String(text).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

registerCardDescription(async (filePath, metadata) => {
  if (!metadata.bookMeta || metadata.summary) {
    return undefined;
  }
  const author = metadata.bookMeta.author ? ` by ${metadata.bookMeta.author}` : "";
  const book = `\u201c${metadata.title}\u201d${author}`;
  const summary = bookSummaries[String(metadata.status || "").toLowerCase()];
  return escapeHtml(summary ? summary(book) : `Review of ${book}.`);
});
