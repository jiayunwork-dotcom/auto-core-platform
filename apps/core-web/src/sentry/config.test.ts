import { describe, expect, it } from 'vitest'
import {
  createSentryOptions,
  findSourceMapDirectives,
  hasSentryUploadCredentials,
  resolveSentryReleaseTag,
} from './config'

describe('createSentryOptions', () => {
  it('builds options from provided env values', () => {
    const options = createSentryOptions({
      MODE: 'production',
      VITE_SENTRY_DSN: 'https://public@example.ingest.sentry.io/123',
      VITE_APP_VERSION: 'core-web@1.2.3',
      VITE_API_BASE_URL: 'https://api.example.com',
    })

    expect(options.dsn).toBe('https://public@example.ingest.sentry.io/123')
    expect(options.environment).toBe('production')
    expect(options.release).toBe('core-web@1.2.3')
    expect(options.sendDefaultPii).toBe(false)
    expect(options.tracesSampleRate).toBe(0.1)
    expect(options.tracePropagationTargets).toEqual([
      'localhost',
      /\/api(?:\/|$)/,
      'https://api.example.com',
    ])
    expect(options.replaysSessionSampleRate).toBe(0.1)
    expect(options.replaysOnErrorSampleRate).toBe(1)
    expect(options.enableLogs).toBe(true)
  })

  it('falls back to safe defaults when optional env is absent', () => {
    const options = createSentryOptions({})

    expect(options.dsn).toBe('')
    expect(options.environment).toBe('development')
    expect(options.release).toBeUndefined()
    expect(options.tracesSampleRate).toBe(1)
  })

  it('does not add an empty API base URL to trace propagation targets', () => {
    const options = createSentryOptions({
      MODE: 'production',
      VITE_API_BASE_URL: '',
    })

    expect(options.tracePropagationTargets).toEqual(['localhost', /\/api(?:\/|$)/])
  })
})

describe('hasSentryUploadCredentials', () => {
  it('enables the upload plugin only when token, org and project are all set', () => {
    expect(
      hasSentryUploadCredentials({
        SENTRY_AUTH_TOKEN: 'token',
        SENTRY_ORG: 'org',
        SENTRY_PROJECT: 'project',
      }),
    ).toBe(true)
  })

  it.each([
    {},
    { SENTRY_AUTH_TOKEN: 'token' },
    { SENTRY_ORG: 'org', SENTRY_PROJECT: 'project' },
    { SENTRY_AUTH_TOKEN: '', SENTRY_ORG: 'org', SENTRY_PROJECT: 'project' },
    { SENTRY_AUTH_TOKEN: 'token', SENTRY_ORG: '  ', SENTRY_PROJECT: 'project' },
  ])('treats incomplete or blank upload settings as disabled: %#', (env) => {
    expect(hasSentryUploadCredentials(env)).toBe(false)
  })
})

describe('resolveSentryReleaseTag', () => {
  it('accepts the same tag in SENTRY_RELEASE and VITE_APP_VERSION', () => {
    expect(
      resolveSentryReleaseTag({ SENTRY_RELEASE: 'core-web-v1.2.3', VITE_APP_VERSION: 'core-web-v1.2.3' }),
    ).toEqual({ status: 'resolved', release: 'core-web-v1.2.3' })
  })

  it('falls back to either identifier when the other is absent', () => {
    expect(resolveSentryReleaseTag({ SENTRY_RELEASE: 'tag-a' })).toEqual({
      status: 'resolved',
      release: 'tag-a',
    })
    expect(resolveSentryReleaseTag({ VITE_APP_VERSION: 'tag-b' })).toEqual({
      status: 'resolved',
      release: 'tag-b',
    })
    expect(resolveSentryReleaseTag({})).toEqual({ status: 'resolved', release: undefined })
  })

  it('trims surrounding whitespace', () => {
    expect(
      resolveSentryReleaseTag({ SENTRY_RELEASE: '  tag-x  ', VITE_APP_VERSION: 'tag-x' }),
    ).toEqual({ status: 'resolved', release: 'tag-x' })
  })

  it('reports a conflict when the upload and runtime tags differ', () => {
    expect(
      resolveSentryReleaseTag({ SENTRY_RELEASE: 'tag-a', VITE_APP_VERSION: 'tag-b' }),
    ).toEqual({ status: 'conflict', sentryRelease: 'tag-a', appVersion: 'tag-b' })
  })
})

describe('findSourceMapDirectives', () => {
  it('detects a JavaScript sourceMappingURL comment with its target', () => {
    const content = 'const value = 1;\n//# sourceMappingURL=index-abc.js.map\n'
    expect(findSourceMapDirectives(content)).toEqual([
      { line: 2, column: 1, target: 'index-abc.js.map' },
    ])
  })

  it('detects a CSS block-comment mapping URL', () => {
    const content = 'body{color:red}\n/*# sourceMappingURL=index-def.css.map */'
    expect(findSourceMapDirectives(content)).toEqual([
      { line: 2, column: 1, target: 'index-def.css.map' },
    ])
  })

  it('detects an inline data-URI map reference', () => {
    const content = '//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozfQ=='
    const directives = findSourceMapDirectives(content)
    expect(directives).toHaveLength(1)
    expect(directives[0]?.target.startsWith('data:application/json;base64,')).toBe(true)
  })

  it('does not flag the bare string inside application code', () => {
    const content = 'const marker = "sourceMappingURL";\nconst other = 1\n'
    expect(findSourceMapDirectives(content)).toEqual([])
  })

  it('finds directives in minified single-line assets', () => {
    const content = 'var a=1;var b=2;//# sourceMappingURL=PurchaseBillForm-chunk.js.map'
    const directives = findSourceMapDirectives(content)
    expect(directives).toHaveLength(1)
    expect(directives[0]?.line).toBe(1)
    expect(directives[0]?.target).toBe('PurchaseBillForm-chunk.js.map')
  })
})
