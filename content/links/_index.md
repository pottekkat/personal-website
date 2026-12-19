---
title: "Links"
description: "Automatically updated list of links I find interesting enough to save."
outputs:
  - HTML
  - RSS
build:
  render: always
  list: always
# Each saved link is a bookmark page: rendered so it can send a webmention,
# but kept out of search engines and sitemap.xml. The webmention sender finds
# these pages through webmention-sources.xml instead.
cascade:
  - target:
      kind: page
    params:
      robotsNoIndex: true
    sitemap:
      disable: true
---

A continuously evolving collection of articles, research papers, tweets, and videos I find interesting.
