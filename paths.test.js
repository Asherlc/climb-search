import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { slug, sectionSlug, assignSlugs } from './paths.js';

test('slug normalizes diacritics and punctuation and keeps non-Latin letters', () => {
  assert.equal(slug('Café Crème'), 'cafe-creme');
  assert.equal(slug('5.10 Crack'), '5-10-crack');
  assert.equal(slug('  Yosemite Valley! '), 'yosemite-valley');
  assert.equal(slug('Ακρόπολη / 岩'), 'ακροπολη-岩');
  assert.equal(slug('!!!'), 'unnamed');
  assert.equal(slug(''), 'unnamed');
  assert.ok(!slug('5.10 Crack').includes('.'));
});

test('assignSlugs disambiguates duplicates and avoids later collisions', () => {
  assert.deepEqual(assignSlugs(['Foo', 'Foo', 'Foo']), ['foo', 'foo-2', 'foo-3']);
  assert.deepEqual(assignSlugs(['Foo', 'Foo 2', 'Foo']), ['foo', 'foo-2', 'foo-3']);
  assert.deepEqual(assignSlugs(['Yosemite Valley', '5.10 Crack', 'Yosemite Valley']),
    ['yosemite-valley', '5-10-crack', 'yosemite-valley-2']);
  assert.deepEqual(assignSlugs(['', '???']), ['unnamed', 'unnamed-2']);
});

test('area names take precedence over climb names with the same slug', () => {
  const areas = [{ name: 'The Wall' }, { name: 'The Wall' }];
  const climbs = [{ name: 'The Wall' }, { name: 'Other' }];
  assert.deepEqual(assignSlugs([...areas.map(a => a.name), ...climbs.map(c => c.name)]),
    ['the-wall', 'the-wall-2', 'the-wall-3', 'other']);
});

test('directory place names are unique within each section, which leads the path', () => {
  const directory = JSON.parse(readFileSync(new URL('./directory.json', import.meta.url), 'utf8'));
  const sections = Object.keys(directory).map(sectionSlug);
  assert.equal(new Set(sections).size, sections.length);
  assert.ok(sections.includes('united-states'));
  for (const places of Object.values(directory)) {
    const slugs = assignSlugs(places);
    assert.equal(new Set(slugs).size, slugs.length);
  }
  const georgia = Object.entries(directory).filter(([, places]) => places.includes('Georgia'))
    .map(([section, places]) => [sectionSlug(section), assignSlugs(places)[places.indexOf('Georgia')]]);
  assert.deepEqual(georgia, [['united-states', 'georgia'], ['europe', 'georgia'], ['asia', 'georgia']]);
});
