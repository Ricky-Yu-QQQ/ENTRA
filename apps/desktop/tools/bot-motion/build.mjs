import { build } from 'esbuild';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const android = process.argv[2] === '--android';
const output = android ? resolve(process.argv[3]) : fileURLToPath(new URL('./build/Bot-Studio.html', import.meta.url));
process.chdir(fileURLToPath(new URL('.', import.meta.url)));
await mkdir(dirname(output), { recursive: true });
const license = new URL('../LICENSE', import.meta.resolve('three'));
const result = await build({
  absWorkingDir: process.cwd(),
  entryPoints: [android ? 'android.js' : 'studio.js'],
  bundle: true,
  write: false,
  minify: true,
  target: 'es2022',
  banner: { js: '/*\n' + (await readFile(license, 'utf8')) + '*/' },
});
const html = android
  ? '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'"><!-- script -->'
  : await readFile('index.html', 'utf8');
const css = android ? '' : await readFile('studio.css', 'utf8');
await writeFile(output, html
  .replace('<!-- style -->', () => '<style>' + css + '</style>')
  .replace('<!-- script -->', () => '<script>' + result.outputFiles[0].text + '</script>'));
