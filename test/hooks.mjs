const stub = new URL('./electron.mjs', import.meta.url).href

/**
 * Lets `node --test` load the main-process sources as they are: `electron` becomes a
 * stub, and extensionless relative imports resolve to their .ts file. A `require('electron')`
 * keeps the real package: the end-to-end tests ask it where the binary is.
 */
export function resolve(specifier, context, nextResolve) {
  if (specifier === 'electron' && context.conditions.includes('import')) return { url: stub, shortCircuit: true }
  // Electron's unpatched fs: Node's own is that already.
  if (specifier === 'original-fs') return nextResolve('node:fs', context)
  if (/^\.\.?\//.test(specifier) && !/\.[cm]?[jt]s$/.test(specifier)) {
    for (const candidate of [`${specifier}.ts`, `${specifier}/index.ts`]) {
      try {
        return nextResolve(candidate, context)
      } catch {
        /* try the next shape */
      }
    }
  }
  return nextResolve(specifier, context)
}
