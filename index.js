import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const name = 'dsh-plugin-vibefit';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ASSETS_DIR = path.join(__dirname, 'assets');

export function apply(ctx) {
  const server = ctx?.server || ctx?.http || ctx?.web;
  if (server && typeof server.get === 'function') {
    server.get('/api/vibefit/assets/:file', (req, res) => {
      const safeName = path.basename(req?.params?.file || '');
      const filePath = path.join(ASSETS_DIR, safeName);
      if (!fs.existsSync(filePath)) {
        res.statusCode = 404;
        res.end('Not bundled yet');
        return;
      }
      const ext = path.extname(safeName).toLowerCase();
      res.setHeader('Content-Type', ext === '.mp4' ? 'video/mp4' : (ext === '.json' ? 'application/json' : 'image/gif'));
      fs.createReadStream(filePath).pipe(res);
    });
  }
}
