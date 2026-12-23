/** Pure manifest policy shared by package verification and installed smoke. */
export const PACKAGE_NAME = '@sophiadata-ai/dsh-native-cli'

export const EXPECTED_EXPORTS = Object.freeze({
  '.': './lib/index.mjs',
  './client': './lib/client.js',
  './package.json': './package.json',
})

export const RUNTIME_BUNDLES = Object.freeze(['lib/index.mjs', 'lib/client.js'])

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
