import type { IndexHtmlTransformContext, PluginOption, ResolvedConfig } from 'vite'
import type { InjectOptions, PageOption, Pages, UserOptions } from './typing'
import ejs from 'ejs'
import { loadEnv, normalizePath } from 'vite'
import { parse } from 'node-html-parser'
import path from 'node:path'
import { glob } from 'tinyglobby'
import history from 'connect-history-api-fallback'
import { cp, rename, rm, rmdir } from 'node:fs/promises'

const DEFAULT_TEMPLATE = 'index.html'
const ignoreDirs = ['.', '', '/']

const bodyInjectRE = /<\/body>/

interface MoveOptions {
  overwrite?: boolean
}

/**
 * The subset of Vite's config that input derivation reads. The `config` hook
 * runs before Vite resolves `root`, so it is optional here.
 */
interface InputConfig {
  root?: string
  build?: {
    rollupOptions?: {
      input?: unknown
    }
  }
}

/** A page's routable identity: the short filename URL plus its template path. */
interface PageRoute {
  filename: string
  template: string
}

/** The subset of `url.parse(req.url)` that the rewrite rules read. */
interface RewriteContext {
  parsedUrl: {
    path?: string | null
  }
}

/** One `connect-history-api-fallback` rewrite rule. */
interface RewriteRule {
  from: RegExp
  to: (ctx: RewriteContext) => string
}

async function moveFile(src: string, dest: string, options: MoveOptions = {}) {
  try {
    await rename(src, dest)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOTEMPTY' && options.overwrite) {
      await rm(dest, {
        recursive: true,
        force: true,
      })
      await rename(src, dest)
    } else if (code === 'EXDEV') {
      // cross-device rename fallback: copy then remove source
      await cp(src, dest, {
        recursive: true,
        force: options.overwrite,
      })
      await rm(src, {
        recursive: true,
        force: true,
      })
    } else {
      throw err
    }
  }
}

/**
 * Normalize a user-supplied template path to a root-relative POSIX path:
 * `./public/a.html` → `public/a.html`, `public\a.html` → `public/a.html`.
 * The input key, the rewrite regex and the served URL all read this one
 * value, so a leading `./` can no longer leak into an output filename or
 * silently break a route.
 */
function normalizeTemplatePath(template: string): string {
  return template
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/^\/+/, '')
}

function basenameWithoutHtml(template: string): string {
  return path.basename(template).replace(/\.html$/, '')
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Join a Vite base and a URL path: ('/app/', 'static/index.html') → '/app/static/index.html' */
function joinUrlPath(base: string, p: string): string {
  const b = base.endsWith('/') ? base.slice(0, -1) : base
  return p.startsWith('/') ? `${b}${p}` : `${b}/${p}`
}

/** Strip the Vite base from a URL path: ('/app/static/a.js', '/app/') → '/static/a.js' */
function stripBase(pathname: string, base: string): string {
  if (base === '/' || base === '') {
    return pathname
  }
  if (pathname === base) {
    return '/'
  }
  return pathname.startsWith(base) ? pathname.slice(base.length - 1) : pathname
}

/**
 * Match with a path boundary: prefix `/static` hits `/static` and `/static/…`,
 * never `/staticfoo`. Leading and trailing slashes are normalized so a user's
 * `/api/` and `/api` behave the same.
 */
function matchesPathPrefix(pathname: string, prefixes: string[]): boolean {
  return prefixes.some((raw) => {
    const prefix = `/${raw.replace(/^\/+/, '').replace(/\/+$/, '')}`
    return pathname === prefix || pathname.startsWith(`${prefix}/`)
  })
}

/** Resolve a page's route identity, applying the `index.html` defaults. */
function toRoute(page: { filename?: string; template?: string }): PageRoute {
  return {
    filename: page.filename || DEFAULT_TEMPLATE,
    template: normalizeTemplatePath(page.template || DEFAULT_TEMPLATE),
  }
}

export function createPlugin(userOptions: UserOptions = {}): PluginOption {
  const { entry, template = DEFAULT_TEMPLATE, pages = [], verbose = false } = userOptions

  let viteConfig: ResolvedConfig
  let env: Record<string, unknown> = {}
  const transformIndexHtmlHandler = async (html: string, ctx: IndexHtmlTransformContext) => {
    // `ctx.filename` is the absolute path of the html file on disk — the only
    // reliable page matcher regardless of base, root, and cwd (v5: was
    // derived from the URL via `process.cwd()`, which broke when root ≠ cwd).
    const page = getPage(userOptions, ctx.filename, viteConfig)
    const { inject = {} } = page
    const _html = await renderHtml(html, {
      inject,
      viteConfig,
      env,
      entry: page.entry || entry,
      verbose,
    })
    const { tags = [] } = inject
    return {
      html: _html,
      tags,
    }
  }

  return {
    name: 'vite:html',
    enforce: 'pre',
    configResolved(resolvedConfig) {
      viteConfig = resolvedConfig
      env = loadEnv(viteConfig.mode, viteConfig.root, '')
    },
    config(conf) {
      const input = createInput(userOptions, conf)

      if (input) {
        return {
          build: {
            rollupOptions: {
              input,
            },
          },
        }
      }
    },

    configureServer(server) {
      const routes: PageRoute[] = isMpa(viteConfig)
        ? pages.map((page) => toRoute(page))
        : [toRoute(userOptions)]
      const proxy = viteConfig.server?.proxy ?? {}
      const baseUrl = viteConfig.base ?? '/'
      const proxyUrlKeys = Object.keys(proxy)
      const staticPathPrefixes = userOptions.staticPathPrefixes ?? []

      const rewrites: RewriteRule[] = []
      let indexRoute: PageRoute | null = null
      for (const route of routes) {
        if (route.filename !== 'index.html') {
          rewrites.push(createRewire(route, baseUrl, proxyUrlKeys, staticPathPrefixes))
        } else {
          indexRoute = route
        }
      }

      // ensure order
      if (indexRoute) {
        rewrites.push(
          createRewire(indexRoute, baseUrl, proxyUrlKeys, staticPathPrefixes, {
            catchAll: true,
          }),
        )
      }

      server.middlewares.use(
        history({
          htmlAcceptHeaders: ['text/html', 'application/xhtml+xml'],
          rewrites,
        }),
      )
    },

    transformIndexHtml: {
      order: 'pre',
      handler: transformIndexHtmlHandler,
    },
    async closeBundle() {
      // Templates come from `pages` in MPA mode. An MPA configured directly
      // through `build.rollupOptions.input` has no template list to relocate.
      const templates =
        isMpa(viteConfig) || pages.length
          ? pages.map((page) => page.template || DEFAULT_TEMPLATE)
          : [template]

      const outputDirs = [
        ...new Set(
          templates
            .map((temp) => path.dirname(normalizeTemplatePath(temp)))
            .filter((dir) => !ignoreDirs.includes(dir)),
        ),
      ]

      // SPA with a root-level template — nothing to move, skip early (v5)
      if (!outputDirs.length) {
        return
      }

      const cwd = path.resolve(viteConfig.root, viteConfig.build.outDir)
      const htmlFiles = await glob(
        outputDirs.map((dir) => `${dir}/*.html`),
        {
          cwd,
          absolute: true,
        },
      )

      // move sequentially, dedup by dest to avoid concurrent rename races
      // when multiple pages share the same output basename
      const moves = new Map<string, string>()
      for (const file of htmlFiles) {
        const dest = path.resolve(cwd, path.basename(file))
        const kept = moves.get(dest)
        if (kept) {
          if (verbose) {
            // oxlint-disable-next-line no-console -- intentional user-facing notice in verbose mode
            console.warn(
              `@easy-vite/plugin-html: ${file} and ${kept} both write to ${dest}; keeping ${kept}.`,
            )
          }
          continue
        }
        moves.set(dest, file)
      }
      for (const [dest, src] of moves) {
        await moveFile(src, dest, {
          overwrite: true,
        })
      }

      // clean empty dirs deepest-first so a parent is only removed after its
      // children. A single `rmdir` is enough: ENOTEMPTY already means "keep".
      const absDirs = outputDirs
        .map((dir) => path.resolve(cwd, dir))
        .sort((a, b) => b.length - a.length)
      for (const absDir of absDirs) {
        try {
          await rmdir(absDir)
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code
          if (code !== 'ENOENT' && code !== 'ENOTEMPTY') {
            throw err
          }
        }
      }
    },
  }
}

export function createInput(
  { pages = [], template = DEFAULT_TEMPLATE }: UserOptions,
  viteConfig: InputConfig,
) {
  // The `config` hook runs before Vite assigns the default root, so
  // viteConfig.root may be undefined here — fall back to cwd (Vite's default).
  const root = viteConfig.root || process.cwd()
  const input: Record<string, string> = {}

  if (isMpa(viteConfig) || pages.length) {
    for (const page of pages) {
      const temp = normalizeTemplatePath(page.template || DEFAULT_TEMPLATE)
      const dirName = path.dirname(temp).replace(/\s+/g, '').replace(/\//g, '-')
      const file = basenameWithoutHtml(temp)
      input[dirName === '.' || dirName === 'public' ? file : dirName] = path.resolve(root, temp)
    }
    return input
  }

  const temp = normalizeTemplatePath(template)
  if (ignoreDirs.includes(path.dirname(temp))) {
    return undefined
  }
  return {
    [basenameWithoutHtml(temp)]: path.resolve(root, temp),
  }
}

export async function renderHtml(
  html: string,
  config: {
    inject: InjectOptions
    viteConfig: ResolvedConfig
    env: Record<string, unknown>
    entry?: string
    verbose?: boolean
  },
) {
  const { inject, viteConfig, env, entry, verbose } = config
  const { data, ejsOptions } = inject

  const ejsData: Record<string, unknown> = {
    ...viteConfig.env,
    ...viteConfig.define,
    ...env,
    ...data,
  }
  let result = await ejs.render(html, ejsData, ejsOptions)

  if (entry) {
    result = removeEntryScript(result, verbose)
    const entrySrc = entry.startsWith('/') ? entry : `/${entry.replace(/^\.?\//, '')}`
    result = result.replace(
      bodyInjectRE,
      `<script type="module" src="${normalizePath(entrySrc)}"></script>\n</body>`,
    )
  }
  return result
}

export function getPage(
  { pages = [], entry, template = DEFAULT_TEMPLATE, inject = {} }: UserOptions,
  filename: string,
  viteConfig: ResolvedConfig,
) {
  let page: PageOption
  if (isMpa(viteConfig) || pages?.length) {
    page = getPageConfig(filename, pages, DEFAULT_TEMPLATE, viteConfig, inject)
  } else {
    page = createSpaPage(entry, template, inject)
  }
  return page
}

function isMpa({ build }: InputConfig) {
  const input = build?.rollupOptions?.input
  return typeof input === 'object' && input !== null && Object.keys(input).length > 1
}

export function removeEntryScript(html: string, verbose = false) {
  if (!html) {
    return html
  }

  const root = parse(html)
  const scriptNodes = root.querySelectorAll('script[type=module]') || []
  // Nothing to strip — return the original bytes untouched so the parser
  // never gets a chance to re-serialize (and normalize) the document (v5).
  if (!scriptNodes.length) {
    return html
  }
  const removedNode: string[] = []
  for (const item of scriptNodes) {
    removedNode.push(item.toString())
    // node-html-parser 9.0 tightened `parentNode` to `HTMLElement | null`
    item.parentNode?.removeChild(item)
  }
  if (verbose) {
    // oxlint-disable-next-line no-console -- intentional user-facing notice in verbose mode
    console.warn(
      `@easy-vite/plugin-html: Since you have already configured entry, ${removedNode.toString()} is deleted. You may also delete it from the index.html.`,
    )
  }
  return root.toString()
}

export function createSpaPage(
  entry: string | undefined,
  template: string,
  inject: InjectOptions = {},
): PageOption {
  return {
    entry,
    filename: 'index.html',
    template,
    inject,
  }
}

export function getPageConfig(
  filename: string,
  pages: Pages,
  defaultPage: string,
  viteConfig: ResolvedConfig,
  globalInject: InjectOptions = {},
): PageOption {
  const root = viteConfig.root || process.cwd()
  const normalizedFilename = normalizePath(filename)

  const page = pages.find((item) => {
    const templatePath = normalizePath(
      path.resolve(root, normalizeTemplatePath(item.template || DEFAULT_TEMPLATE)),
    )
    return templatePath === normalizedFilename
  })

  if (page) {
    return page
  }

  // Unknown page — fall back to the default template but keep the global
  // inject so shared EJS data / tags still apply (v5: was silently dropped).
  return {
    filename: defaultPage,
    template: defaultPage,
    inject: globalInject,
  }
}

export function createRewire(
  route: PageRoute,
  baseUrl: string,
  proxyUrlKeys: string[],
  staticPathPrefixes: string[],
  {
    catchAll = false,
  }: {
    catchAll?: boolean
  } = {},
): RewriteRule {
  // A page is reachable both at its short filename URL (`/other.html`) and
  // at its full template path (`/public/other.html`). Matching the template
  // path only (as ≤ v5.0.0 did) let short URLs fall through to the index
  // page — the issue #1 "template has no effect" symptom.
  const prefixes = [...new Set([route.filename, route.template])].map((p) => `/${escapeRegExp(p)}`)
  return {
    from: catchAll ? /^/ : new RegExp(`^(?:${prefixes.join('|')})(/|$)`),
    to({ parsedUrl }: RewriteContext) {
      const pathname: string = parsedUrl.path || '/'

      // Configurable pass-through prefixes: return the original path, not
      // the base-stripped one (v5: was a hardcoded '/static' check that
      // leaked the stripped path and matched '/staticfoo').
      if (matchesPathPrefix(stripBase(pathname, baseUrl), staticPathPrefixes)) {
        return pathname
      }

      if (pathname === baseUrl || stripBase(pathname, baseUrl) === '/') {
        return joinUrlPath(baseUrl, route.template)
      }

      // Proxy URLs pass through untouched. `matchesPathPrefix` keeps the path
      // boundary so a client route like `/apifoo` is not mistaken for `/api`.
      const isProxyUrl = proxyUrlKeys.some((item) =>
        matchesPathPrefix(pathname, [joinUrlPath(baseUrl, item)]),
      )
      return isProxyUrl ? pathname : joinUrlPath(baseUrl, route.template)
    },
  }
}
