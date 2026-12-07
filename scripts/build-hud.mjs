import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const minifyRawCssPlugin = {
  name: 'minify-raw-css',
  setup(build) {
    build.onResolve({ filter: /\.css\?raw$/ }, (args) => ({
      path: resolve(args.resolveDir, args.path.replace(/\?raw$/, '')),
      namespace: 'raw-css',
    }));
    build.onLoad({ filter: /.*/, namespace: 'raw-css' }, async (args) => {
      const raw = readFileSync(args.path, 'utf8');
      const { code } = await esbuild.transform(raw, {
        loader: 'css',
        minify: true,
        target: 'chrome127',
      });
      return {
        contents: `export default ${JSON.stringify(code.trim())};`,
        loader: 'js',
      };
    });
  },
};

await esbuild.build({
  entryPoints: [resolve(root, 'src/content/hudOverlay.ts')],
  bundle: true,
  format: 'iife',
  minify: true,
  legalComments: 'none',
  drop: ['debugger'],
  target: 'chrome127',
  outfile: resolve(root, 'dist/hud-overlay.js'),
  plugins: [minifyRawCssPlugin],
});

// Minify copied manifest.json in dist/
const distManifest = resolve(root, 'dist/manifest.json');
writeFileSync(distManifest, JSON.stringify(JSON.parse(readFileSync(distManifest, 'utf8'))));
