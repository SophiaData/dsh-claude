import { defineConfig } from 'tsdown'

/** Bundle the independently committed Host entry from source in a fresh directory. */
export default defineConfig({
  entry: { index: 'src/host-entry.ts' },
  outDir: 'lib',
  format: 'esm',
  platform: 'node',
  target: 'es2022',
  dts: false,
  sourcemap: false,
  clean: false,
  minify: false,
  hash: false,
  inputOptions: { experimental: { attachDebugInfo: 'none' } },
  deps: { neverBundle: [/^@deepseek-ai\//, /^node:/] },
})
