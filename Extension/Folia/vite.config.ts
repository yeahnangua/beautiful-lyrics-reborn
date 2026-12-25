import { defineConfig } from 'vite';
import tailwind from '@tailwindcss/postcss';

const inline = process.env.FOLIA_INLINE_ASSETS === '1';
const threeModes = /\/visualizer\/(diorama|machi|metaphor)\//;
const pixiModes = /\/visualizer\/(hanabi|lumiere|sonnet|tempera)\//;

// The first group owns React, the lightweight modes and helpers used by both engines.
// A renderer must only depend on this group, never on another renderer.
function inCore(id: string) {
  if (id.endsWith('/src/online.ts') || /\/(pixiRuntimeHost|paragraphStructure|lucidePath2d)\.ts$/.test(id)) return true;
  return /\/visualizer\/[^/]+\/Visualizer[^/]*\.tsx$/.test(id) && !threeModes.test(id) && !pixiModes.test(id);
}

export default defineConfig({
  plugins: [{
    name: 'isolate-paper-shader-css',
    enforce: 'pre',
    transform(code, id) {
      if (!id.endsWith('/@paper-design/shaders/dist/shader-mount.js')) return;
      const original = 'if (!this.ownerDocument.querySelector("style[data-paper-shader]")) {';
      if (!code.includes(original)) throw new Error('Paper shader CSS injection changed; review the Shadow DOM adapter.');
      return code.replace(original, 'const styleRoot = parentElement.getRootNode();\n    const isolatedRoot = styleRoot instanceof ShadowRoot ? styleRoot : this.ownerDocument;\n    if (!isolatedRoot.querySelector("style[data-paper-shader]")) {')
        .replace('this.ownerDocument.head.prepend(styleElement);', '(styleRoot instanceof ShadowRoot ? styleRoot : this.ownerDocument.head).prepend(styleElement);');
    },
  }],
  css: { postcss: { plugins: [tailwind()] } },
  build: {
    target: 'es2022',
    outDir: 'dist',
    lib: { entry: inline ? 'src/mount.tsx' : 'src/online.ts', formats: [inline ? 'es' : 'cjs'], fileName: () => 'folia.mjs' },
    cssCodeSplit: false,
    assetsInlineLimit: () => true,
    rollupOptions: {
      preserveEntrySignatures: inline ? 'strict' : 'allow-extension',
      output: {
        minify: true,
        chunkFileNames: '[name].mjs',
        codeSplitting: inline ? false : {
          groups: [
            { name: 'core', test: inCore, priority: 10 },
            { name: 'icons', test: /lucide-react\/(dynamicIconImports|dist\/esm\/icons\/)/, priority: 5 },
            { name: 'three', test: threeModes },
            { name: 'pixi', test: id => pixiModes.test(id) || id.includes('/node_modules/pixi.js/') },
          ],
        },
      },
      onwarn(warning, warn) { if (warning.code !== 'MODULE_LEVEL_DIRECTIVE') warn(warning); },
    },
  },
  define: { 'process.env.NODE_ENV': JSON.stringify('production') },
});
