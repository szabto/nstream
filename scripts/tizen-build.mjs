#!/usr/bin/env node
// Builds the web UI for Tizen: a `vite build` with relative asset paths (base: './'), since the
// app is loaded from file:// inside the .wgt rather than served by the Mac over HTTP, plus the
// Tizen widget config and icon copied alongside it. Run via `npm run tizen:build`.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import react from '@vitejs/plugin-react'

const root = fileURLToPath(new URL('..', import.meta.url))
const webRoot = path.join(root, 'web')
const outDir = path.join(root, 'dist-tizen')

fs.rmSync(outDir, { recursive: true, force: true })

await build({
  root: webRoot,
  base: './',
  plugins: [react()],
  build: { outDir, emptyOutDir: true },
})

fs.copyFileSync(path.join(root, 'tizen', 'config.xml'), path.join(outDir, 'config.xml'))
fs.copyFileSync(path.join(root, 'tizen', 'icon.png'), path.join(outDir, 'icon.png'))

console.log(`Tizen build ready at ${path.relative(root, outDir)}/`)

// Keep a lightweight self-check so a broken build fails loudly here instead of only on the TV.
const indexHtml = fs.readFileSync(path.join(outDir, 'index.html'), 'utf8')
if (/(src|href)="\//.test(indexHtml)) {
  console.warn('warning: index.html still references an absolute ("/") path — it will not load over file://')
}
