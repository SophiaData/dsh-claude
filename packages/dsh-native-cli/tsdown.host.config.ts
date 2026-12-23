import { defineConfig } from 'tsdown'
import ts from 'typescript'

/** Bundle the independently committed Host entry from source in a fresh directory. */
export default defineConfig({
  entry: { index: 'src/host-entry.ts' },
  outDir: 'lib',
  format: 'esm',
  platform: 'node',
  dts: false,
  sourcemap: false,
  clean: false,
  minify: false,
  hash: false,
  inputOptions: { experimental: { attachDebugInfo: 'none' } },
  deps: { neverBundle: [/^@deepseek-ai\//] },
  plugins: [{
    name: 'native-host-typescript-decorators',
    // Oxc leaves Gateway @Remote decorators in bundled ES output. Let the
    // pinned TypeScript compiler lower them to standard runtime helpers before
    // bundling; the resulting ESM is syntax-checked and loaded by CI.
    transform(code: string, id: string) {
      if (!id.split('?', 1)[0].endsWith('.ts') || id.includes('node_modules')) return null
      return ts.transpileModule(code, {
        fileName: id,
        compilerOptions: {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.ESNext,
          useDefineForClassFields: true,
          allowImportingTsExtensions: true,
          noEmit: true,
        },
      }).outputText
    },
  }],
})
