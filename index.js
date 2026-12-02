import { fileURLToPath } from 'node:url';
import { resolveVibefitDir } from './lib/state.mjs';
import { createRouteResource } from './lib/routes.mjs';

export const inject = ['webServer'];

export function apply(ctx) {
  if (!ctx.webServer) return; // profiles without the web server keep the plugin dormant
  const packageDir = fileURLToPath(new URL('.', import.meta.url));
  const { statePath, gifCacheDir } = resolveVibefitDir(process.env);
  const resource = createRouteResource({
    packageDir,
    statePath,
    gifCacheDir,
    // production clock and fetchImpl (global fetch, node >= 18) stay defaults
  });
  ctx.effect(
    () => ctx.webServer.register({ kind: 'prefix', path: '/vibefit-assets', resource }),
    'vibefit: routes',
  );
}