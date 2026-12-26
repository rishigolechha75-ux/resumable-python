// Bundles the library, the CLI and the browser page. esbuild inlines the
// opcode enum, which matters: the interpreter's switch needs literal cases.
import { build } from 'esbuild';

const common = { bundle: true, format: 'esm', target: 'es2022', logLevel: 'warning' };
await Promise.all([
  build({ ...common, platform: 'node', entryPoints: ['src/index.ts'], outfile: 'dist/index.js' }),
  build({ ...common, platform: 'node', entryPoints: ['src/cli.ts'], outfile: 'dist/cli.js', banner: { js: '#!/usr/bin/env node' } }),
  build({ ...common, platform: 'browser', entryPoints: ['web/main.ts'], outfile: 'web/build/main.js', minify: true }),
]);
