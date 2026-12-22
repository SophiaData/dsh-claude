import { describe, expect, it } from 'vitest'
import { NATIVE_CLIENT_MODULE_ID, wrapNativeClientModule } from '../tsdown.config.ts'

describe('generated native client envelope', () => {
  it('wraps the bundle in the DSH module loader without a checkout path', () => {
    const first = wrapNativeClientModule(
      '//#region C:/checkout/one/packages/native/src/panel.js\n' +
      '"use strict";\r\n// src/panel.js\r\n' +
      '// node_modules/.pnpm/@deepseek-ai+dsh-typert-protocol@0.3.0-rc.4_peer-full-hash/node_modules/pkg/remote.js\r\n' +
      'const answer = 42;\r\nexports.apply = () => answer;\r\n//#endregion\r\n',
    )
    const second = wrapNativeClientModule(
      '//#region /another/build/directory/packages/native/src/panel.js\n' +
      '"use strict";\n// src/panel.js\n' +
      '// node_modules/.pnpm/@deepseek-ai+dsh-typert-pro_short-hash/node_modules/pkg/remote.js\n' +
      'const answer = 42;\nexports.apply = () => answer;\n//#endregion\n',
    )
    expect(first).toBe(second)
    expect(first).toContain('Generated from src/panel-mount.js')
    expect(first).toContain(`id: ${JSON.stringify(NATIVE_CLIENT_MODULE_ID)}`)
    expect(first).toContain('factory: (require) => {')
    expect(first).toContain('return module.exports;')
    expect(first).not.toMatch(/^\/\/#(?:region|endregion)/m)
    expect(first).not.toContain('node_modules/')
    expect(first).not.toContain('// src/')
    expect(first).toContain('"use strict";')
    expect(first).toContain('const answer = 42;')
    expect(first).not.toContain('\r')
    expect(first.endsWith('}});\n')).toBe(true)
  })
})
