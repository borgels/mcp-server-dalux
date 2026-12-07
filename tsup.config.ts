import { build } from 'esbuild';
import { defineConfig } from 'tsup';

/**
 * The worker (src/dalux/media-worker.ts) is bundled on its own, libraries included, and put into the package's code as
 * a string (src/dalux/worker-source.ts), so it runs from a data: URL without a file of its own at run time. Builtins are
 * loaded through a require made at the current directory: a data: module cannot resolve anything else, and needs nothing
 * else.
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
        banner: { js: "import{createRequire as __daluxRequire}from'node:module';const require=__daluxRequire(process.cwd()+'/');" },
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
});
