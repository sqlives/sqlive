---
layout: home

hero:
  name: SQLive
  text: Live queries for SQLite
  tagline: A document store on SQLite whose query results stay current as writes commit. In the browser, on Node and on React Native.
  image:
    src: /logo.svg
    alt: SQLive logo
  actions:
    - theme: brand
      text: Get started
      link: /guide/getting-started
    - theme: alt
      text: What is SQLive?
      link: /guide/
    - theme: alt
      text: Try the example
      link: /example/
      target: _self

features:
  - title: Live queries that rarely ask the database
    details: A committed write is applied to every live result in memory. SQL runs again only when a row from outside the page has to move in.
  - title: Stable object identity
    details: Rows a write did not touch keep their object, so memoised list rows skip rendering.
  - title: Real SQLite indexes
    details: A sorted, limited list costs the same on a thousand rows or a million, including filters on array fields.
  - title: Group commit
    details: Writes issued while a transaction is in flight share the next one, without the caller batching on purpose.
  - title: One database, many tabs
    details: In the browser, one tab holds the OPFS database and the others go through it. Live queries in every tab follow the writes of all of them.
  - title: No framework, no dependencies
    details: Live queries expose subscribe and getSnapshot, which is all a React, Vue or Svelte binding needs.
---

::: warning Work in progress
Nothing is published yet and the API will change.
:::
