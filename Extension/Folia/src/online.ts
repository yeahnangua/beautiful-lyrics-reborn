import { loadVerifiedAsset, type Asset } from './auxiliary';

export { mountFolia } from './mount';

// The host imports Folia from a short-lived Blob URL. Load each renderer from
// verified bytes and give it the current runtime's React, stores and helpers.
export function createRendererLoader(assets: Record<string, Asset>, core: object) {
  const modules = new Map<string, Promise<object>>();

  async function load(name: string) {
    const source = await loadVerifiedAsset(assets[name], name);
    const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
    try {
      const renderer = await import(/* @vite-ignore */ url);
      return renderer.default(() => core);
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  return (path: string) => {
    const name = /^\.\/(\w+)\.mjs$/.exec(path)?.[1];
    if (!name || !Object.hasOwn(assets, name)) throw Error('Unknown fullscreen renderer: ' + path);
    let pending = modules.get(name);
    if (!pending) {
      pending = load(name).catch(error => {
        modules.delete(name);
        throw error;
      });
      modules.set(name, pending);
    }
    return pending;
  };
}
