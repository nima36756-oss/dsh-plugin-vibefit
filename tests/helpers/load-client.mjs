// Loads `client.js` the way the host page would — through
// `window.__ModuleLoader__.load` inside a vm sandbox — and hands back the
// `__test` seam of the client factory.
//
// The core reducer has no React/DOM/timers dependencies, so the sandboxed
// `require` is a stub that throws for every module name: a core test that
// accidentally pulls in React fails loudly instead of silently passing.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

export function loadClient(
  filePath = fileURLToPath(new URL('../../client.js', import.meta.url)),
) {
  const code = readFileSync(filePath, 'utf8');
  let factory = null;
  const sandbox = {
    console,
    window: {
      __ModuleLoader__: {
        load(spec) {
          factory = spec.factory;
        },
      },
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: filePath });
  if (typeof factory !== 'function') {
    throw new Error('client.js never registered a factory via window.__ModuleLoader__.load');
  }
  const fakeRequire = (name) => {
    throw new Error(`core tests must not require('${name}') — the reducer never touches React/DOM/timers`);
  };
  const client = factory(fakeRequire);
  if (!client || typeof client.__test !== 'object') {
    throw new Error('client factory exposed no __test seam (Task 6 core reducer missing)');
  }
  return client.__test;
}