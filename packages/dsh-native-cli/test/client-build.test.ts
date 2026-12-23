import { describe, expect, it } from 'vitest'
import config, { NATIVE_CLIENT_MODULE_ID, wrapNativeClientModule } from '../tsdown.config.ts'

describe('generated native client envelope', () => {
  it('disables module debug labels in the bundler instead of filtering generated code', () => {
    expect(config).toMatchObject({ inputOptions: { experimental: { attachDebugInfo: 'none' } } })
  })

  it('wraps the bundle in the DSH module loader without altering comment-like template data', () => {
    const sample = [
      '"use strict";',
      'const sample = `',
      '//#region C:/checkout/one/packages/native/src/panel.js',
      '// src/panel.js',
      '// node_modules/.pnpm/example/node_modules/pkg/remote.js',
      '//#endregion',
      '`;',
      'const answer = 42;',
      'exports.apply = () => answer;',
    ].join('\n')
    const wrapped = wrapNativeClientModule(sample.replace(/\n/g, '\r\n') + '\r\n')
    expect(wrapped).toContain('Generated from src/panel-mount.js')
    expect(wrapped).toContain(`id: ${JSON.stringify(NATIVE_CLIENT_MODULE_ID)}`)
    expect(wrapped).toContain('factory: (require) => {')
    expect(wrapped).toContain('return module.exports;')
    expect(wrapped).toContain(sample)
    expect(wrapped).toContain('exports.apply = () => answer;')
    expect(wrapped).not.toContain('\r')
    expect(wrapped.endsWith('}});\n')).toBe(true)
  })
})
