import { build } from 'vite';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateNebbiaFiles } from './nebbia-strokes-build.mjs';
import { licenseBanner, licenseURL } from '../Spices/Build/License.mjs';
import { createHash } from 'node:crypto';

// CSS stays inside the Folia Shadow DOM in both builds.
process.chdir(fileURLToPath(new URL('.', import.meta.url)));
const auxiliary = await generateNebbiaFiles();
const strokes = auxiliary.get('nebbia-strokes.json');
if (!strokes) throw Error('Missing Nebbia stroke data');
const strokeHash = createHash('sha256').update(strokes).digest('hex');
const strokeAsset = { file: `beautiful-lyrics-reborn-nebbia.${strokeHash.slice(0,16)}.json`, sha256: strokeHash };
const cappellaDirectory = 'vendor/src/components/visualizer/cappella';
const images = {};
for (const folder of ['avatar', 'emo']) {
  const files = (await readdir(join(cappellaDirectory, folder))).filter(file => file.endsWith('.webp')).sort();
  if (!files.length) throw Error('Missing Cappella ' + folder + ' images');
  for (const file of files) {
    images[folder + '/' + file] = 'data:image/webp;base64,' + (await readFile(join(cappellaDirectory, folder, file))).toString('base64');
  }
}
const cappella = JSON.stringify(images);
const cappellaHash = createHash('sha256').update(cappella).digest('hex');
const cappellaAsset = { file: 'beautiful-lyrics-reborn-cappella.' + cappellaHash.slice(0, 16) + '.json', sha256: cappellaHash };
const inline = process.env.FOLIA_INLINE_ASSETS === '1';
const outDir = inline ? 'dist-inline' : 'dist';
const banner = inline ? '' : licenseBanner(await readFile(licenseURL, 'utf8'));
const renderers = {};

// Rolldown lowers internal dynamic imports to promise-wrapped require calls.
// Wrap each chunk as a module factory so Blob imports need no relative URLs,
// globals, or runtime source rewrites. Only the entry can load async chunks.
function moduleFactory(chunk) {
  return `function (require) {\nconst exports = {};\n${chunk.code}\nreturn exports;\n}`;
}

function packageRenderers(bundle, emitFile) {
  const entry = bundle['folia.mjs'];
  if (!entry.isEntry || entry.imports.length) throw Error('Folia entry must be self-contained');
  for (const chunk of Object.values(bundle)) {
    if (chunk.type !== 'chunk' || chunk === entry) continue;
    if (!['three', 'pixi', 'icons'].includes(chunk.name) || chunk.fileName !== chunk.name + '.mjs'
      || chunk.imports.some(file => file !== entry.fileName)
      || chunk.dynamicImports.some(file => file !== entry.fileName && file !== chunk.fileName)) {
      throw Error('Unexpected Folia renderer dependency: ' + chunk.fileName);
    }
    const source = banner + 'export default ' + moduleFactory(chunk) + '\n';
    const sha256 = createHash('sha256').update(source).digest('hex');
    const file = 'beautiful-lyrics-reborn-renderer.' + sha256.slice(0, 16) + '.mjs';
    renderers[chunk.name] = { file, sha256 };
    delete bundle[chunk.fileName];
    emitFile({ type: 'asset', fileName: file, source });
  }
  if (Object.keys(renderers).length !== 3) throw Error('Missing Folia renderer');
  entry.code = [
    'const core = (' + moduleFactory(entry) + ')(path => loadRenderer(path));',
    'const loadRenderer = core.createRendererLoader(' + JSON.stringify(renderers) + ', core);',
    'export const mountFolia = core.mountFolia;',
  ].join('\n');
}

const bundledPackages = new Set();
await build({ build: { outDir }, define: {
  __NEBBIA_ASSET__: inline ? 'undefined' : JSON.stringify(strokeAsset),
  __NEBBIA_INLINE__: inline ? JSON.stringify(strokes.toString('utf8')) : 'undefined',
  __CAPPELLA_ASSET__: inline ? 'undefined' : JSON.stringify(cappellaAsset),
  __CAPPELLA_INLINE__: inline ? JSON.stringify(cappella) : 'undefined',
}, plugins: [{
  name: 'folia-license-inventory',
  generateBundle(_options, bundle) {
    if (!inline) packageRenderers(bundle, asset => this.emitFile(asset));
    for (const id of this.getModuleIds()) {
      const suffix = id.split('/node_modules/').at(-1);
      if (suffix === id || !suffix) continue;
      const parts = suffix.split('/');
      bundledPackages.add(parts[0].startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]);
    }
  },
}] });
if (!inline) {
  await writeFile(outDir + '/' + strokeAsset.file, strokes);
  await writeFile(outDir + '/' + cappellaAsset.file, cappella);
  await writeFile(outDir + '/auxiliary.json', JSON.stringify({ nebbia: strokeAsset, cappella: cappellaAsset, ...renderers }));
}
await writeFile(outDir + '/folia.d.mts', "export { mountFolia } from '../src/runtime';\n");
let notices = 'Folia visualizers, chthollyphile and Folia contributors\nSource: https://github.com/chthollyphile/folia-major\nRevision: 3b91924f1e2da7b7f8f9cf1e0cd0b25d4a789e6d\n\n';
notices += await readFile('vendor/LICENSE', 'utf8');
for (const file of ['src/components/visualizer/cappella/avatar/README.md', 'src/components/visualizer/cappella/emo/README.md',
  'src/components/visualizer/nebbia/nebbiaRaindrop.LICENSE.txt']) {
  notices += `\n--- ${file} ---\n` + await readFile('vendor/' + file, 'utf8');
}
for (const [name, content] of auxiliary) if (name !== 'nebbia-strokes.json') notices += `\n--- ${name} ---\n` + content.toString('utf8');
for (const name of [...bundledPackages].sort()) {
  const directory = join('node_modules', name);
  const pkg = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));
  notices += `\n\n--- ${name} ${pkg.version} (${pkg.license ?? 'see package license'}) ---\n`;
  for (const file of (await readdir(directory)).filter(file => /^(licen[cs]e|copying|notice)(\.|$)/i.test(file)).sort()) {
    notices += await readFile(join(directory, file), 'utf8');
  }
}
await writeFile(outDir + '/THIRD_PARTY_NOTICES.txt', notices);
const runtime = await readFile(outDir + '/folia.mjs', 'utf8');
await writeFile(outDir + '/folia.mjs', `${banner}/*!\n${notices.replaceAll('*/', '* /')}\n*/\n${runtime}`);
