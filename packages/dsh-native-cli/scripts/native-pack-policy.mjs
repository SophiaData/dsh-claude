/** Pure manifest policy shared by package verification and installed smoke. */
export const PACKAGE_NAME = '@sophiadata-ai/dsh-native-cli'

export const EXPECTED_EXPORTS = Object.freeze({
  '.': './lib/index.mjs',
  './client': './lib/client.js',
  './package.json': './package.json',
})

export const RUNTIME_BUNDLES = Object.freeze(['lib/index.mjs', 'lib/client.js'])

/**
 * Validate raw JSON and reject object keys that decode to the same property.
 * JSON.parse silently keeps only the last duplicate; package-config readers can
 * observe raw keys instead, so a decoded manifest alone is not a safe allowlist.
 */
export function assertUniqueJsonKeys(source) {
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
  const readValue = (index, path) => {
    index = skipWhitespace(index)
    const character = source[index]
    if (character === '{') return readObject(index + 1, path)
    if (character === '[') return readArray(index + 1, path)
    if (character === '"') return readString(index).end
    if (character === undefined || !/[0-9tfn-]/u.test(character)) {
      throw new SyntaxError(`Expected JSON value at offset ${index}`)
    }
    const start = index
    while (index < source.length && !whitespace(source[index]) && !',]}'.includes(source[index])) index++
    if (index === start) throw new SyntaxError(`Expected JSON value at offset ${index}`)
    return index
  }
  const readObject = (index, path) => {
    const keys = new Set()
    index = skipWhitespace(index)
    if (source[index] === '}') return index + 1
    for (;;) {
      index = skipWhitespace(index)
      if (source[index] !== '"') throw new SyntaxError(`Expected JSON object key at offset ${index}`)
      const token = readString(index)
      if (keys.has(token.value)) {
        throw new SyntaxError(`Duplicate JSON object key at ${path}: ${JSON.stringify(token.value)}`)
      }
      keys.add(token.value)
      index = skipWhitespace(token.end)
      if (source[index] !== ':') throw new SyntaxError(`Expected ':' after JSON object key at offset ${index}`)
      index = skipWhitespace(readValue(index + 1, `${path}[${JSON.stringify(token.value)}]`))
      if (source[index] === ',') {
        index++
      } else if (source[index] === '}') {
        return index + 1
      } else {
        throw new SyntaxError(`Expected ',' or '}' at offset ${index}`)
      }
    }
  }
  const readArray = (index, path) => {
    index = skipWhitespace(index)
    if (source[index] === ']') return index + 1
    for (let item = 0; ; item++) {
      index = skipWhitespace(readValue(index, `${path}[${item}]`))
      if (source[index] === ',') {
        index++
      } else if (source[index] === ']') {
        return index + 1
      } else {
        throw new SyntaxError(`Expected ',' or ']' at offset ${index}`)
      }
    }
  }
  let index = skipWhitespace(0)
  if (index >= source.length) throw new SyntaxError('Unexpected end of JSON')
  index = skipWhitespace(readValue(index, '$'))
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
    'THIRD_PARTY_NOTICES.md',
    manifest.main,
    ...Object.values(EXPECTED_EXPORTS),
  ].map(normalizePackedPath))].sort())
}

/** The package consists only of its manifest, notice, and two runtime bundles. */
export const EXPECTED_PACKED_FILES = requiredPackedFiles({ main: EXPECTED_EXPORTS['.'] })

export function isAllowedPackedFile(path, manifest) {
  return requiredPackedFiles(manifest).includes(path)
}
