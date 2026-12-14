import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

test('known cities and combined categories localize in both directions', async () => {
  const source = await readFile(new URL('../assets/i18n.js', import.meta.url), 'utf8');
  const context = {
    document: {
      documentElement: { lang: 'ar', dir: 'rtl' },
      querySelectorAll: () => []
    },
    window: {}
  };
  runInNewContext(source, context);

  const { displayValue } = context.window.FKI18n;
  assert.equal(displayValue('Dammam', 'ar'), 'الدمام');
  assert.equal(displayValue('Geda', 'ar'), 'جدة');
  assert.equal(displayValue('Geda', 'en'), 'Jeddah');
  assert.equal(displayValue('Geda, Saudi Arabia', 'en'), 'Jeddah, Saudi Arabia');
  assert.equal(displayValue('Beauty, Lifestyle', 'ar'), 'الجمال ونمط الحياة');
  assert.equal(displayValue('Restaurants & Coverage', 'ar'), 'المطاعم والتغطيات');
  assert.equal(displayValue('الدمام', 'en'), 'Dammam');
  assert.equal(displayValue('جمال وأسلوب حياة', 'en'), 'Beauty, Lifestyle');
  assert.equal(displayValue('الجمال، نمط الحياة', 'en'), 'Beauty, Lifestyle');
  assert.equal(displayValue('Mid', 'ar'), 'متوسط');
  assert.equal(displayValue('ميد', 'en'), 'Mid');
  assert.equal(displayValue('Unlisted place', 'ar'), 'Unlisted place');
});
