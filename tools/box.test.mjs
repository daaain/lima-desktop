// node --test 'tools/*.test.mjs'   (the dev box's image agrees with the repo)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

// A Playwright release looks for its own browser build: the one baked into the box image must be
// the same release package.json pins, or `just ui-e2e` in the box finds no browser (and `playwright
// install` in the box can't fetch one: its host is granted to image builds only).
test("the box image's Playwright is package.json's", () => {
  const pinned = JSON.parse(read('package.json')).devDependencies.playwright;
  const baked = /^ARG PLAYWRIGHT_VERSION=(\S+)$/m.exec(read('box.Dockerfile'))?.[1];
  assert.ok(baked, 'box.Dockerfile has ARG PLAYWRIGHT_VERSION');
  assert.equal(baked, pinned, 'bump ARG PLAYWRIGHT_VERSION in box.Dockerfile with package.json');
});

// The browsers the box can't fetch for itself, each for what's run in it.
test('the box image has the browsers its recipes use, and may fetch them as it is built', () => {
  const baked = /playwright@\S+ install (.*?)(?: \\)?$/m.exec(read('box.Dockerfile'))?.[1].split(' ');
  const hosts = read('foldyard.toml');
  for (const [file, host] of [
    ['e2e-ui/ui.test.mjs', { webkit: 'playwright.download.prss.microsoft.com' }],
    ['tools/menubar-readme.mjs', { webkit: 'playwright.download.prss.microsoft.com' }],
    ['tools/app-icon.mjs', { webkit: 'playwright.download.prss.microsoft.com' }],
  ]) {
    const used = /^import \{ (.*) \} from 'playwright';$/m.exec(read(file))?.[1].split(', ');
    assert.deepEqual(used, Object.keys(host), `the browsers ${file} uses`);
    for (const browser of used) {
      assert.ok(baked?.includes(browser), `box.Dockerfile installs ${browser}, for ${file}`);
      assert.match(hosts, new RegExp(`host = "${host[browser].replaceAll('.', '\\.')}", when = "build"`));
    }
  }
});
