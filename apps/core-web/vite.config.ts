import fs from 'node:fs/promises'
import { existsSync, renameSync } from 'node:fs'
import path from 'node:path'
import react from '@vitejs/plugin-react'
import { configDefaults, defineConfig } from 'vitest/config'
import { loadEnv } from 'vite'
import type { Plugin } from 'vite'
import tailwindcss from '@tailwindcss/vite'
import { sentryVitePlugin } from '@sentry/vite-plugin'
import {
  findSourceMapDirectives,
  hasSentryUploadCredentials,
  resolveSentryReleaseTag,
} from './src/sentry/config.ts'

// Production source maps are uploaded by Cloud Build under the git tag release.
// The same tag is injected into the browser bundle via VITE_APP_VERSION so the
// uploaded maps and the shipped runtime release always line up.
const configDir = import.meta.dirname
const distDir = path.resolve(configDir, 'dist')
const backupDir = path.resolve(configDir, `.dist-backup-${process.pid}-${Date.now()}`)

type SentryUploadState = {
  uploadError: Error | null
}

const PUBLISHED_TEXT_EXTENSIONS = new Set(['.html', '.js', '.mjs', '.cjs', '.css'])

async function walkFiles(directory: string): Promise<string[]> {
  const files: string[] = []
  if (!existsSync(directory)) return files

  async function walk(current: string): Promise<void> {
    const entries = await fs.readdir(current, { withFileTypes: true })
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name)
      if (entry.isDirectory()) {
        await walk(fullPath)
      } else if (entry.isFile()) {
        files.push(fullPath)
      }
    }
  }

  await walk(directory)
  return files
}

async function removeSourceMapFiles(directory: string): Promise<string[]> {
  const removed: string[] = []
  for (const file of await walkFiles(directory)) {
    if (file.endsWith('.map')) {
      await fs.rm(file, { force: true })
      removed.push(path.relative(directory, file))
    }
  }
  return removed
}

async function findPublishedMapReferences(directory: string): Promise<string[]> {
  const leaks: string[] = []
  for (const file of await walkFiles(directory)) {
    if (!PUBLISHED_TEXT_EXTENSIONS.has(path.extname(file).toLowerCase())) continue
    const content = await fs.readFile(file, 'utf8')
    for (const directive of findSourceMapDirectives(content)) {
      leaks.push(`${path.relative(directory, file)}:${directive.line}:${directive.column} -> ${directive.target}`)
    }
  }
  return leaks
}

async function hasResidualMapFiles(directory: string): Promise<string[]> {
  return (await walkFiles(directory))
    .filter((file) => file.endsWith('.map'))
    .map((file) => path.relative(directory, file))
}

/**
 * The promoted site must be a complete Vite build: index.html exists and every
 * script/style URL it references was emitted. This keeps a failed or truncated
 * build from ever replacing the last known-good publication.
 */
async function isCompletePublishedSite(directory: string): Promise<boolean> {
  const indexHtml = path.join(directory, 'index.html')
  if (!existsSync(indexHtml)) return false

  const html = await fs.readFile(indexHtml, 'utf8')
  const referenced = [...html.matchAll(/(?:src|href)="(\/[^"]+)"/g)].map((match) => match[1])
  if (referenced.length === 0) return false

  for (const urlPath of referenced) {
    const assetPath = path.join(directory, urlPath.split('?')[0]!)
    if (!existsSync(assetPath)) return false
    const stat = await fs.stat(assetPath)
    if (!stat.isFile() || stat.size === 0) return false
  }
  return true
}

async function restorePreviousPublication(backedUp: boolean): Promise<void> {
  // Discard the rejected/incomplete build that Vite wrote into dist.
  await fs.rm(distDir, { recursive: true, force: true })
  if (backedUp && existsSync(backupDir)) {
    // Put the previous successful build back byte-for-byte (same filesystem).
    await fs.rename(backupDir, distDir)
  }
}

/**
 * Guarantees the publishable `dist` directory never carries source maps and
 * that a failed source-map upload (or any incomplete build) cannot replace the
 * previous good site. The previous `dist` is moved aside in `buildStart`, which
 * runs before Vite's prepare-out-dir hook empties `dist` in `renderStart`.
 */
function createDistPublicationPlugin(options: {
  enabled: boolean
  state: SentryUploadState
}): Plugin {
  let previousDistBackedUp = false

  return {
    name: 'core-web-dist-publication',
    buildStart() {
      if (!options.enabled) return
      if (existsSync(distDir)) {
        renameSync(distDir, backupDir)
        previousDistBackedUp = true
      }
    },
    async closeBundle() {
      if (!options.enabled) return

      if (options.state.uploadError) {
        await restorePreviousPublication(previousDistBackedUp)
        // Re-throw so `vite build` exits non-zero even if the upload hook's
        // rejection was observed independently of this plugin.
        throw options.state.uploadError
      }

      if (!(await isCompletePublishedSite(distDir))) {
        await restorePreviousPublication(previousDistBackedUp)
        throw new Error(
          'core-web build output is incomplete; the previous publishable dist was restored and no new site was published',
        )
      }

      // Maps were needed for the Sentry upload above; they must not be shipped.
      await removeSourceMapFiles(distDir)

      const mapReferences = await findPublishedMapReferences(distDir)
      if (mapReferences.length > 0) {
        await restorePreviousPublication(previousDistBackedUp)
        throw new Error(
          `Refusing to publish source-map references in delivered assets:\n${mapReferences.join('\n')}`,
        )
      }

      const residualMaps = await hasResidualMapFiles(distDir)
      if (residualMaps.length > 0) {
        await restorePreviousPublication(previousDistBackedUp)
        throw new Error(`Refusing to publish residual source map files: ${residualMaps.join(', ')}`)
      }

      if (previousDistBackedUp) {
        await fs.rm(backupDir, { recursive: true, force: true })
      }
    },
  }
}

export default defineConfig(({ command, mode }) => {
  const env = loadEnv(mode, configDir, '')
  const apiProxyTarget = env.VITE_API_PROXY_TARGET || 'http://127.0.0.1:3000'

  // Without all three upload settings the Sentry plugin is not loaded at all:
  // the build still succeeds and no receiver receives anything.
  const hasUploadCredentials = hasSentryUploadCredentials(process.env)
  const releaseResolution = resolveSentryReleaseTag(process.env)
  if (releaseResolution.status === 'conflict') {
    throw new Error(
      `SENTRY_RELEASE (${releaseResolution.sentryRelease}) and VITE_APP_VERSION (${releaseResolution.appVersion}) ` +
        'must be set to the same release tag so uploaded source maps match the shipped application.',
    )
  }

  const sentryUploadState: SentryUploadState = { uploadError: null }
  const publicationPlugin = createDistPublicationPlugin({
    enabled: command === 'build',
    state: sentryUploadState,
  })

  return {
    plugins: [
      react(),
      tailwindcss(),
      publicationPlugin,
      ...(hasUploadCredentials
        ? [
            sentryVitePlugin({
              org: process.env.SENTRY_ORG!.trim(),
              project: process.env.SENTRY_PROJECT!.trim(),
              authToken: process.env.SENTRY_AUTH_TOKEN!.trim(),
              // Honors a local Sentry-compatible receiver via SENTRY_URL.
              url: process.env.SENTRY_URL || undefined,
              release: { name: releaseResolution.release },
              // The bundler plugin otherwise logs upload failures and keeps the
              // build green. Re-throwing makes a rejected map batch fail the
              // build so Hosting cannot publish the result.
              errorHandler(error: Error) {
                sentryUploadState.uploadError = error
                throw error
              },
            }),
          ]
        : []),
    ],
    build: {
      // Hidden maps are generated for the Sentry upload only; the publication
      // plugin deletes them (and verifies no mapping references remain) before
      // dist is considered publishable.
      sourcemap: 'hidden',
      chunkSizeWarningLimit: 750,
    },
    resolve: {
      alias: {
        '@': path.resolve(configDir, './src'),
      },
    },
    test: {
      environment: 'jsdom',
      setupFiles: './src/test/setup.ts',
      exclude: [...configDefaults.exclude, 'e2e/**'],
    },
    server: {
      proxy: {
        '/socket.io': {
          target: apiProxyTarget,
          ws: true,
          rewrite: (socketPath) => socketPath.replace(/^\/socket\.io/, '/api/socket.io'),
        },
        '/api': {
          target: apiProxyTarget,
          changeOrigin: true,
          ws: true,
        },
      },
    },
  }
})
