// Static AST guardrail for localisation across web/ and assistant/.
// Parses every .ts/.tsx file with TypeScript's compiler API and verifies:
//   1. en.json plural entries use valid CLDR categories, include "other",
//      and keep matching {placeholder} sets across all plural forms.
//   2. Every t(), tp(), renderWithSlots(), renderPluralWithSlots(), and
//      MessageKey-typed reference resolves to a valid en.json entry of the
//      expected kind (string vs plural object).
//   3. Every key in en.json is referenced at least once (no orphan keys).
//   4. No raw hardcoded English words appear in visible JSX text nodes,
//      JSX child string expressions, or user-facing attributes
//      (aria-label, title, placeholder, alt).
//
//   node scripts/check-i18n.mjs [--workspace=web|assistant]

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const VALID_CLDR_CATEGORIES = new Set(['zero', 'one', 'two', 'few', 'many', 'other'])
const USER_FACING_ATTRS = new Set(['aria-label', 'title', 'placeholder', 'alt'])
const I18N_FNS = new Set(['t', 'tp', 'renderWithSlots', 'renderPluralWithSlots'])
const PLURAL_FNS = new Set(['tp', 'renderPluralWithSlots'])
const KEY_TYPE_NAMES = new Set(['PlainMessageKey', 'PluralMessageKey', 'MessageKey'])
const SKIP_HARDCODED_FILES = new Set(['icons.tsx'])
const HAS_ENGLISH_WORD = /[A-Za-z]{2,}/

function walkSourceFiles(dir) {
  const out = []
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'stubs' || name.startsWith('.')) continue
    const full = resolve(dir, name)
    if (statSync(full).isDirectory()) {
      out.push(...walkSourceFiles(full))
    } else if (/\.(ts|tsx)$/.test(name) && !name.endsWith('.d.ts')) {
      out.push(full)
    }
  }
  return out.sort()
}

function extractPlaceholders(template) {
  const names = new Set()
  for (const match of template.matchAll(/\{([a-zA-Z0-9_]+)\}/g)) {
    names.add(match[1])
  }
  return [...names].sort()
}

function isPluralObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validateCatalog(catalogPath, errors) {
  const raw = JSON.parse(readFileSync(catalogPath, 'utf8'))
  if (!isPluralObject(raw)) {
    errors.push(`${relative(root, catalogPath)}: root must be a JSON object`)
    return {}
  }

  const rel = relative(root, catalogPath).replace(/\\/g, '/')
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'string') continue
    if (!isPluralObject(value)) {
      errors.push(`${rel}: key "${key}" must be a string or CLDR plural object`)
      continue
    }
    const categories = Object.keys(value)
    for (const cat of categories) {
      if (!VALID_CLDR_CATEGORIES.has(cat)) {
        errors.push(`${rel}: key "${key}" has invalid CLDR plural category "${cat}"`)
      }
      if (typeof value[cat] !== 'string') {
        errors.push(`${rel}: key "${key}.${cat}" must be a string`)
      }
    }
    if (typeof value.other !== 'string') {
      errors.push(`${rel}: plural key "${key}" is missing required "other" form`)
      continue
    }
    const basePlaceholders = extractPlaceholders(value.other)
    const baseNonCount = basePlaceholders.filter((p) => p !== 'count').join(',')
    const baseSet = new Set(basePlaceholders)
    for (const cat of categories) {
      if (typeof value[cat] !== 'string') continue
      const formPlaceholders = extractPlaceholders(value[cat])
      const formNonCount = formPlaceholders.filter((p) => p !== 'count').join(',')
      const unknown = formPlaceholders.filter((p) => !baseSet.has(p))
      const countMissingOutsideSingular =
        cat !== 'one' && cat !== 'zero' && baseSet.has('count') && !formPlaceholders.includes('count')
      if (formNonCount !== baseNonCount || unknown.length > 0 || countMissingOutsideSingular) {
        errors.push(
          `${rel}: plural key "${key}" placeholder mismatch between "other" (${basePlaceholders.join(', ') || 'none'}) and "${cat}" (${formPlaceholders.join(', ') || 'none'})`
        )
      }
    }
  }
  return raw
}

function extractStringLiterals(expr, out = []) {
  if (!expr) return out
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    out.push({ text: expr.text, node: expr })
  } else if (
    ts.isParenthesizedExpression(expr) ||
    ts.isAsExpression(expr) ||
    ts.isSatisfiesExpression(expr) ||
    ts.isTypeAssertionExpression(expr)
  ) {
    extractStringLiterals(expr.expression, out)
  } else if (ts.isConditionalExpression(expr)) {
    extractStringLiterals(expr.whenTrue, out)
    extractStringLiterals(expr.whenFalse, out)
  } else if (ts.isArrayLiteralExpression(expr)) {
    for (const el of expr.elements) extractStringLiterals(el, out)
  } else if (ts.isObjectLiteralExpression(expr)) {
    for (const prop of expr.properties) {
      if (ts.isPropertyAssignment(prop)) extractStringLiterals(prop.initializer, out)
    }
  }
  return out
}

function findHardcodedStringLiterals(expr, out = []) {
  if (!expr) return out
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    if (HAS_ENGLISH_WORD.test(expr.text)) out.push({ text: expr.text, node: expr })
  } else if (ts.isTemplateExpression(expr)) {
    const parts = [expr.head.text, ...expr.templateSpans.map((s) => s.literal.text)]
    if (parts.some((p) => HAS_ENGLISH_WORD.test(p))) {
      out.push({ text: parts.join('${…}'), node: expr })
    }
  } else if (ts.isParenthesizedExpression(expr)) {
    findHardcodedStringLiterals(expr.expression, out)
  } else if (ts.isConditionalExpression(expr)) {
    findHardcodedStringLiterals(expr.whenTrue, out)
    findHardcodedStringLiterals(expr.whenFalse, out)
  } else if (
    ts.isBinaryExpression(expr) &&
    (expr.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
      expr.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
      expr.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken)
  ) {
    findHardcodedStringLiterals(expr.right, out)
  }
  return out
}

function loc(sf, node, filePath) {
  const { line, character } = sf.getLineAndCharacterOfPosition(node.getStart(sf))
  return `${relative(root, filePath).replace(/\\/g, '/')}:${line + 1}:${character + 1}`
}

function checkWorkspace(ws) {
  const srcDir = resolve(root, ws, 'src')
  const catalogPath = resolve(srcDir, 'i18n/en.json')
  const errors = []
  const catalog = validateCatalog(catalogPath, errors)
  const catalogKeys = new Set(Object.keys(catalog))
  const referencedKeys = new Set()

  const files = walkSourceFiles(srcDir)
  for (const filePath of files) {
    const sourceText = readFileSync(filePath, 'utf8')
    const scriptKind = filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
    const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true, scriptKind)

    const isI18nRuntime = resolve(filePath) === resolve(srcDir, 'i18n/index.ts')
    const fileName = filePath.split(/[\\/]/).pop() ?? ''
    const checkHardcoded = filePath.endsWith('.tsx') && !SKIP_HARDCODED_FILES.has(fileName)

    let importsI18n = isI18nRuntime
    const fnBindings = new Map()
    const keyTypedFields = new Set()

    if (isI18nRuntime) {
      for (const fn of I18N_FNS) fnBindings.set(fn, fn)
    }

    function collectBindings(node) {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        if (/(^|\/)i18n(\/index)?$/.test(node.moduleSpecifier.text)) {
          importsI18n = true
          const named = node.importClause?.namedBindings
          if (named && ts.isNamedImports(named)) {
            for (const spec of named.elements) {
              const orig = (spec.propertyName ?? spec.name).text
              const local = spec.name.text
              if (I18N_FNS.has(orig)) fnBindings.set(local, orig)
            }
          }
        }
      }
      if (
        ts.isVariableDeclaration(node) &&
        node.initializer &&
        ts.isCallExpression(node.initializer) &&
        ts.isIdentifier(node.initializer.expression) &&
        node.initializer.expression.text === 'useI18n' &&
        ts.isObjectBindingPattern(node.name)
      ) {
        for (const el of node.name.elements) {
          const orig = el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : el.name.text
          if (ts.isIdentifier(el.name) && I18N_FNS.has(orig)) {
            fnBindings.set(el.name.text, orig)
          }
        }
      }
      if ((ts.isPropertySignature(node) || ts.isParameter(node) || ts.isVariableDeclaration(node)) && node.type) {
        const typeText = node.type.getText(sf)
        if ([...KEY_TYPE_NAMES].some((tn) => typeText.includes(tn)) && ts.isIdentifier(node.name)) {
          keyTypedFields.add(node.name.text)
        }
      }
      ts.forEachChild(node, collectBindings)
    }
    collectBindings(sf)

    function validateKeyRef(key, expectedKind, node) {
      if (!catalogKeys.has(key)) {
        errors.push(`${loc(sf, node, filePath)}: unknown i18n key "${key}"`)
        return
      }
      referencedKeys.add(key)
      const entry = catalog[key]
      if (expectedKind === 'plural') {
        if (!isPluralObject(entry) || typeof entry.other !== 'string') {
          errors.push(`${loc(sf, node, filePath)}: key "${key}" must be a plural object with "other"`)
        }
      } else if (expectedKind === 'plain') {
        if (typeof entry !== 'string') {
          errors.push(`${loc(sf, node, filePath)}: key "${key}" is a plural object; use tp() instead of t()`)
        }
      }
    }

    function visit(node) {
      if (ts.isCallExpression(node)) {
        let fnKind = null
        if (ts.isIdentifier(node.expression) && fnBindings.has(node.expression.text)) {
          fnKind = fnBindings.get(node.expression.text)
        } else if (
          importsI18n &&
          ts.isPropertyAccessExpression(node.expression) &&
          I18N_FNS.has(node.expression.name.text)
        ) {
          fnKind = node.expression.name.text
        }
        if (fnKind && node.arguments.length > 0) {
          const expectedKind = PLURAL_FNS.has(fnKind) ? 'plural' : 'plain'
          for (const { text, node: litNode } of extractStringLiterals(node.arguments[0])) {
            validateKeyRef(text, expectedKind, litNode)
          }
        }
      }

      if (ts.isVariableDeclaration(node) && node.type && node.initializer) {
        const typeText = node.type.getText(sf)
        const expectedKind = typeText.includes('PluralMessageKey')
          ? 'plural'
          : typeText.includes('PlainMessageKey')
            ? 'plain'
            : typeText.includes('MessageKey')
              ? 'any'
              : null
        if (expectedKind) {
          for (const { text, node: litNode } of extractStringLiterals(node.initializer)) {
            validateKeyRef(text, expectedKind, litNode)
          }
        }
      }

      if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && keyTypedFields.has(node.name.text)) {
        for (const { text, node: litNode } of extractStringLiterals(node.initializer)) {
          validateKeyRef(text, 'any', litNode)
        }
      }

      if (checkHardcoded) {
        if (ts.isJsxText(node) && !node.containsOnlyTriviaWhiteSpaces) {
          const text = node.text.trim()
          if (HAS_ENGLISH_WORD.test(text)) {
            errors.push(`${loc(sf, node, filePath)}: hardcoded JSX text ${JSON.stringify(text)}`)
          }
        }

        if (ts.isJsxElement(node)) {
          for (const child of node.children) {
            if (ts.isJsxExpression(child) && child.expression) {
              for (const hit of findHardcodedStringLiterals(child.expression)) {
                errors.push(`${loc(sf, hit.node, filePath)}: hardcoded JSX expression text ${JSON.stringify(hit.text)}`)
              }
            }
          }
        }

        if (ts.isJsxAttribute(node) && ts.isIdentifier(node.name) && USER_FACING_ATTRS.has(node.name.text)) {
          const init = node.initializer
          if (init && ts.isStringLiteral(init)) {
            if (HAS_ENGLISH_WORD.test(init.text)) {
              errors.push(
                `${loc(sf, init, filePath)}: hardcoded "${node.name.text}" attribute ${JSON.stringify(init.text)}`
              )
            }
          } else if (init && ts.isJsxExpression(init) && init.expression) {
            for (const hit of findHardcodedStringLiterals(init.expression)) {
              errors.push(
                `${loc(sf, hit.node, filePath)}: hardcoded "${node.name.text}" attribute ${JSON.stringify(hit.text)}`
              )
            }
          }
        }
      }

      ts.forEachChild(node, visit)
    }

    visit(sf)
  }

  for (const key of catalogKeys) {
    if (!referencedKeys.has(key)) {
      errors.push(`${relative(root, catalogPath).replace(/\\/g, '/')}: orphan key "${key}" is never referenced`)
    }
  }

  return {
    workspace: ws,
    filesChecked: files.length,
    totalKeys: catalogKeys.size,
    referencedKeys: referencedKeys.size,
    errors,
  }
}

const wsArg = process.argv.find((a) => a.startsWith('--workspace='))?.slice('--workspace='.length)
const hasCatalog = (ws) => existsSync(resolve(root, ws, 'src', 'i18n', 'en.json'))
const workspaces = wsArg ? [wsArg] : ['assistant', 'web'].filter(hasCatalog)
if (workspaces.length === 0) {
  console.error('No workspace has src/i18n/en.json. Add the catalog of the workspace to check.')
  process.exit(2)
}
for (const ws of workspaces) {
  if (ws !== 'assistant' && ws !== 'web') {
    console.error(`Unknown workspace "${ws}". Expected "assistant" or "web".`)
    process.exit(2)
  }
}

let hasErrors = false
for (const ws of workspaces) {
  const result = checkWorkspace(ws)
  const status = result.errors.length === 0 ? 'PASS' : 'FAIL'
  console.log(
    `[${status}] ${result.workspace}: ${result.filesChecked} files, ${result.referencedKeys}/${result.totalKeys} keys used, ${result.errors.length} error(s)`
  )
  for (const err of result.errors) {
    console.log(`  - ${err}`)
  }
  if (result.errors.length > 0) hasErrors = true
}

process.exit(hasErrors ? 1 : 0)
