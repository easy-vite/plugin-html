import { createRewire } from '../htmlPlugin'
import { describe, test, expect } from 'vitest'

const route = {
  filename: 'other.html',
  template: 'public/other.html',
}

const resolve = (to: (ctx: { parsedUrl: { path: string } }) => string, path: string) =>
  to({
    parsedUrl: {
      path,
    },
  })

describe('createRewire test.', () => {
  test('matches both the short filename and the template path.', () => {
    const { from } = createRewire(route, '/', [], [])
    expect(from.test('/other.html')).toBe(true)
    expect(from.test('/public/other.html')).toBe(true)
    expect(from.test('/anything-else')).toBe(false)
  })

  test('resolves root and unmatched paths to the template.', () => {
    const { to } = createRewire(route, '/', [], [])
    expect(resolve(to, '/')).toBe('/public/other.html')
    expect(resolve(to, '/other.html')).toBe('/public/other.html')
  })

  test('prefixes the template path with a non-root base.', () => {
    const { to } = createRewire(route, '/app/', [], [])
    expect(resolve(to, '/app/other.html')).toBe('/app/public/other.html')
  })

  // Regression: `startsWith` let a client route like `/apifoo` masquerade as
  // the `/api` proxy and skip the history fallback entirely.
  test('proxy URLs pass through, with a path boundary.', () => {
    const { to } = createRewire(route, '/', ['/api'], [])
    expect(resolve(to, '/api/users')).toBe('/api/users')
    expect(resolve(to, '/apifoo')).toBe('/public/other.html')
  })

  test('static prefixes pass through, with a path boundary.', () => {
    const { to } = createRewire(route, '/', [], ['/static'])
    expect(resolve(to, '/static/app.js')).toBe('/static/app.js')
    expect(resolve(to, '/staticfoo')).toBe('/public/other.html')
  })

  test('trailing slashes in a prefix are ignored.', () => {
    const { to } = createRewire(route, '/', ['/api/'], ['/static/'])
    expect(resolve(to, '/api/users')).toBe('/api/users')
    expect(resolve(to, '/static/app.js')).toBe('/static/app.js')
  })

  // Regression: a `./` prefixed template used to build `/. /pages/...`,
  // which never matched the real URL.
  test('a normalized template matches its real path.', () => {
    const { from, to } = createRewire(
      {
        filename: 'about.html',
        template: 'pages/about.html',
      },
      '/',
      [],
      [],
    )
    expect(from.test('/pages/about.html')).toBe(true)
    expect(resolve(to, '/pages/about.html')).toBe('/pages/about.html')
  })

  test('the catch-all rule matches every path.', () => {
    const { from } = createRewire(route, '/', [], [], {
      catchAll: true,
    })
    expect(from.test('/deep/client/route')).toBe(true)
  })
})
