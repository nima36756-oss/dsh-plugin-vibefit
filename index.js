import { fileURLToPath } from 'node:url';
import { resolveVibefitDir } from './lib/state.mjs';
import { createRouteResource, createStateFetchHandler } from './lib/routes.mjs';

export const inject = ['webServer', 'connection'];

export function apply(ctx) {
  // inject keeps the plugin dormant when a declared service is absent; the
  // guards are belt-and-braces for hand-built contexts.
  if (!ctx.webServer || !ctx.connection) return;
  const packageDir = fileURLToPath(new URL('.', import.meta.url));
  const { statePath, gifCacheDir } = resolveVibefitDir(process.env);

  // Static reads: audio / data / gif over the webServer prefix resource
  // (the webServer carrier only forwards GET/HEAD to resources).
  const resource = createRouteResource({ packageDir, gifCacheDir });
  ctx.effect(
    () => ctx.webServer.register({ kind: 'prefix', path: '/vibefit-assets', resource }),
    'vibefit: routes',
  );

  // State reads/writes ride the authenticated /api connection bridge
  // (R5): resources cannot carry PUT, but connection.fetch routes do.
  const stateFetch = createStateFetchHandler({ statePath });
  ctx.effect(
    () =>
      ctx.connection.fetch.register({
        path: '/api/vibefit/state',
        methods: ['GET', 'PUT'],
        requestBody: 'buffered',
        fetch: stateFetch,
      }),
    'vibefit: state fetch route',
  );
}
