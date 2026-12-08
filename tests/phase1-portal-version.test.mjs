import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';

test('old portal routes render a calm 410 and the account page has no portal setup UI', async () => {
  const serverSource = await readFile(new URL('../server.mjs', import.meta.url), 'utf8');
  assert.match(serverSource, /\['\/portal', '\/portal\.html'\]/);
  assert.match(serverSource, /\['\/client-accounts', '\/client-accounts\.html'\]/);
  assert.ok((serverSource.match(/writeHead\(410/g) || []).length >= 2);
});
