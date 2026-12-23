import { defineConfig } from 'tsdown'

/** Bundle the independently committed Host entry from source in a fresh directory. */
export default defineConfig({
  entry: { index: 'src/host-entry.ts' },
  outDir: 'lib',
  format: 'esm',
  platform: 'node',
  // The Host uses standard TypeScript decorators for Gateway remotes. Use the
  // repository's TypeScript program so tsdown lowers them (the package-only
  // compiler program does not emit the required helpers).
  tsconfig: '../../tsconfig.json',
  dts: true,
  sourcemap: false,
  clean: false,
  minify: false,
  hash: false,
  inputOptions: { experimental: { attachDebugInfo: 'none' } },
  deps: { neverBundle: [/^@deepseek-ai\//] },
})
