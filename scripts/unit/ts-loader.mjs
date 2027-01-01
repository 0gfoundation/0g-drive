import { existsSync, readFileSync, statSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { dirname, extname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import ts from 'typescript'

const CANDIDATE_EXTS = ['.ts', '.tsx', '.js', '.mjs', '/index.ts', '/index.tsx', '/index.js']

function resolveLocal(specifier, parentURL) {
  if (!parentURL || (!specifier.startsWith('./') && !specifier.startsWith('../'))) return null
  const base = resolve(dirname(fileURLToPath(parentURL)), specifier)
  if (existsSync(base) && statSync(base).isFile()) {
    return pathToFileURL(base).href
  }
  for (const suffix of CANDIDATE_EXTS) {
    const candidate = `${base}${suffix}`
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return pathToFileURL(candidate).href
    }
  }
  return null
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    const local = resolveLocal(specifier, context.parentURL)
    if (local) return { url: local, shortCircuit: true }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url.startsWith('file:')) {
      const filePath = fileURLToPath(url)
      const ext = extname(filePath)
      if (ext === '.json' && !filePath.includes('node_modules')) {
        const raw = readFileSync(filePath, 'utf8')
        return {
          format: 'module',
          source: `export default ${raw};`,
          shortCircuit: true,
        }
      }
      if (ext === '.ts' || ext === '.tsx') {
        const source = readFileSync(filePath, 'utf8')
        const out = ts.transpileModule(source, {
          fileName: filePath,
          compilerOptions: {
            module: ts.ModuleKind.ESNext,
            target: ts.ScriptTarget.ES2022,
            jsx: ts.JsxEmit.ReactJSX,
            esModuleInterop: true,
            verbatimModuleSyntax: false,
          },
        })
        return {
          format: 'module',
          source: out.outputText,
          shortCircuit: true,
        }
      }
    }
    return nextLoad(url, context)
  },
})
