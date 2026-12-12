import type { BrowserOptions } from '@sentry/react'

type SentryEnv = {
  MODE?: string
  VITE_SENTRY_DSN?: string
  VITE_APP_VERSION?: string
  VITE_API_BASE_URL?: string
  VITE_SENTRY_TRACES_SAMPLE_RATE?: string
}

const API_PATH_PROPAGATION_TARGET = /\/api(?:\/|$)/

export function createSentryOptions(env: SentryEnv): BrowserOptions {
  const dsn = env.VITE_SENTRY_DSN ?? ''
  const environment = env.MODE ?? 'development'
  const release = env.VITE_APP_VERSION ?? undefined
  const configuredRate = Number(env.VITE_SENTRY_TRACES_SAMPLE_RATE ?? (environment === 'production' ? 0.1 : 1))
  const tracesSampleRate = Number.isFinite(configuredRate) ? configuredRate : 0.1

  const apiBaseUrl = env.VITE_API_BASE_URL
  const propagationTargets: (string | RegExp)[] = ['localhost', API_PATH_PROPAGATION_TARGET]
  if (apiBaseUrl) {
    propagationTargets.push(apiBaseUrl)
  }

  return {
    dsn,
    environment,
    release,
    sendDefaultPii: false,
    tracesSampleRate,
    tracePropagationTargets: propagationTargets,
    replaysSessionSampleRate: 0.1,
    replaysOnErrorSampleRate: 1.0,
    enableLogs: true,
  }
}

/**
 * Environment variables that gate the build-time Sentry source-map upload.
 * The upload plugin is only enabled when every setting is present, so a build
 * without upload configuration never contacts a Sentry receiver.
 */
export type SentryUploadSettings = {
  SENTRY_AUTH_TOKEN?: string
  SENTRY_ORG?: string
  SENTRY_PROJECT?: string
}

export function hasSentryUploadCredentials(env: SentryUploadSettings): boolean {
  return Boolean(
    env.SENTRY_AUTH_TOKEN?.trim() && env.SENTRY_ORG?.trim() && env.SENTRY_PROJECT?.trim(),
  )
}

/**
 * Release identifiers shared by the uploaded source maps (`SENTRY_RELEASE`,
 * consumed by the Sentry bundler plugin) and the shipped browser runtime
 * (`VITE_APP_VERSION`, exposed as `import.meta.env.VITE_APP_VERSION`).
 *
 * Both must name the same tag: otherwise the maps are uploaded under a release
 * the delivered app never reports and source locations cannot be resolved.
 */
export type SentryReleaseResolution =
  | { status: 'resolved'; release: string | undefined }
  | { status: 'conflict'; sentryRelease: string; appVersion: string }

export function resolveSentryReleaseTag(env: {
  SENTRY_RELEASE?: string
  VITE_APP_VERSION?: string
}): SentryReleaseResolution {
  const sentryRelease = env.SENTRY_RELEASE?.trim() ?? ''
  const appVersion = env.VITE_APP_VERSION?.trim() ?? ''

  if (sentryRelease !== '' && appVersion !== '' && sentryRelease !== appVersion) {
    return { status: 'conflict', sentryRelease, appVersion }
  }

  return { status: 'resolved', release: sentryRelease || appVersion || undefined }
}

/**
 * A source-map directive embedded in a shipped text asset: either a
 * `//# sourceMappingURL=...` / `/*# sourceMappingURL=... *\/` comment or an
 * inline `data:` map. Plain occurrences of the string inside application code
 * (for example inside a bundled source-map library) are not directives.
 */
export type SourceMapDirective = {
  line: number
  column: number
  target: string
}

const SOURCE_MAP_DIRECTIVE_PATTERN = /(?:\/\/|\/\*)[#@][ \t]*sourceMappingURL[ \t]*=[ \t]*([^\s*]+)/gi

export function findSourceMapDirectives(content: string): SourceMapDirective[] {
  const directives: SourceMapDirective[] = []
  const pattern = new RegExp(SOURCE_MAP_DIRECTIVE_PATTERN.source, SOURCE_MAP_DIRECTIVE_PATTERN.flags)

  let match: RegExpExecArray | null
  while ((match = pattern.exec(content)) !== null) {
    const lineStart = content.lastIndexOf('\n', match.index) + 1
    const line = content.slice(0, match.index).split('\n').length
    directives.push({
      line,
      column: match.index - lineStart + 1,
      target: match[1] ?? '',
    })
  }

  return directives
}

