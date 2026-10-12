#!/usr/bin/env node
// Builds the web UI for Tizen: a `vite build` with relative asset paths (base: './'), since the
// app is loaded from file:// inside the .wgt rather than served by the Mac over HTTP, plus the
// Tizen widget config and icon copied alongside it. Run via `npm run tizen:build`.
// Only this build loads Samsung's `$WEBAPIS/webapis/webapis.js` (webapis.avplay — the native
// player used for original-quality playback); the browser build never references it.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import react from '@vitejs/plugin-react'

const root = fileURLToPath(new URL('..', import.meta.url))
const webRoot = path.join(root, 'web')
const outDir = path.join(root, 'dist-tizen')

fs.rmSync(outDir, { recursive: true, force: true })

const WEBAPIS_SRC = '$WEBAPIS/webapis/webapis.js'

/** Injects the classic (non-module) webapis.js script; module scripts run after it. */
const tizenWebapis = {
  name: 'tizen-webapis',
  transformIndexHtml: () => [{ tag: 'script', attrs: { src: WEBAPIS_SRC }, injectTo: 'head-prepend' }],
}

await build({
  root: webRoot,
  base: './',
  plugins: [react(), tizenWebapis],
  build: { outDir, emptyOutDir: true },
})

fs.copyFileSync(path.join(root, 'tizen', 'config.xml'), path.join(outDir, 'config.xml'))
fs.copyFileSync(path.join(root, 'tizen', 'icon.png'), path.join(outDir, 'icon.png'))

console.log(`Tizen build ready at ${path.relative(root, outDir)}/`)

// Keep a lightweight self-check so a broken build fails loudly here instead of only on the TV.
const indexHtml = fs.readFileSync(path.join(outDir, 'index.html'), 'utf8')
if (!indexHtml.includes(`<script src="${WEBAPIS_SRC}"></script>`)) {
  throw new Error('index.html is missing the webapis.js script — AVPlay would be unavailable on the TV')
}
if (/(src|href)="\//.test(indexHtml)) {
  console.warn('warning: index.html still references an absolute ("/") path — it will not load over file://')
}
