import { defineConfig } from 'tsdown'

export const NATIVE_CLIENT_MODULE_ID = '@sophiadata-ai/dsh-native-cli'

const GENERATED_MARKER =
  '/* Generated from src/panel-mount.js by `pnpm run client:build`; do not edit by hand. */'

/**
 * Wrap the browser entry in the DSH Client module-loader envelope and strip
 * Rolldown's module labels. Those labels contain checkout or pnpm store paths
 * that differ by runner and platform and are not runtime code.
 */
export function wrapNativeClientModule(code: string): string {
  const body = code
    .replace(/\r\n?/g, '\n')
    .replace(/^\/\/#region .*\n?/gm, '')
    .replace(/^\/\/#endregion\n?/gm, '')
    .replace(/^\/\/ ?(?=\S*[\\/])\S+\.(?:[cm]?js|tsx?)\s*\n?/gm, '')
    .trimEnd()
  return [
    GENERATED_MARKER,
    `window.__ModuleLoader__.load({ id: ${JSON.stringify(NATIVE_CLIENT_MODULE_ID)}, factory: (require) => {`,
    'var module = { exports: {} };',
    '(function(module, exports, require) {',
    body,
    '})(module, module.exports, require);',
    'return module.exports;',
    '}});',
    '',
  ].join('\n')
}

export default defineConfig({
  entry: { client: 'src/panel-mount.js' },
  outDir: 'lib',
  format: 'cjs',
  platform: 'browser',
  target: 'es2022',
  dts: false,
  sourcemap: false,
  clean: false,
  minify: false,
  hash: false,
  // The DSH client export is ./lib/client.js even though this envelope is CJS.
  outExtensions: () => ({ js: '.js' }),
  checks: { legacyCjs: false },
  deps: {
    onlyBundle: false,
    neverBundle: [/^react(?:\/.*)?$/, /^react-dom(?:\/.*)?$/],
    alwaysBundle: [
      /^zod$/,
      /^@xterm\/xterm$/,
      /^@xterm\/addon-fit$/,
      /^@deepseek-ai\/dsh-typert-protocol\/remote-info$/,
    ],
  },
  plugins: [{
    name: 'dsh-native-client-loader',
    renderChunk: {
      order: 'post',
      handler(code, chunk) {
        if (chunk.fileName.endsWith('.d.ts')) return code
        return wrapNativeClientModule(code)
      },
    },
  }],
})
