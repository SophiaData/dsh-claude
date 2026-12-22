// CI-only loader for the candidate's TypeScript Remote decorators. Installed
// DSH, SDKs and dependencies are read unchanged; Node's strip-types mode does
// not lower the standard decorators used by the real service class.
import ts from 'typescript'
import { readFile } from 'node:fs/promises'

export async function load(url, context, nextLoad) {
  if (url.startsWith('file:') && url.endsWith('.ts')) {
    const source = await readFile(new URL(url), 'utf8')
    const output = ts.transpileModule(source, {
      fileName: new URL(url).pathname,
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        experimentalDecorators: false,
      },
    }).outputText
    return { format: 'module', source: output, shortCircuit: true }
  }
  return nextLoad(url, context)
}
