import { copyFileSync } from 'node:fs';
import { build } from 'esbuild';
import { defineConfig } from 'tsup';

/**
 * The worker (src/dalux/media-worker.ts) is bundled on its own, libraries included, and put into the package's code as
 * a string (src/dalux/worker-source.ts), so it runs from a data: URL without a file of its own at run time. Its
 * libraries' `require` calls get Node's built-in modules only (process.getBuiltinModule).
 */
const inlineWorker = {
  name: 'inline-worker',
  setup(builder: {
    onResolve: (options: { filter: RegExp }, callback: (args: { path: string }) => { path: string; namespace: string }) => void;
    onLoad: (options: { filter: RegExp; namespace: string }, callback: () => Promise<{ contents: string; loader: 'ts' }>) => void;
  }) {
    // The import of ./worker-source.js goes to this plugin's own namespace, ahead of tsup's loaders for files on disk.
    builder.onResolve({ filter: /(^|[\/])worker-source(\.js|\.ts)?$/ }, args => ({ path: args.path, namespace: 'inline-worker' }));
    builder.onLoad({ filter: /.*/, namespace: 'inline-worker' }, async () => {
      const result = await build({
        entryPoints: ['src/dalux/media-worker.ts'],
        bundle: true,
        platform: 'node',
        format: 'esm',
        target: 'node22',
        write: false,
        minify: true,
        legalComments: 'eof',
        // The worker needs Node's own modules only: `require` gives those and refuses anything else, so nothing is
        // ever loaded from the working directory or node_modules at run time.
        banner: {
          js: "/*! mcp-server-dalux image worker. Bundles jpeg-js (BSD-3-Clause; decoder Apache-2.0; encoder BSD-3-Clause, Adobe Systems) and pngjs (MIT): copyright notices and license texts in THIRD_PARTY_LICENSES.txt of the package. */\nconst require=(name)=>{const found=process.getBuiltinModule(name);if(!found)throw new Error('Only Node built-in modules are available in the worker.');return found;};",
        },
      });
      const code = result.outputFiles[0]!.text;
      return { contents: `export const WORKER_SOURCE: string | undefined = ${JSON.stringify(code)};`, loader: 'ts' };
    });
  },
};

export default defineConfig({
  entry: ['src/transports/stdio.ts', 'src/transports/http.ts', 'src/gateway.ts'],
  format: ['esm'],
  dts: true,
  clean: true,
  sourcemap: true,
  esbuildPlugins: [inlineWorker],
  // The notices of the bundled libraries travel with dist/ too, for a host that copies only the built files.
  onSuccess: async () => {
    copyFileSync('NOTICE', 'dist/NOTICE');
    copyFileSync('THIRD_PARTY_LICENSES.txt', 'dist/THIRD_PARTY_LICENSES.txt');
  },
});
