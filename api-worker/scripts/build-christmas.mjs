import { cp, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const worker = fileURLToPath(new URL('../', import.meta.url));
const root = dirname(worker.replace(/[\\/]$/, ''));
const output = join(worker, '.christmas-dist');
const copy = (source, target = source) => cp(join(root, source), join(output, target), { recursive: true });

await mkdir(output, { recursive: true });
await Promise.all([
    ...[
        'index.html', 'index.css', 'style.css', 'admin.html', 'admin-style.css', 'admin-script.js',
        'cloudflare-api.js', 'script.js', 'music-engine.js', 'favicon.ico', 'favicon.svg',
        'playlist-data.js', 'config.js',
    ].map(file => copy(file)),
    copy('christmas/lobby', 'lobby'),
    copy('christmas/send', 'send'),
    copy('christmas/admin'),
    copy('api-worker/node_modules/hls.js/dist/hls.min.js', 'christmas/vendor/hls.min.js'),
]);
