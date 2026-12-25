import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Page } from '@playwright/test';
import type { Asset } from '../src/auxiliary';

const dist = new URL('../dist/', import.meta.url);
export const assets: Record<string, Asset> = JSON.parse(readFileSync(new URL('auxiliary.json', dist), 'utf8'));

export async function serveAssets({ page }: { page: Page }) {
  for (const { file } of Object.values(assets)) {
    await page.route('**/' + file, route => route.fulfill({
      path: fileURLToPath(new URL(file, dist)),
      contentType: file.endsWith('.mjs') ? 'text/javascript' : 'application/json',
      headers: { 'Access-Control-Allow-Origin': '*' },
    }));
  }
}
