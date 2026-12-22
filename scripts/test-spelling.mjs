import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SpellChecker } from '../src/utils/spelling.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const fixture = JSON.parse(
  fs.readFileSync(path.join(rootDir, 'src', 'data', 'spelling_test_cases.json'), 'utf-8'),
);
const commonEnglish = JSON.parse(
  fs.readFileSync(path.join(rootDir, 'src', 'data', 'common_english.json'), 'utf-8'),
);

const checker = new SpellChecker(
  fixture.library_counts,
  fixture.visual_words,
  commonEnglish.words,
);

let passed = 0;
for (const c of fixture.cases) {
  const actual = checker.correctQuery(c.input);
  assert.equal(
    actual,
    c.expected,
    `Case "${c.name}": input=${JSON.stringify(c.input)} expected=${JSON.stringify(c.expected)} got=${JSON.stringify(actual)}`,
  );
  passed += 1;
}

console.log(`JS spelling tests passed: ${passed}/${fixture.cases.length}`);
