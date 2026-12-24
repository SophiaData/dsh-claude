/** Pure manifest policy shared by package verification and installed smoke. */
export const PACKAGE_NAME = '@sophiadata-ai/dsh-native-cli'

export const EXPECTED_EXPORTS = Object.freeze({
  '.': './lib/index.mjs',
  './client': './lib/client.js',
  './package.json': './package.json',
})

export const RUNTIME_BUNDLES = Object.freeze(['lib/index.mjs', 'lib/client.js'])

/** Non-runtime files required for a public, installable DSH npm package. */
export const REQUIRED_PACKAGE_FILES = Object.freeze([
  'LICENSE', 'README.md', 'THIRD_PARTY_NOTICES.md', 'cordis.patch.yml',
])

/**
 * Scan raw JSON with an explicit stack to reject object keys that decode to
 * the same property before JSON.parse can silently keep only the last one.
 * Package-config readers can observe raw keys, so a decoded manifest alone is
 * not a safe allowlist. Scalar syntax is validated by parseManifestJson's
 * JSON.parse after this duplicate-key scan.
 */
function assertUniqueJsonKeys(source) {
  if (typeof source !== 'string') throw new TypeError('JSON source must be a string')
  const whitespace = character => character === ' ' || character === '\t' || character === '\n' || character === '\r'
  const skipWhitespace = index => {
    while (index < source.length && whitespace(source[index])) index++
    return index
  }
  const readString = start => {
    let index = start + 1
    while (index < source.length) {
      const character = source[index]
      if (character === '"') return { value: JSON.parse(source.slice(start, index + 1)), end: index + 1 }
      if (character === '\\') {
        index += 2
      } else if (source.charCodeAt(index) < 0x20) {
        throw new SyntaxError(`Invalid JSON string at offset ${start}`)
      } else {
        index++
      }
    }
    throw new SyntaxError(`Unterminated JSON string at offset ${start}`)
  }
  const stack = [{ type: 'root', state: 'value' }]
  const complete = frame => {
    frame.state = frame.type === 'root' ? 'done' : 'commaOrEnd'
  }
  const scanValue = (index, parent) => {
    index = skipWhitespace(index)
    const character = source[index]
    if (character === '{') {
      complete(parent)
      stack.push({ type: 'object', state: 'keyOrEnd', keys: new Set() })
      return index + 1
    }
    if (character === '[') {
      complete(parent)
      stack.push({ type: 'array', state: 'valueOrEnd' })
      return index + 1
    }
    if (character === '"') {
      index = readString(index).end
      complete(parent)
      return index
    }
    if (character === '-' || (character >= '0' && character <= '9') || character === 't' || character === 'f' || character === 'n') {
      const start = index
      while (index < source.length && !whitespace(source[index]) && !',]}'.includes(source[index])) index++
      if (index === start) throw new SyntaxError(`Expected JSON value at offset ${index}`)
      complete(parent)
      return index
    }
    throw new SyntaxError(`Expected JSON value at offset ${index}`)
  }

  let index = 0
  while (stack.length > 0) {
    const frame = stack[stack.length - 1]
    if (frame.type === 'root') {
      if (frame.state === 'done') break
      index = scanValue(index, frame)
      continue
    }
    if (frame.state === 'value') {
      index = scanValue(index, frame)
      continue
    }
    index = skipWhitespace(index)
    if (frame.type === 'object') {
      if (frame.state === 'keyOrEnd' || frame.state === 'key') {
        if (frame.state === 'keyOrEnd' && source[index] === '}') {
          index++
          stack.pop()
          continue
        }
        if (source[index] !== '"') throw new SyntaxError(`Expected JSON object key at offset ${index}`)
        const token = readString(index)
        if (frame.keys.has(token.value)) {
          throw new SyntaxError(`Duplicate JSON object key: ${JSON.stringify(token.value)}`)
        }
        frame.keys.add(token.value)
        index = skipWhitespace(token.end)
        if (source[index] !== ':') throw new SyntaxError(`Expected ':' after JSON object key at offset ${index}`)
        index++
        frame.state = 'value'
        continue
      }
      if (source[index] === ',') {
        index++
        frame.state = 'key'
        continue
      }
      if (source[index] === '}') {
        index++
        stack.pop()
        continue
      }
      throw new SyntaxError(`Expected ',' or '}' at offset ${index}`)
    }
    if (frame.state === 'valueOrEnd') {
      if (source[index] === ']') {
        index++
        stack.pop()
        continue
      }
      frame.state = 'value'
      continue
    }
    if (source[index] === ',') {
      index++
      frame.state = 'value'
      continue
    }
    if (source[index] === ']') {
      index++
      stack.pop()
      continue
    }
    throw new SyntaxError(`Expected ',' or ']' at offset ${index}`)
  }
  index = skipWhitespace(index)
  if (index !== source.length) throw new SyntaxError(`Unexpected token after JSON value at offset ${index}`)
}

export function parseManifestJson(source) {
  assertUniqueJsonKeys(source)
  const manifest = JSON.parse(source)
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new TypeError('package manifest must be a JSON object')
  }
  return manifest
}

export function exportsMatchContract(manifest) {
  const exports = manifest.exports
  return exports !== null && typeof exports === 'object' && !Array.isArray(exports)
    && Object.keys(exports).length === Object.keys(EXPECTED_EXPORTS).length
    && Object.entries(EXPECTED_EXPORTS).every(([key, value]) => exports[key] === value)
}

export const normalizePackedPath = value =>
  typeof value === 'string' ? value.replace(/^(?:\.\/)+/u, '') : value

/** Deduplicate and normalize the required files before any size or set checks. */
export function requiredPackedFiles(manifest) {
  return Object.freeze([...new Set([
    'package.json',
    ...REQUIRED_PACKAGE_FILES,
    manifest.main,
    ...Object.values(EXPECTED_EXPORTS),
  ].map(normalizePackedPath))].sort())
}

/** The package consists only of its manifest, docs, bundle patch and two runtime bundles. */
export const EXPECTED_PACKED_FILES = requiredPackedFiles({ main: EXPECTED_EXPORTS['.'] })

export function isAllowedPackedFile(path, manifest) {
  return requiredPackedFiles(manifest).includes(path)
}
