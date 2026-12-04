import type { PluginOption } from 'vite'
import type { UserOptions } from './typing'
import type { Options as MinifyOptions } from 'html-minifier-terser'
import { minify as minifyFn } from 'html-minifier-terser'
import { htmlFilter } from './utils/createHtmlFilter'

interface HtmlOutputAsset {
  type: 'asset'
  fileName: string
  source: string | Uint8Array
}

interface HtmlOutputChunk {
  type: 'chunk'
}

const DEFAULT_MINIFY_OPTIONS: MinifyOptions = {
  collapseWhitespace: true,
  keepClosingSlash: true,
  removeComments: true,
  removeRedundantAttributes: true,
  removeScriptTypeAttributes: true,
  removeStyleLinkTypeAttributes: true,
  useShortDoctype: true,
  minifyCSS: true,
}

export function minifyHtml(html: string, minify: boolean | MinifyOptions): Promise<string> {
  if (typeof minify === 'boolean' && !minify) {
    return Promise.resolve(html)
  }
  const minifyOptions = typeof minify === 'boolean' ? DEFAULT_MINIFY_OPTIONS : minify
  return minifyFn(html, minifyOptions)
}

export function createMinifyHtmlPlugin({ minify = true }: UserOptions = {}): PluginOption {
  return {
    name: 'vite:minify-html',
    // apply: 'build',
    enforce: 'post',
    async generateBundle(
      _options: unknown,
      outBundle: Record<string, HtmlOutputAsset | HtmlOutputChunk>,
    ) {
      if (minify) {
        for (const bundle of Object.values(outBundle)) {
          if (
            bundle.type === 'asset' &&
            htmlFilter(bundle.fileName) &&
            typeof bundle.source === 'string'
          ) {
            bundle.source = await minifyHtml(bundle.source, minify)
          }
        }
      }
    },
  }
}
