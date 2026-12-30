// The built UI in WebKit, Tauri's engine on macOS and Linux (Playwright's own build of it, not
// Safari), against the fake backend (fake-backend.js): each page says what
// it should about the invented fleet, in light and dark, and is photographed for the README.
//
//   pnpm build && node --test e2e-ui/            screenshots into .snapshots/ui/
//   LD_SCREENSHOT_DIR=docs/assets/screens …      where CI (and `just screenshots`) puts them
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { webkit } from 'playwright';
import { configuredPolicy, serveAsTauri } from './tauri-csp.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const shots = resolve(root, process.env.LD_SCREENSHOT_DIR ?? '.snapshots/ui');
// Another port where something else already serves on 4173 (another worktree's run), or the test would load that.
const PORT = Number(process.env.LD_UI_PORT ?? 4173);
const base = `http://127.0.0.1:${PORT}`;
// A fixed moment, so the invented history (a function of time) draws the same picture every run.
const NOW = new Date('2026-11-10T14:30:00Z');

let server;
let browser;

before(async () => {
  await mkdir(shots, { recursive: true });
  if (await fetch(base).then((r) => r.ok, () => false)) throw new Error(`something already serves ${base}: set LD_UI_PORT to another port`);
  server = spawn('pnpm', ['exec', 'vite', 'preview', '--port', String(PORT), '--strictPort', '--host', '127.0.0.1'], { cwd: root, stdio: 'pipe' });
  let log = '';
  server.stdout.on('data', (d) => (log += d));
  server.stderr.on('data', (d) => (log += d));
  for (let i = 0; ; i++) {
    if (await fetch(base).then((r) => r.ok, () => false)) break;
    if (i > 100 || server.exitCode != null) throw new Error(`vite preview didn't come up (run pnpm build first):\n${log}`);
    await new Promise((r) => setTimeout(r, 200));
  }
  browser = await webkit.launch();
});

after(async () => {
  await browser?.close();
  server?.kill();
});

/**
 * Waits until the settings the fake backend holds satisfy `ok` (run here, on what it answers), and
 * gives them. Not `waitForFunction` with an async function: the promise it returns is truthy, so it
 * would pass at once.
 */
async function settingsCome(page, ok, timeout = 3000) {
  const until = Date.now() + timeout;
  for (;;) {
    const s = await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('settings'));
    if (ok(s)) return s;
    if (Date.now() > until) assert.fail(`the settings never came to that: ${JSON.stringify(s)}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** Waits until nothing on the page is moving. A detail unfolds from no height, and WebKit gives text with
 * none as '' (`innerText`): on a slow machine, that's what a test reads if it doesn't wait. */
const still = (page) => page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running'));

/** Waits for a control in a detail just opened, and for the detail to have unfolded: at its end what's
 * in it moves, and a click at that very moment is let go of beside what it pressed, so isn't one. */
const unfolded = async (page, control) => {
  await control.waitFor();
  await still(page);
  return control;
};

/** Waits until each VM's volumes are measured (all at once, in one answer, so one drawn is enough; a test's own
 * may have no size) and their lines at rest. A measurement that lands while a line is
 * pressed puts a bar where the mouse went down on "not measured", and the browser then makes no click of it. */
const volumesMeasured = async (page) => {
  await page.waitForFunction(() => {
    // A VM may have none.
    const vms = [...document.querySelectorAll('.lines.items section')].filter((vm) => vm.querySelector('.line'));
    return vms.length > 0 && vms.every((vm) => vm.querySelector('.line .drawn'));
  });
  await still(page);
};

/** `init`, if given, runs in the page before the app does (after the fake backend is set up). */
async function open(path, { dark = false, width = 1320, height = 900, init } = {}) {
  const context = await browser.newContext({
    viewport: { width, height }, deviceScaleFactor: 1.5, colorScheme: dark ? 'dark' : 'light', locale: 'en-GB', timezoneId: 'UTC',
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await page.clock.setFixedTime(NOW);
  await page.addInitScript({ path: join(root, 'e2e-ui/fake-backend.js') });
  if (init) await page.addInitScript(init);
  await page.goto(base + path);
  return { page, errors, close: () => context.close() };
}

async function shoot(page, name) {
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: join(shots, `${name}.png`), fullPage: true, animations: 'disabled' });
}

for (const dark of [false, true]) {
  const suffix = dark ? '-dark' : '';

  test(`VM overview${suffix}`, async () => {
    const { page, errors, close } = await open('/', { dark });
    // A restart nudged only where a VM holds far more than its guest needs: lantern, mostly idle in 16 GiB.
    await page.locator('p.restart').first().waitFor();
    assert.deepEqual(
      await page.locator('p.restart').evaluateAll((els) => els.map((e) => e.closest('article').querySelector('a.name').textContent)),
      ['lantern'],
    );
    assert.match(await page.locator('p.restart').first().textContent(), /^[\d.]+ GiB more than it needs: restart to free it$/);
    await page.getByRole('heading', { level: 1 }).waitFor();
    // ember has stopped answering, which outranks the two VMs past three quarters.
    assert.equal(await page.getByRole('heading', { level: 1 }).innerText(), "ember isn't answering.");
    const atlas = page.locator('article', { hasText: 'atlas' }).first();
    // Each VM's part of the page is named for it.
    assert.equal(await page.getByRole('article', { name: 'atlas', exact: true }).count(), 1);
    // Pressure is work waiting: "stalled" is kept for a VM that has stopped answering.
    assert.match(await atlas.innerText(), /\d+ % · waiting \d+\.\d %/);
    assert.doesNotMatch(await atlas.innerText(), /· stalled/);
    assert.match(await atlas.innerText(), /More than three quarters of its memory is in use\. One container has exited\./);
    assert.match(await page.locator('article', { hasText: 'quill' }).innerText(), /Its disk is past three quarters too\./);
    const harbor = page.locator('article', { hasText: 'harbor' });
    assert.match(await harbor.innerText(), /1 OOM/);
    // The kill three hours ago is in the range the app opens on, 24 h, and said so once its history is here.
    await harbor.getByText('One process was killed for lack of memory in the last 24 h.').waitFor();
    assert.match(await page.locator('article', { hasText: 'ember' }).innerText(), /podman 4\.3\.1 in this VM is too old/);
    assert.match(await page.locator('.stopped').innerText(), /Five are not running\./);
    // Listed by name, and the first one's history has arrived.
    assert.equal(await page.locator('article .name').first().innerText(), 'atlas');
    await atlas.locator('.sketch:not(.empty)').first().waitFor();
    // Capacity is drawn against the host.
    assert.match(await page.locator('.capacities').innerText(), /128\.0 GiB on this computer/);
    // What the VMs hold of this computer's RAM, and less with compressed memory at its compressed size.
    assert.match(await page.locator('[data-ram]').innerText(), /^The running VMs hold [\d.]+ GiB of this computer's RAM, as Activity Monitor counts it; [\d.]+ GiB with what macOS has compressed/);
    // A stopped VM's disk image counts, and hovering its block says whose it is.
    await page.locator('.capacity', { hasText: 'Disk' }).locator('.block[data-tip^="foundry, not running"]').hover();
    assert.match(await page.locator('.capacity', { hasText: 'Disk' }).innerText(), /foundry not running · 61\.0 GiB/);
    await page.mouse.move(0, 0);
    await shoot(page, `overview${suffix}`);
    // A chart's card, for the gallery: harbor's memory chart, pointed at a stretch three quarters of
    // the way in, cropped to the VM and its card.
    const vm = page.locator('article', { has: page.locator('a.name', { hasText: /^harbor$/ }) });
    const chart = vm.locator('.meter').first().locator('.sketch');
    await chart.locator('svg').waitFor();
    await vm.evaluate((el) => el.scrollIntoView({ block: 'center' }));
    const c = await chart.boundingBox();
    await page.mouse.move(c.x + c.width * 0.75, c.y + c.height / 2);
    await page.mouse.move(c.x + c.width * 0.75 + 1, c.y + c.height / 2);
    const card = page.locator('[role=tooltip].card');
    await card.waitFor({ timeout: 1500 });
    assert.match(await card.innerText(), /^Memory, \d\d:\d\d–\d\d:\d\d\s+of 7\.8 GiB\nAverage in these 14 min\n[\s\S]*Peak in the last 24 h\n/);
    // The rows below are hidden while it's taken, so the card hangs over the page, not half a VM.
    const below = (hide) => vm.evaluate((el, hide) => {
      for (const o of document.querySelectorAll('main article, main .stopped'))
        if (o !== el && el.compareDocumentPosition(o) & Node.DOCUMENT_POSITION_FOLLOWING) o.style.visibility = hide ? 'hidden' : '';
    }, hide);
    await below(true);
    await page.evaluate(() => document.fonts.ready);
    const [a, t] = [await vm.boundingBox(), await card.boundingBox()];
    const pad = 16;
    const x = Math.max(0, Math.min(a.x, t.x) - pad), y = Math.max(0, Math.min(a.y, t.y) - pad);
    await page.screenshot({
      path: join(shots, `overview-card${suffix}.png`), animations: 'disabled',
      clip: { x, y, width: Math.max(a.x + a.width, t.x + t.width) + pad - x, height: Math.max(a.y + a.height, t.y + t.height) + pad - y },
    });
    await below(false);
    await page.mouse.move(0, 0);
    assert.deepEqual(errors, []);
    await close();
  });

  test(`VM detail${suffix}`, async () => {
    const { page, errors, close } = await open('/vm/harbor', { dark });
    await page.getByRole('heading', { level: 1 }).waitFor();
    // The kill was three hours ago: narrow the app's range (in the masthead) to the 6 h that hold it.
    await page.getByRole('group', { name: 'Time range' }).getByRole('button', { name: '6 h' }).click();
    await page.getByText('in the last 6 h, newest first').waitFor();
    await page.getByText('hit its own 1 GiB limit').waitFor();
    // Two hours ago it also stalled, with memory nearly full and nothing killed: that, not the
    // container's own limit, is why it needs more memory.
    await page.getByRole('heading', { level: 1, name: 'harbor needs more memory and CPU, judging by the last 6 h.' }).waitFor();
    // On vz, what it costs the computer, what its guest needs, and that a restart gives back most of the rest.
    assert.match(
      await page.locator('figure p.note', { hasText: 'On vz' }).innerText(),
      /^On vz, guest memory is only backed as it's touched, and isn't given back when the guest frees it: right now this VM costs your computer [\d.]+ GiB of RAM, and its guest needs [\d.]+ GiB\. Restarting the VM gives back most of the rest\.$/,
    );
    assert.match(
      await page.locator('figure', { hasText: 'Memory' }).first().innerText(),
      /The VM ran out of memory and stalled once in the last 6 h\. 1 OOM kill was a container hitting its own memory limit\./,
    );
    const oom = await page.locator('#oom').innerText();
    assert.match(oom, /hit its own 1 GiB limit/);
    assert.match(oom, /^Out of memory\n/);
    assert.match(oom, /1 kill and 1 stall in the last 6 h, newest first · 1 kill hit a container's own limit · 1 stall because the whole VM ran out of memory\n/);
    assert.match(oom, /VM stalled/);
    assert.match(oom, /The VM ran out of memory and stalled instead of killing anything \(7\.4 GiB of 7\.8 GiB in use, memory pressure up to 25\.0 %\)/);
    assert.match(oom, /It answered again after 17 min\./);
    assert.match(oom, /harbor-devbox\s+largest, 5\.9 GiB/);
    await page.locator('.u-over').first().waitFor();
    await shoot(page, `vm${suffix}`);
    assert.deepEqual(errors, []);
    await close();
  });

  test(`Containers${suffix}`, async () => {
    const { page, errors, close } = await open('/containers', { dark });
    await page.getByRole('heading', { level: 1 }).waitFor();
    assert.equal(await page.getByRole('heading', { level: 1 }).innerText(), '17 of 19 containers are running.');
    assert.match(await page.locator('main').innerText(), /ember: podman 4\.3\.1 in this VM is too old/);
    await page.locator('.sketch:not(.empty)').first().waitFor();
    await page.locator('.share:not(.empty)').first().waitFor();
    await shoot(page, `containers${suffix}`);
    assert.deepEqual(errors, []);
    await close();
  });

  test(`Images${suffix}`, async () => {
    const { page, errors, close } = await open('/images', { dark });
    await page.getByText('atlas_frontend').first().waitFor();
    assert.equal(await page.getByRole('heading', { level: 1 }).innerText(), "Seven of 27 images aren't used by any container.");
    assert.match(await page.locator('p.lede').innerText(), /^quill's disk is past three quarters\. Three unused images are dangling/);
    // The fullest disk leads, and within it what no container uses.
    const quill = page.locator('section').first();
    assert.match(await quill.locator('h2').innerText(), /^quill\s+holds four images; two aren't used\.$/);
    assert.match(await quill.locator('.line').first().innerText(), /untagged[\s\S]*no container/);
    // An old podman's VM: no containers in the snapshot, but its engine counts the one on alpine.
    assert.match(await page.locator('section', { hasText: 'ember' }).innerText(), /ember\s+holds one image, in use\./);
    // Measured as the app starts, it says what removing the unused would free.
    await page.getByText('would free at least').waitFor();
    assert.match(await page.locator('p.lede').innerText(), /Removing the unused ones would free at least 6\.3 GiB\./);
    assert.match(await quill.locator('.line').first().innerText(), /frees 2\.2 GiB/);
    await shoot(page, `images${suffix}`);
    assert.deepEqual(errors, []);
    await close();
  });

  test(`Volumes${suffix}`, async () => {
    const { page, errors, close } = await open('/volumes', { dark });
    await page.getByText('atlas_pgdata').first().waitFor();
    // Sizes and users come from a measurement taken as the app starts.
    await page.getByRole('heading', { level: 1, name: /aren't used/ }).waitFor();
    // Under the Size head is the size, drawn.
    const sizeHead = page.locator('.column-heads > button', { hasText: 'Size' });
    const sizeCell = () => page.locator('.line').first().locator(':scope > *').nth(1);
    assert.equal(await page.getByRole('heading', { level: 1 }).innerText(), "Four of 11 volumes aren't used by any container.");
    assert.equal(await page.locator('p.lede').innerText(), "quill's disk is past three quarters. Removing the unused ones would free 8.1 GiB.");
    const quill = page.locator('section').first();
    assert.match(await quill.locator('h2').innerText(), /^quill\s+holds three volumes; two aren't used\.$/);
    assert.match(await quill.locator('.line').first().innerText(), /quill_target[\s\S]*6\.2 GiB[\s\S]*no container/);
    assert.equal((await sizeCell().boundingBox()).x, (await sizeHead.boundingBox()).x);
    await shoot(page, `volumes${suffix}`);
    assert.deepEqual(errors, []);
    await close();
  });

  test(`Settings${suffix}`, async () => {
    const { page, errors, close } = await open('/settings', { dark });
    const headline = page.getByRole('heading', { level: 1 });
    await headline.waitFor();
    assert.equal(await headline.innerText(), 'Each running VM is measured every second.');
    await page.getByRole('button', { name: '5 s' }).click();
    await page.getByRole('heading', { level: 1, name: /every 5 seconds/ }).waitFor();
    assert.equal(await page.getByRole('button', { name: '5 s' }).getAttribute('aria-pressed'), 'true');
    assert.equal(await page.getByRole('link', { name: 'Settings' }).getAttribute('aria-current'), 'page');
    await shoot(page, `settings${suffix}`);
    assert.deepEqual(errors, []);
    await close();
  });

  test(`Menu bar popover${suffix}`, async () => {
    // As the backend opens it: a window 396 px wide, under the memory item.
    const { page, errors, close } = await open('/menubar?tab=mem', { dark, width: 396, height: 560 });
    await page.locator('.legend .row[data-vm]').first().waitFor();
    // Only the page: none of the main window's chrome.
    assert.equal(await page.getByRole('link', { name: 'Settings' }).count(), 0);
    assert.equal(await page.getByRole('tab', { name: 'Memory' }).getAttribute('aria-selected'), 'true');
    assert.match(await page.locator('.big').innerText(), /^\d+ %$/);
    assert.match(
      await page.locator('.of').innerText(),
      /^of this computer's 128\.0 GiB in use: the VMs \d+\.\d GiB, wired \d+\.\d GiB, everything else \d+\.\d GiB$/,
    );
    // A row per running VM, the largest first, each with its peak over the range it opens on.
    assert.deepEqual(await page.locator('.legend .row[data-vm] .name').allInnerTexts(), ['atlas', 'harbor', 'lantern', 'quill', 'ember']);
    await page.waitForFunction(() => /peak \d+\.\d GiB in 1 h/.test(document.querySelector('.legend').innerText));
    assert.equal(await page.getByRole('group', { name: 'Over the last' }).getByRole('button', { name: '1 h' }).getAttribute('aria-pressed'), 'true');
    // ember has stopped answering.
    assert.match(await page.locator('.row[data-vm="ember"] .name').getAttribute('class'), /\bhot\b/);
    // Wired memory has its own row and band, between the VMs and everything else.
    assert.match(await page.locator('.legend').innerText(), /ember[\s\S]*wired\s+\d+\.\d GiB\s+kernel, GPU and drivers[\s\S]*everything else[\s\S]*free/);
    assert.equal(await page.locator('svg path.band.vm').count(), 5);
    assert.equal(await page.locator('svg path.band.wired').count(), 1);
    assert.match(await page.locator('footer').innerText(), /Recording every 1 s/);
    // The busiest containers under the VM each runs in, and the busiest apps under everything else.
    await page.locator('.legend .row[data-app]').first().waitFor();
    assert.deepEqual(await page.locator('.legend .row .name').allInnerTexts(), [
      'atlas', 'frontend', 'harbor', 'harbor-devbox', 'app', 'lantern', 'lantern-devbox', 'quill', 'quill-devbox', 'ember',
      'wired', 'everything else', 'Google Chrome', 'Visual Studio Code', 'Slack', 'WindowServer', 'Mail', 'free',
    ]);
    assert.match(await page.locator('.row[data-container="harbor-devbox"] .part').innerText(), /^harbor-devbox\s+2\.\d GiB$/);
    // Under a VM's peak, on the line its first container leaves spare, what it's allocated; a VM with
    // nothing listed under it (ember) stays one line, and says nothing of it.
    assert.deepEqual(await page.locator('[data-allocated]').evaluateAll((els) => els.map((e) => [e.dataset.allocated, e.closest('.row').dataset.container, e.textContent])), [
      ['atlas', 'frontend', '48.0 GiB allocated to VM'], ['harbor', 'harbor-devbox', '8.0 GiB allocated to VM'],
      ['lantern', 'lantern-devbox', '16.0 GiB allocated to VM'], ['quill', 'quill-devbox', '8.0 GiB allocated to VM'],
    ]);
    assert.equal(await page.locator('[data-allocated="harbor"]').getAttribute('title'), 'harbor is allocated 8.0 GiB of memory');
    // Under the allocation, what the guest needs: on the line a second container leaves (harbor's app),
    // or on one of its own under a lone one (atlas's frontend, quill's devbox, and so on).
    assert.deepEqual(await page.locator('[data-inside]').evaluateAll((els) => els.map((e) => [e.dataset.inside, e.closest('.row').dataset.container ?? null])), [
      ['atlas', null], ['harbor', 'app'], ['lantern', null], ['quill', null],
    ]);
    assert.match(await page.locator('[data-inside="harbor"]').innerText(), /^[\d.]+ GiB needed inside$/);
    assert.match(await page.locator('[data-inside="harbor"]').getAttribute('title'), /^harbor's processes and kernel need [\d.]+ GiB\. The rest of the [\d.]+ GiB it holds/);
    // Both lines over every VM's figure and peak too, ember's (nothing listed) among them.
    for (const name of ['harbor', 'ember']) {
      for (const part of ['.fig', '.aside']) {
        assert.match(await page.locator(`.row[data-vm="${name}"] ${part}`).getAttribute('title'), /^[\d.]+ GiB allocated to VM\n[\d.]+ [MG]iB needed inside$/);
      }
    }
    // It takes no room of its own: a container's line is as tall with it as without.
    const tall = (sel) => page.locator(sel).evaluate((el) => el.getBoundingClientRect().height);
    assert.equal(await tall('.row[data-container="harbor-devbox"]'), await tall('.row[data-container="app"]'));
    // Memory as its share of the use, Activity Monitor's figure in brackets beside it where it has one.
    assert.match(await page.locator('.row[data-app="Google Chrome"]').innerText(), /^Google Chrome\s+5\.\d GiB\s*\(6\.\d\)$/);
    assert.match(await page.locator('.row[data-app="WindowServer"]').innerText(), /^WindowServer\s+1\.\d GiB$/);
    assert.match(await page.locator('.row[data-vm="harbor"] .fig').innerText(), /^[\d.]+ GiB\s*\([\d.]+\)$/);
    assert.match(await page.locator('.row[data-vm="harbor"] .reported').innerText(), /^\([\d.]+\)$/);
    assert.match(await page.locator('.row[data-vm="harbor"] .reported').getAttribute('title'), /^Activity Monitor says [\d.]+ GiB: it counts compressed memory at its full size/);
    assert.equal(await page.locator('.row[data-container="app"]').getAttribute('title'), 'app (the container harbor-app-1)\nMeasured inside harbor: part of its memory above, not more on top of it');
    assert.equal(await page.locator('.row[data-app="Google Chrome"]').getAttribute('title'), 'Google Chrome: its 38 processes added up');
    // The window is asked to fit the page.
    await page.waitForFunction(() => window.__fakeCalls.some((c) => c.cmd === 'fit_popover' && c.args.height > 200));
    await shoot(page, `menubar${suffix}`);
    // CPU's apps at once: the memory tab's samples are recent enough to measure from.
    await page.getByRole('tab', { name: 'CPU' }).click();
    await page.waitForFunction(() => /Google Chrome\s+[\d.]+ cores/.test(document.querySelector('.legend').innerText));
    assert.equal(await page.locator('.row[data-apps]').count(), 0);
    assert.match(await page.locator('.row[data-container="harbor-devbox"] .part').innerText(), /^harbor-devbox\s+\d\.\d cores$/);
    assert.equal(await page.locator('[data-allocated="harbor"]').innerText(), '4 cores allocated to VM');
    assert.equal(await page.locator('[data-allocated="ember"]').count(), 0);
    assert.equal(await page.locator('[data-inside]').count(), 0);
    assert.equal(await page.locator('.row[data-vm="ember"] .fig').getAttribute('title'), '2 cores allocated to VM');
    assert.equal(await page.locator('.row[data-container="harbor-devbox"]').getAttribute('title'), 'harbor-devbox\nMeasured inside harbor: part of its CPU above, not more on top of it');
    assert.equal(await page.locator('.row.sub[data-app]').count(), 5);
    await shoot(page, `menubar-cpu${suffix}`);
    await page.getByRole('tab', { name: 'Disk' }).click();
    await page.waitForFunction(() => /grew [\d.]+ GB in 7 days/.test(document.querySelector('.legend').innerText));
    // No apps or containers for a disk, so no line spare for an allocation.
    assert.equal(await page.locator('.legend .row.sub').count(), 0);
    assert.equal(await page.locator('[data-allocated]').count(), 0);
    await shoot(page, `menubar-disk${suffix}`);
    assert.deepEqual(errors, []);
    await close();
  });
}

test('The popover opens on the tab asked for, switches tabs and keeps each one\'s range', async () => {
  const { page, errors, close } = await open('/menubar?tab=disk', { width: 396, height: 560 });
  const tab = (name) => page.getByRole('tab', { name });
  const range = (name) => page.getByRole('group', { name: 'Over the last' }).getByRole('button', { name });
  await page.locator('.legend .row[data-vm]').first().waitFor();
  assert.equal(await tab('Disk').getAttribute('aria-selected'), 'true');
  assert.equal(await range('7 days').getAttribute('aria-pressed'), 'true');
  // Under 50 GB of the disk free, as Settings has it by default: the figure warns.
  await page.locator('.popover.warm .big.hot').waitFor();
  // A stopped VM's disk image counts, drawn at its size now.
  const foundry = page.locator('.row[data-vm="foundry"]');
  // A disk in powers of 1000, as Finder says it.
  assert.match(await page.locator('.of').innerText(), /^of this computer's 994\.7 GB in use: the VMs \d+\.\d GB, everything else \d+\.\d GB$/);
  assert.match(await foundry.innerText(), /65\.5 GB\s+not running/);
  await page.waitForFunction(() => /grew [\d.]+ GB in 7 days/.test(document.querySelector('.row[data-vm="quill"]').innerText));
  assert.equal(await page.locator('svg path.band.vm').count(), 9);
  assert.equal(await page.locator('svg path.band.wired').count(), 0);
  assert.equal(await page.locator('.legend').getByText('wired').count(), 0);
  // An hour, for a disk filling fast.
  assert.deepEqual(await page.getByRole('group', { name: 'Over the last' }).getByRole('button').allInnerTexts(), ['1 h', '24 h', '7 days', '30 days']);

  await range('30 days').click();
  await page.waitForFunction(() => /in 30 days/.test(document.querySelector('.row[data-vm="quill"]').innerText));
  await tab('CPU').click();
  assert.equal(await tab('CPU').getAttribute('aria-selected'), 'true');
  assert.match(await page.locator('.of').innerText(), /^of this computer's 16 cores in use: the VMs \d+\.\d cores, everything else \d+\.\d cores$/);
  assert.equal(await range('1 h').getAttribute('aria-pressed'), 'true');
  await range('6 h').click();
  await page.waitForFunction(() => /peak [\d.]+ cores in 6 h/.test(document.querySelector('.legend').innerText));
  // Hovering a VM's row brings its band forward, and everything else's its own.
  await page.locator('.row[data-vm="harbor"]').hover();
  assert.equal(await page.locator('svg path.band.vm.hl').count(), 1);
  await page.locator('.row[data-part="rest"]').hover();
  assert.equal(await page.locator('svg path.band.hl').count(), 1);
  assert.equal(await page.locator('svg path.band.rest.hl').count(), 1);

  // Each tab's range is kept for next time.
  await page.reload();
  await tab('Disk').waitFor();
  assert.equal(await range('30 days').getAttribute('aria-pressed'), 'true');
  await tab('CPU').click();
  assert.equal(await range('6 h').getAttribute('aria-pressed'), 'true');

  await page.getByRole('button', { name: 'Open Lima Desktop' }).click();
  await page.getByRole('button', { name: 'Quit' }).click();
  const calls = await page.evaluate(() => window.__fakeCalls.map((c) => c.cmd).filter((c) => c !== 'fit_popover' && c !== 'update_available'));
  assert.deepEqual(calls, ['open_main', 'quit']);
  assert.deepEqual(errors, []);
  await close();
});

test('The popover is told its tab when shown again, watches 2 min move, and fetches nothing while hidden', async () => {
  // Every fetch the page makes, with when (the clock runs, though Date.now is fixed).
  const count = () => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    window.__asked = [];
    window.__TAURI_INTERNALS__.invoke = (cmd, args) => {
      if (cmd === 'host_stack' || cmd === 'snapshot' || cmd === 'top_apps') window.__asked.push({ cmd, args, at: performance.now() });
      return invoke(cmd, args);
    };
  };
  const { page, errors, close } = await open('/menubar?tab=mem', { width: 396, height: 560, init: count });
  const tab = (name) => page.getByRole('tab', { name });
  const range = (name) => page.getByRole('group', { name: 'Over the last' }).getByRole('button', { name });
  await page.locator('.legend .row[data-vm]').first().waitFor();
  assert.deepEqual(await page.getByRole('group', { name: 'Over the last' }).getByRole('button').allInnerTexts(), ['2 min', '15 min', '1 h', '6 h', '24 h']);

  // Shown again under the CPU item, with Settings now dark: the same page, on that tab.
  await page.evaluate(() => window.__fakeEmit('popover-shown', { tab: 'cpu', theme: 'dark' }));
  await page.waitForFunction(() => document.querySelector('[role=tab][aria-selected=true]')?.textContent === 'CPU');
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark');

  // 2 min moves a column a second: fetched again each second.
  await range('2 min').click();
  await page.waitForFunction(() => /peak [\d.]+ cores in 2 min/.test(document.querySelector('.legend').innerText));
  const stacks = () => page.evaluate(() => window.__asked.filter((a) => a.cmd === 'host_stack' && a.args.to - a.args.from === 120_000).length);
  const before = await stacks();
  await page.waitForTimeout(3200);
  assert.ok((await stacks()) - before >= 2, 'fetched again about every second');

  // The busiest apps are asked for at the measuring interval too.
  const appsAsked = () => page.evaluate(() => window.__asked.filter((a) => a.cmd === 'top_apps' && a.args.metric === 'cpu').length);
  assert.ok((await appsAsked()) >= 3, 'apps asked for about every second');

  // Hidden, it fetches nothing, the busiest apps included; shown again, it fetches at once.
  const asked = () => page.evaluate(() => window.__asked.length);
  const visibility = (state) =>
    page.evaluate((s) => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => s });
      document.dispatchEvent(new Event('visibilitychange'));
    }, state);
  await visibility('hidden');
  await page.waitForTimeout(300);
  const hidden = await asked();
  await page.waitForTimeout(2500);
  assert.equal(await asked(), hidden);
  await visibility('visible');
  await page.waitForFunction((n) => window.__asked.length >= n + 2, hidden);
  assert.equal(await tab('CPU').getAttribute('aria-selected'), 'true');
  assert.deepEqual(errors, []);
  await close();
});

for (const dark of [false, true]) {
  test(`The popover's hover${dark ? ', dark' : ''}: a VM, wired memory and everything else come forward`, async () => {
    const { page, errors, close } = await open('/menubar?tab=mem', { dark, width: 396, height: 560 });
    await page.locator('svg path.band.wired').waitFor();
    // Pointing at a band lights its row too.
    await page.locator('svg path.band.wired').dispatchEvent('pointermove');
    await page.waitForFunction(() => document.querySelector('.row[data-part="wired"]')?.classList.contains('hl'));
    assert.equal(await page.locator('svg path.band.hl').count(), 1);
    await page.locator('.row[data-part="rest"]').hover();
    assert.equal(await page.locator('svg path.band.rest.hl').count(), 1);
    await shoot(page, `menubar-hover${dark ? '-dark' : ''}`);
    await page.locator('.row[data-vm="atlas"]').hover();
    assert.equal(await page.locator('svg path.band.vm.hl').count(), 1);
    assert.deepEqual(errors, []);
    await close();
  });
}

test("The popover's CPU apps wait for a second sample, and one that can't be read says so", async () => {
  const { page, errors, close } = await open('/menubar?tab=cpu', { width: 396, height: 560 });
  // Opened on CPU: nothing to measure from yet, so no figures that look real.
  await page.locator('.row[data-apps="pending"]').waitFor();
  assert.equal(await page.locator('.row[data-apps="pending"] .name').innerText(), 'measuring the busiest apps…');
  assert.equal(await page.locator('.row[data-app]').count(), 0);
  // A second later, at the measuring interval, the apps.
  await page.locator('.row[data-app]').first().waitFor();
  assert.equal(await page.locator('.row[data-apps]').count(), 0);
  // Hovering an app lights everything else, which it is part of; a container lights its VM.
  await page.locator('.row[data-app="Google Chrome"]').hover();
  assert.equal(await page.locator('svg path.band.rest.hl').count(), 1);
  await page.locator('.row[data-container="harbor-devbox"]').hover();
  assert.equal(await page.locator('svg path.band.vm.hl').count(), 1);
  assert.match(await page.locator('.row[data-vm="harbor"]').getAttribute('class'), /\bhl\b/);
  // Failing (ps missing, say), the apps already listed stay; a tab with none says it couldn't read them.
  await page.evaluate(() => (window.__fakeTopApps = () => { throw new Error("can't run ps"); }));
  await page.waitForTimeout(1500);
  assert.equal(await page.locator('.row[data-app]').count(), 5);
  await page.getByRole('tab', { name: 'Memory' }).click();
  await page.locator('.row[data-apps="failed"]').waitFor();
  assert.equal(await page.locator('.row[data-apps="failed"] .name').innerText(), "the busiest apps couldn't be read");
  assert.equal(await page.locator('.row[data-apps="failed"]').getAttribute('title'), "Error: can't run ps");
  assert.deepEqual(errors, []);
  await close();
});

test('The popover warns as Settings has it, read again each time it is shown', async () => {
  // Memory about half in use: not past the 75 % it warns past by default.
  const { page, errors, close } = await open('/menubar?tab=mem', { width: 396, height: 560 });
  const tab = (name) => page.getByRole('tab', { name });
  const hot = () => page.locator('.big').evaluate((el) => el.classList.contains('hot'));
  await page.locator('.legend .row[data-vm]').first().waitFor();
  assert.equal(await hot(), false);
  // The disk, with less than the 50 GB free it warns under by default.
  await tab('Disk').click();
  await page.locator('.popover.warm .big.hot').waitFor();

  // Settings changed while the popover was hidden: the disk warns under 25 GB free, and has more.
  await page.evaluate(async () => {
    const s = await window.__TAURI_INTERNALS__.invoke('settings');
    const warn = { ...s.menuBar.warn, diskFreeGb: 25 };
    await window.__TAURI_INTERNALS__.invoke('set_settings', { settings: { ...s, menuBar: { ...s.menuBar, warn } } });
  });
  await page.waitForTimeout(300);
  assert.equal(await hot(), true, 'as it was, until it is shown again');
  await page.evaluate(() => window.__fakeEmit('popover-shown', { tab: 'disk', theme: 'system' }));
  await page.locator('.popover:not(.warm) .big:not(.hot)').waitFor();
  assert.deepEqual(errors, []);
  await close();
});

test('Settings chooses when each menu bar item warns: memory and CPU by the percent in use, the disk by the space left', async () => {
  const { page, errors, close } = await open('/settings');
  const warns = (label) => page.getByRole('combobox', { name: `${label} warns` });
  await warns('Memory').waitFor();
  assert.equal(await warns('Memory').locator('option:checked').innerText(), 'past 75 %');
  assert.equal(await warns('CPU').locator('option:checked').innerText(), 'past 75 %');
  assert.equal(await warns('Disk').locator('option:checked').innerText(), 'under 50 GB free');
  assert.deepEqual(await warns('Memory').locator('option').allInnerTexts(), [
    'past 50 %', 'past 60 %', 'past 70 %', 'past 75 %', 'past 80 %', 'past 85 %', 'past 90 %', 'past 95 %', 'never',
  ]);
  assert.deepEqual(await warns('Disk').locator('option').allInnerTexts(), [
    'under 10 GB free', 'under 25 GB free', 'under 50 GB free', 'under 100 GB free', 'under 200 GB free', 'never',
  ]);

  await warns('Memory').selectOption({ label: 'past 90 %' });
  await settingsCome(page, (s) => s.menuBar.warn.memoryPct === 90);
  await warns('CPU').selectOption({ label: 'never' });
  await settingsCome(page, (s) => s.menuBar.warn.cpuPct === null);
  await warns('Disk').selectOption({ label: 'under 200 GB free' });
  await settingsCome(page, (s) => s.menuBar.warn.diskFreeGb === 200);
  assert.deepEqual((await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('settings'))).menuBar.warn, {
    memoryPct: 90, cpuPct: null, diskFreeGb: 200,
  });
  assert.equal(await warns('CPU').locator('option:checked').innerText(), 'never');
  assert.deepEqual(errors, []);
  await close();
});

test('On Linux, Settings offers each menu bar item\'s drawing and warning only, as a panel shows no figure or name', async () => {
  const { page, errors, close } = await open('/settings', { init: "window.__fakePlatform = 'linux';" });
  const memory = page.getByRole('group', { name: 'Memory drawn in the menu bar as' });
  await memory.waitFor();
  assert.equal(await memory.getByRole('button', { name: 'Trace' }).getAttribute('aria-pressed'), 'true');
  assert.equal(await page.getByRole('combobox', { name: 'Disk warns' }).count(), 1);
  assert.equal(await page.getByRole('checkbox', { name: /figure$/ }).count(), 0);
  assert.equal(await page.getByRole('checkbox', { name: /Name each one/ }).count(), 0);
  const note = await page.locator('section', { has: page.getByRole('heading', { name: 'In the menu bar' }) }).innerText();
  assert.match(note, /An item drawn as None is left out/);
  // The popover's figure warns there too; it's an item's own that isn't offered.
  assert.doesNotMatch(note, /the figure is the percent in use|A name goes small/);
  assert.deepEqual(errors, []);
  await close();
});

test('Settings chooses each menu bar item\'s drawing and figure, and whether closing the window keeps recording', async () => {
  const { page, errors, close } = await open('/settings');
  const stored = () => page.evaluate(() => window.__TAURI_INTERNALS__.invoke('settings'));
  const drawing = (label) => page.getByRole('group', { name: `${label} drawn in the menu bar as` });
  const figure = (label) => page.getByRole('checkbox', { name: `${label} figure` });
  const memory = drawing('Memory');
  await memory.waitFor();
  assert.equal(await memory.getByRole('button', { name: 'Trace' }).getAttribute('aria-pressed'), 'true');
  assert.equal(await drawing('Disk').getByRole('button', { name: 'Bar' }).getAttribute('aria-pressed'), 'true');
  for (const label of ['Memory', 'CPU', 'Disk']) assert.equal(await figure(label).isChecked(), true);

  // The drawing and the figure are chosen apart: memory as its figure alone, the CPU as a trace alone.
  await memory.getByRole('button', { name: 'None' }).click();
  await page.waitForFunction(() => document.querySelector('[aria-label="Memory drawn in the menu bar as"] [aria-pressed="true"]')?.textContent === 'None');
  await figure('CPU').click();
  await settingsCome(page, (s) => !s.menuBar.cpu.figure);
  assert.equal(await figure('CPU').isChecked(), false);
  assert.deepEqual((await stored()).menuBar, {
    memory: { drawing: 'off', figure: true },
    cpu: { drawing: 'trace', figure: false },
    disk: { drawing: 'bar', figure: true },
    names: true,
    warn: { memoryPct: 75, cpuPct: 75, diskFreeGb: 50 },
  });

  const names = page.getByRole('checkbox', { name: /Name each one/ });
  assert.equal(await names.isChecked(), true);
  await names.click();
  await settingsCome(page, (s) => !s.menuBar.names);

  const keep = page.getByRole('checkbox', { name: 'Keep recording, in the menu bar' });
  assert.equal(await keep.isChecked(), true);
  await keep.click();
  await settingsCome(page, (s) => !s.keepRunning);
  assert.equal(await keep.isChecked(), false);
  assert.deepEqual(errors, []);
  await close();
});

const V030 = { version: '0.3.0', url: 'https://github.com/daaain/lima-desktop/releases/tag/v0.3.0' };
const V040 = { version: '0.4.0', url: 'https://github.com/daaain/lima-desktop/releases/tag/v0.4.0' };

/** Two frames: long enough for an answer the fake backend has just given to be drawn. */
const settle = (page) => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
/** Waits until the app has asked about new versions `n` times in all, and the answer is drawn. */
async function asked(page, n) {
  await page.waitForFunction((n) => window.__fakeCalls.filter((c) => c.cmd === 'update_available').length >= n, n);
  await settle(page);
}

for (const dark of [false, true]) {
  test(`A newer version is said beside the status line${dark ? ', dark' : ''}`, async () => {
    const { page, errors, close } = await open('/', { dark, init: `window.__fakeUpdate = ${JSON.stringify(V030)};` });
    const notice = page.locator('.update');
    await notice.waitFor();
    assert.equal((await notice.textContent()).replace(/\s+/g, ' ').trim(), 'Lima Desktop 0.3.0 is out · Download ×');
    await page.locator('.status').waitFor();
    await page.evaluate(() => document.fonts.ready);
    await page.mouse.move(0, 0);
    await page.screenshot({ path: join(shots, `update-notice${dark ? '-dark' : ''}.png`), clip: { x: 0, y: 0, width: 1320, height: 150 }, animations: 'disabled' });
    assert.deepEqual(errors, []);
    await close();
  });
}

test('The new version opens its release page, stays dismissed, and a later one shows again', async () => {
  const { page, errors, close } = await open('/', { init: `window.__fakeUpdate = ${JSON.stringify(V030)};` });
  const notice = page.locator('.update');
  await notice.getByRole('button', { name: 'Download' }).click();
  await page.waitForFunction(() => window.__fakeCalls.some((c) => c.cmd === 'open_url'));
  assert.equal((await page.evaluate(() => window.__fakeCalls.find((c) => c.cmd === 'open_url'))).args.url, V030.url);

  await notice.getByRole('button', { name: 'Dismiss' }).click();
  await notice.waitFor({ state: 'detached' });
  // Remembered: the next time the window opens, 0.3.0 stays put away.
  await page.reload();
  await asked(page, 1);
  assert.equal(await notice.count(), 0);

  // A later version is out: it shows, once the app next asks (here, as the check is switched back on).
  await page.evaluate((v) => (window.__fakeUpdate = v), V040);
  await page.getByRole('link', { name: 'Settings' }).click();
  const check = page.getByRole('checkbox', { name: 'Say when a new version is out' });
  assert.equal(await check.isChecked(), true);
  await check.click();
  await settingsCome(page, (s) => !s.checkUpdates);
  await asked(page, 2);
  assert.equal(await notice.count(), 0, 'nothing is said with the check off');
  await check.click();
  await settingsCome(page, (s) => s.checkUpdates);
  await notice.getByText('Lima Desktop 0.4.0 is out').waitFor();
  assert.deepEqual(errors, []);
  await close();
});

// 0.4.0 out, with what it and 0.3.1 (also newer than the app here) bring, as updates.rs reads them
// from CHANGELOG.md: one with a summary, one without.
const V040_NOTES = {
  ...V040,
  notes: [
    { version: '0.4.0', date: '2026-11-20', text: 'Calmer charts and a faster start.\n\n### Added\n\n- **Charts settle before they move.** The detail of it.\n- **The app starts sooner.** How much sooner.' },
    { version: '0.3.1', date: '2026-11-18', text: '### Fixed\n\n- **A stalled VM is said at once.** <b>Not</b> bold: the text as it is.\n\n### Changed\n\n- **Settings reads better.** See [the guide](https://example.com/guide).' },
  ],
};

test("What's new opens under the masthead: each release since this one, its summary or its leads, the rest under More", async () => {
  const { page, errors, close } = await open('/', { init: `window.__fakeUpdate = ${JSON.stringify(V040_NOTES)};` });
  const notice = page.locator('.update');
  await notice.waitFor();
  assert.equal((await notice.textContent()).replace(/\s+/g, ' ').trim(), "Lima Desktop 0.4.0 is out · What's new · Download ×");
  await notice.getByRole('button', { name: "What's new" }).click();
  const panel = page.getByRole('region', { name: "What's new" });
  await panel.waitFor();
  assert.deepEqual(await panel.getByRole('heading', { level: 3 }).allInnerTexts(), ['0.4.0 · 20 Nov 2026', '0.3.1 · 18 Nov 2026']);
  const [four, three] = [panel.locator('article').nth(0), panel.locator('article').nth(1)];
  // A summary stands for its release; without one, each entry's lead does.
  assert.equal(await four.locator('.glance').innerText(), 'Calmer charts and a faster start.');
  assert.deepEqual(await three.locator('.glance li').allInnerTexts(), ['A stalled VM is said at once.', 'Settings reads better.']);
  // The rest, closed until asked for: as text, a tag in it shown, not obeyed.
  const more = three.locator('details');
  assert.equal(await more.getAttribute('open'), null);
  await more.locator('summary').click();
  assert.match(await more.innerText(), /Fixed\nA stalled VM is said at once\. <b>Not<\/b> bold: the text as it is\./);
  assert.equal(await more.locator('b').count(), 0);
  await more.getByRole('button', { name: 'the guide' }).click();
  await page.waitForFunction(() => window.__fakeCalls.some((c) => c.cmd === 'open_url'));
  assert.equal((await page.evaluate(() => window.__fakeCalls.find((c) => c.cmd === 'open_url'))).args.url, 'https://example.com/guide');
  await shoot(page, 'whats-new');
  await panel.getByRole('button', { name: "Close What's new" }).click();
  await panel.waitFor({ state: 'detached' });
  assert.deepEqual(errors, []);
  await close();
});

test("What's new isn't offered when the notes couldn't be read", async () => {
  const { page, errors, close } = await open('/', { init: `window.__fakeUpdate = ${JSON.stringify(V040)};` });
  const notice = page.locator('.update');
  await notice.waitFor();
  assert.equal(await notice.getByRole('button', { name: "What's new" }).count(), 0);
  assert.deepEqual(errors, []);
  await close();
});

test("In the popover, What's new opens the main window with it open", async () => {
  const { page, errors, close } = await open('/menubar?tab=mem', { width: 396, height: 560, init: `window.__fakeUpdate = ${JSON.stringify(V040_NOTES)};` });
  const notice = page.locator('.newer .update');
  await notice.getByRole('button', { name: "What's new" }).click();
  await page.waitForFunction(() => window.__fakeCalls.some((c) => c.cmd === 'open_main'));
  assert.equal(await page.getByRole('region', { name: "What's new" }).count(), 0, 'not in the popover itself');
  // The main window, opening (it shares the popover's storage), opens it.
  await page.setViewportSize({ width: 1320, height: 900 });
  await page.goto(page.url().replace(/\/menubar.*$/, '/'));
  await page.getByRole('region', { name: "What's new" }).waitFor();
  // Once: the next time the window opens, it's closed.
  await page.reload();
  await page.locator('.update').waitFor();
  assert.equal(await page.getByRole('region', { name: "What's new" }).count(), 0);
  assert.deepEqual(errors, []);
  await close();
});

test("From the popover, What's new opens at once in a main window that was open, though it hadn't heard of the release yet", async () => {
  // The main window, open since before the daily check found 0.4.0: it asks every ten minutes.
  const { page: main, errors, close } = await open('/');
  await asked(main, 1);
  assert.equal(await main.locator('.update').count(), 0);
  await main.evaluate((u) => (window.__fakeUpdate = u), V040_NOTES);
  // The popover, shown since, has heard; it shares the main window's storage (one webview context).
  const popover = await main.context().newPage();
  await popover.clock.setFixedTime(NOW);
  await popover.addInitScript({ path: join(root, 'e2e-ui/fake-backend.js') });
  await popover.addInitScript(`window.__fakeUpdate = ${JSON.stringify(V040_NOTES)};`);
  await popover.goto(`${base}/menubar?tab=mem`);
  await popover.locator('.newer .update').getByRole('button', { name: "What's new" }).click();
  await main.getByRole('region', { name: "What's new" }).waitFor({ timeout: 5000 });
  assert.deepEqual(errors, []);
  await close();
});

test('The popover says a newer version too, above its footer', async () => {
  const { page, errors, close } = await open('/menubar?tab=mem', { width: 396, height: 560, init: `window.__fakeUpdate = ${JSON.stringify(V030)};` });
  const notice = page.locator('.newer .update');
  await notice.waitFor();
  assert.equal((await notice.textContent()).replace(/\s+/g, ' ').trim(), 'Lima Desktop 0.3.0 is out · Download ×');
  await notice.getByRole('button', { name: 'Dismiss' }).click();
  await notice.waitFor({ state: 'detached' });
  assert.equal(await page.locator('.newer').isVisible(), false, 'nothing is left of it');
  assert.deepEqual(errors, []);
  await close();
});

test('The popover, shown again after the check was switched off in Settings, no longer says a newer version', async () => {
  const { page, errors, close } = await open('/menubar?tab=mem', { width: 396, height: 560, init: `window.__fakeUpdate = ${JSON.stringify(V030)};` });
  const notice = page.locator('.newer .update');
  await notice.waitFor();
  // Switched off in the main window's Settings while the popover was hidden.
  await page.evaluate(async () => {
    const s = await window.__TAURI_INTERNALS__.invoke('settings');
    await window.__TAURI_INTERNALS__.invoke('set_settings', { settings: { ...s, checkUpdates: false } });
  });
  await page.evaluate(() => window.__fakeEmit('popover-shown', { tab: 'mem', theme: 'system' }));
  await notice.waitFor({ state: 'detached' });
  assert.deepEqual(errors, []);
  await close();
});

test('With the check switched off, no new version is said', async () => {
  const init = `window.__fakeUpdate = ${JSON.stringify(V030)}; window.__fakeSettings.checkUpdates = false;`;
  const { page, errors, close } = await open('/settings', { init });
  const check = page.getByRole('checkbox', { name: 'Say when a new version is out' });
  await check.waitFor();
  assert.equal(await check.isChecked(), false);
  await asked(page, 1);
  assert.equal(await page.locator('.update').count(), 0);
  assert.deepEqual(errors, []);
  await close();
});

test('A VM that has stopped responding says so on the overview and on its page', async () => {
  const { page, errors, close } = await open('/');
  const ember = page.locator('article', { hasText: 'ember' }).first();
  await ember.waitFor();
  // The overview leads with it, and doesn't describe it from its last reading.
  assert.equal(await page.getByRole('heading', { level: 1 }).innerText(), "ember isn't answering.");
  assert.match(await ember.locator('.sentence').innerText(), /^It hasn't answered for 4 min, though Lima still says it's running\. Its figures are from before\.$/);
  await ember.getByRole('link', { name: 'stalled' }).click();
  await page.getByText("ember hasn't answered for 4 min, though Lima still says it's running.").waitFor();
  assert.equal(await page.getByRole('heading', { level: 1 }).innerText(), "ember isn't answering.");
  const oom = await page.locator('#oom').innerText();
  assert.match(oom, /VM stalled/);
  assert.match(oom, /It has not answered for 4 min so far\./);
  assert.deepEqual(errors, []);
  await close();
});

test('The theme is the computer\'s, or the one chosen in Settings, on every page', async () => {
  const LIGHT = 'rgb(255, 255, 255)';
  const DARK = 'rgb(17, 20, 24)';
  const background = (page) => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  for (const dark of [false, true]) {
    const { page, errors, close } = await open('/settings', { dark });
    const pick = (name) => page.getByRole('group', { name: 'Theme' }).getByRole('button', { name });
    await pick('System').waitFor();
    assert.equal(await pick('System').getAttribute('aria-pressed'), 'true');
    assert.equal(await background(page), dark ? DARK : LIGHT);
    // The other one than the computer's, kept as the app moves between pages.
    await pick(dark ? 'Light' : 'Dark').click();
    await page.waitForFunction((t) => document.documentElement.dataset.theme === t, dark ? 'light' : 'dark');
    assert.equal(await background(page), dark ? LIGHT : DARK);
    await page.getByRole('link', { name: 'VMs' }).click();
    await page.locator('article').first().waitFor();
    assert.equal(await background(page), dark ? LIGHT : DARK);
    await page.getByRole('link', { name: 'Settings' }).click();
    await pick('System').click();
    await page.waitForFunction(() => !('theme' in document.documentElement.dataset));
    assert.equal(await background(page), dark ? DARK : LIGHT);
    assert.deepEqual(errors, []);
    await close();
  }
});

const vmNames = (page) => page.locator('article .name').allInnerTexts();
const stoppedNames = (page) => page.locator('.stopped .name').allInnerTexts();

test('VMs are listed by name until a column head orders them, and the order is kept', async () => {
  const { page, errors, close } = await open('/');
  await page.locator('article').first().waitFor();
  const head = (name) => page.getByRole('group', { name: 'Order the VMs by' }).getByRole('button', { name });
  assert.deepEqual(await vmNames(page), ['atlas', 'ember', 'harbor', 'lantern', 'quill']);
  assert.deepEqual(await stoppedNames(page), ['foundry', 'kiln', 'mirror', 'relic', 'sprout']);
  assert.equal(await head('Five are running').getAttribute('aria-pressed'), 'true');
  // quill's disk is nearly full.
  await head('Disk').click();
  assert.equal(await head('Disk').getAttribute('aria-pressed'), 'true');
  assert.equal(await head('Five are running').getAttribute('aria-pressed'), 'false');
  assert.equal((await vmNames(page))[0], 'quill');
  // atlas's memory is past three quarters; relic is given less memory than sprout.
  await head('Memory').click();
  assert.equal((await vmNames(page))[0], 'atlas');
  assert.deepEqual(await stoppedNames(page), ['foundry', 'kiln', 'mirror', 'sprout', 'relic']);
  await head('Disk').click();
  // Chosen again, it reverses, and says so.
  await head('Disk').click();
  assert.equal((await vmNames(page)).at(-1), 'quill');
  assert.match(await head('Disk').innerText(), /least first/);
  await page.reload();
  await page.locator('article').first().waitFor();
  assert.equal(await head('Disk').getAttribute('aria-pressed'), 'true');
  assert.equal((await vmNames(page)).at(-1), 'quill');
  await head('Disk').click();
  assert.equal((await vmNames(page))[0], 'quill');
  assert.doesNotMatch(await head('Disk').innerText(), /first/);
  assert.deepEqual(errors, []);
  await close();
});

test('Containers, images and volumes are ordered by their column heads too', async () => {
  const { page, errors, close } = await open('/containers');
  await page.locator('.line').first().waitFor();
  const head = (name) => page.locator('.column-heads').getByRole('button', { name });
  const vmsInOrder = () => page.locator('section h2 a').allInnerTexts();
  // By default the VM using the most memory first; by name, the VMs A to Z, then Z to A.
  assert.equal(await head('Memory').getAttribute('aria-pressed'), 'true');
  await head(/VMs$/).click();
  const az = await vmsInOrder();
  assert.deepEqual(az, [...az].sort());
  await head(/VMs$/).click();
  assert.deepEqual(await vmsInOrder(), [...az].reverse());
  await close();

  // Images: what no container uses leads; reversed, what is in use.
  const images = await open('/images');
  await images.page.getByText('atlas_frontend').first().waitFor();
  const quill = images.page.locator('section').first();
  assert.match(await quill.locator('.line').first().innerText(), /no container/);
  const used = images.page.locator('.column-heads').getByRole('button', { name: 'Used by' });
  assert.equal(await used.getAttribute('aria-pressed'), 'true');
  await used.click();
  assert.doesNotMatch(await quill.locator('.line').first().innerText(), /no container/);
  assert.match(await used.innerText(), /in use first/);
  assert.deepEqual([...errors, ...images.errors], []);
  await images.close();
});

test("Each VM's containers are split by compose project, each project's heading adding up its lines", async () => {
  const { page, errors, close } = await open('/containers');
  await page.locator('.line').first().waitFor();
  const atlas = page.locator('section', { has: page.locator('h2 a', { hasText: 'atlas' }) });
  const project = atlas.getByRole('group', { name: 'Compose project atlas' });
  assert.match(await project.innerText(), /^atlas\s+twelve running\b/);
  // What it uses between them is drawn against the VM's memory and cores, as the lines are.
  await project.getByRole('img', { name: /^Memory .+ now, .+ of it the processes' own memory, the rest .+; peak .+ in the last 24 h; full width is the VM's 48\.0 GiB$/ }).waitFor();
  // Its bar's strongest part adds up its lines' processes' own memory.
  assert.equal(await project.locator('.bar .own').count(), 1);
  assert.ok(await project.getByRole('img', { name: /^CPU .+ of the VM's 8 cores$/ }).isVisible());
  // Above them, the project over the range: its containers' histories added up, with its peak.
  await project.getByRole('img', { name: /^Memory, the last 24 h: this project [\d.]+ GiB on average, of the VM's 48\.0 GiB$/ }).waitFor();
  assert.match(await project.innerText(), /peak .+ in (the last )?\d/);
  // What is in no project comes first, under no heading: the VM's own.
  const first = await atlas.locator('.line, .project').first().innerText();
  assert.match(first, /^atlas-devbox/);
  // Ordered by name, a project's lines go A to Z within it.
  await page.locator('.column-heads').getByRole('button', { name: /VMs$/ }).click();
  const names = await atlas.locator('.project ~ div .name').allInnerTexts();
  assert.deepEqual(names, [...names].sort((a, b) => a.localeCompare(b)));
  assert.deepEqual(errors, []);
  await close();

  // A VM's page heads its projects the same way, with no heading for what is in none.
  const vmPage = await open('/vm/harbor');
  await vmPage.page.locator('.line').first().waitFor();
  assert.equal(await vmPage.page.getByRole('group', { name: 'Compose project harbor' }).count(), 1);
  assert.equal(await vmPage.page.getByText('Not in a compose project').count(), 0);
  assert.deepEqual(vmPage.errors, []);
  await vmPage.close();
});

test("A project's heading describes the whole project whatever the filter leaves under it", async () => {
  const { page, errors, close } = await open('/containers');
  await page.locator('.line').first().waitFor();
  const project = page.getByRole('group', { name: 'Compose project atlas' });
  const memory = project.locator('.said strong').first();
  const before = await memory.innerText();
  // By image, the search leaves one of atlas's twelve: only it is listed under the heading...
  await page.getByPlaceholder(/^Search/).fill('postgres');
  await page.waitForFunction(() => document.querySelectorAll('.line').length === 1);
  // ...but the heading still counts and adds up all twelve, as its chart and peak do.
  assert.match(await project.innerText(), /^atlas\s+twelve running\b/);
  assert.equal(await memory.innerText(), before);
  assert.deepEqual(errors, []);
  await close();
});

test("A project's heading folds its lines away, kept for next time and on its VM's page too", async () => {
  const { page, errors, close } = await open('/containers');
  await page.locator('.line').first().waitFor();
  const atlas = page.locator('section', { has: page.locator('h2 a', { hasText: 'atlas' }) });
  const project = atlas.getByRole('group', { name: 'Compose project atlas' });
  const fold = project.getByRole('button', { name: 'atlas' });
  const lines = atlas.locator('.project + .rows .line');
  assert.equal(await fold.getAttribute('aria-expanded'), 'true');
  assert.equal(await lines.count(), 12);
  // A click anywhere on the heading folds it; its sentence and sums stay.
  await project.locator('.said').first().click();
  await lines.first().waitFor({ state: 'detached' });
  assert.equal(await fold.getAttribute('aria-expanded'), 'false');
  assert.match(await project.innerText(), /^atlas\s+twelve running\b/);
  // What is in no project is never folded.
  assert.match(await atlas.locator('.line').first().innerText(), /^atlas-devbox/);
  // A search lists what it finds in a folded project, and folds it again once cleared.
  await page.getByPlaceholder(/^Search/).fill('postgres');
  await lines.first().waitFor();
  assert.equal(await lines.count(), 1);
  await page.getByPlaceholder(/^Search/).fill('');
  await lines.first().waitFor({ state: 'detached' });
  // Kept for next time.
  await page.reload();
  await atlas.locator('.line').first().waitFor();
  assert.equal(await fold.getAttribute('aria-expanded'), 'false');
  assert.equal(await lines.count(), 0);
  // Folded on the VM's page too, and unfolded there from the keyboard.
  await atlas.locator('h2 a').click();
  await page.waitForURL(/\/vm\/atlas$/);
  const onVm = page.getByRole('group', { name: 'Compose project atlas' }).getByRole('button', { name: 'atlas' });
  assert.equal(await onVm.getAttribute('aria-expanded'), 'false');
  await onVm.focus();
  await page.keyboard.press('Enter');
  await page.locator('.project + .rows .line').first().waitFor();
  assert.equal(await onVm.getAttribute('aria-expanded'), 'true');
  assert.deepEqual(errors, []);
  await close();
});

test("An OOM kill opens its container's detail even in a folded project, unfolding it", async () => {
  const { page, errors, close } = await open('/vm/harbor', { init: () => localStorage.setItem('folded-projects', '["harbor/harbor"]') });
  const fold = page.getByRole('group', { name: 'Compose project harbor' }).getByRole('button', { name: 'harbor' });
  await fold.waitFor();
  assert.equal(await fold.getAttribute('aria-expanded'), 'false');
  // The kill in harbor's app (the stall's row is the devbox, in no project).
  await page.locator('#oom tbody tr.clickable', { has: page.locator('.cname', { hasText: /^app$/ }) }).click();
  await page.locator('[id^="detail-"]').waitFor();
  assert.equal(await fold.getAttribute('aria-expanded'), 'true');
  assert.deepEqual(errors, []);
  await close();
});

test("A VM's heading on Containers draws its memory and CPU in the lines' columns, stays in view, and folds", async () => {
  const { page, errors, close } = await open('/containers', { height: 700 });
  const atlas = page.locator('section', { has: page.locator('h2 a', { hasText: 'atlas' }) });
  const head = atlas.getByRole('group', { name: 'VM atlas' });
  await head.getByRole('img', { name: /^atlas's memory: .+ of 47\.8 GiB, \d+ %$/ }).waitFor();
  assert.match(await head.innerText(), /^atlas\s+runs twelve, all in atlas, and one has exited\./);
  assert.match(await head.innerText(), /of 8 cores/);
  // In the columns of its lines.
  const columns = (el) => el.evaluate((n) => [...n.children].slice(1, 5).map((c) => Math.round(c.getBoundingClientRect().left)));
  const line = atlas.locator('.compose .line').first();
  assert.deepEqual(await columns(head), await columns(line));
  // Scrolled down its lines, it stays at the top of the window.
  await atlas.locator('.line').last().scrollIntoViewIfNeeded();
  assert.equal(Math.round(await head.evaluate((el) => el.getBoundingClientRect().top)), 0);
  // Its chevron folds its lines away, for next time too; the heading keeps its figures.
  const fold = head.getByRole('button', { name: "Fold atlas's containers away" });
  await fold.click();
  await atlas.locator('.line').first().waitFor({ state: 'detached' });
  assert.equal(await head.getByRole('button', { name: "Show atlas's containers" }).getAttribute('aria-expanded'), 'false');
  assert.match(await head.innerText(), /of 8 cores/);
  await page.reload();
  await page.locator('.line').first().waitFor();
  assert.equal(await atlas.locator('.line').count(), 0);
  // Narrowed to it, or searched, its lines are listed, as its heading alone would answer nothing.
  await page.getByPlaceholder(/^Search/).fill('postgres');
  await atlas.locator('.line').first().waitFor();
  await page.getByPlaceholder(/^Search/).fill('');
  await atlas.locator('.line').first().waitFor({ state: 'detached' });
  await page.goto(page.url() + '?vm=atlas');
  await atlas.locator('.line').first().waitFor();
  // Its name is still the way to its page, not a fold.
  await atlas.locator('h2 a').click();
  await page.waitForURL(/\/vm\/atlas$/);
  assert.deepEqual(errors, []);
  await close();
});

test("A VM's folds are each page's own: folded on Containers, its images are still listed", async () => {
  const { page, errors, close } = await open('/containers', { init: () => localStorage.setItem('folded-vms:containers', '["harbor"]') });
  const harbor = page.locator('section', { has: page.locator('h2 a', { hasText: 'harbor' }) });
  await harbor.getByRole('group', { name: 'VM harbor' }).waitFor();
  assert.equal(await harbor.locator('.line').count(), 0);
  await page.locator('nav').getByRole('link', { name: 'Images' }).click();
  const images = page.locator('section', { has: page.locator('h2 a', { hasText: 'harbor' }) });
  await images.locator('.line', { hasText: 'valkey' }).waitFor();
  assert.deepEqual(errors, []);
  await close();
});

test("A VM's group on Images folds from its heading, but not from its clean-up, and Volumes keeps its own", async () => {
  const { page, errors, close } = await open('/images');
  const harbor = page.locator('section', { has: page.locator('h2 a', { hasText: 'harbor' }) });
  await harbor.locator('.line', { hasText: 'valkey' }).waitFor();
  const head = harbor.getByRole('group', { name: 'VM harbor' });
  // Its clean-up acts on its own: opening it doesn't fold the group.
  await head.getByRole('button', { name: /^Remove unused/ }).click();
  await page.keyboard.press('Escape');
  assert.ok(await harbor.locator('.line').count() > 0);
  await head.getByRole('button', { name: "Fold harbor's images away" }).click();
  await harbor.locator('.line').first().waitFor({ state: 'detached' });
  assert.match(await head.innerText(), /of 59\.9 GiB disk/);
  // Volumes folds its own VMs: harbor's volumes are still listed there.
  await page.locator('nav').getByRole('link', { name: 'Volumes' }).click();
  const volumes = page.locator('section', { has: page.locator('h2 a', { hasText: 'harbor' }) });
  await volumes.locator('.line').first().waitFor();
  assert.equal(await volumes.getByRole('button', { name: "Fold harbor's volumes away" }).getAttribute('aria-expanded'), 'true');
  // And back on Images, still folded.
  await page.locator('nav').getByRole('link', { name: 'Images' }).click();
  await page.getByRole('group', { name: 'VM harbor' }).getByRole('button', { name: "Show harbor's images" }).waitFor();
  assert.deepEqual(errors, []);
  await close();
});

test("A stalled VM's heading on Containers says its figures are from before, and draws them quiet", async () => {
  const { page, errors, close } = await open('/containers', { init: `window.__fakeStalled = { harbor: ${NOW.getTime() - 4 * 60_000} };` });
  const head = page.getByRole('group', { name: 'VM harbor' });
  await head.locator('.bar').first().waitFor();
  assert.equal(await head.locator('.stalled').innerText(), "It hasn't answered for 4 min, though Lima still says it's running. Its figures are from before.");
  assert.equal(await head.locator('.bar.quiet').count(), 2);
  // One that answers is drawn as before.
  const atlas = page.getByRole('group', { name: 'VM atlas' });
  assert.equal(await atlas.locator('.stalled').count(), 0);
  assert.equal(await atlas.locator('.bar.quiet').count(), 0);
  assert.deepEqual(errors, []);
  await close();
});

test("A folded group's chevron says it's listed while a search or the filter lists its lines, and folded again after", async () => {
  const { page, errors, close } = await open('/containers', {
    init: () => { localStorage.setItem('folded-projects', '["atlas/atlas"]'); localStorage.setItem('folded-vms:containers', '["harbor"]'); },
  });
  await page.locator('.line').first().waitFor();
  const project = page.getByRole('group', { name: 'Compose project atlas' }).getByRole('button', { name: 'atlas' });
  const harbor = page.getByRole('group', { name: 'VM harbor' }).locator('button.fold');
  assert.equal(await project.getAttribute('aria-expanded'), 'false');
  assert.equal(await harbor.getAttribute('aria-expanded'), 'false');
  // A search lists atlas's postgres and harbor's valkey: both say so, and that they're folded.
  await page.getByPlaceholder(/^Search/).fill('postgres');
  await page.locator('.compose .line').first().waitFor();
  assert.equal(await project.getAttribute('aria-expanded'), 'true');
  assert.equal(await project.getAttribute('title'), 'Keep its containers shown: folded, listed for now');
  assert.equal(await project.locator('.mark.folded').count(), 0);
  await page.getByPlaceholder(/^Search/).fill('valkey');
  await page.getByRole('group', { name: 'VM harbor' }).locator('xpath=following-sibling::*').locator('.line').first().waitFor();
  assert.equal(await harbor.getAttribute('aria-expanded'), 'true');
  assert.equal(await harbor.getAttribute('aria-label'), "Keep harbor's containers shown: folded, listed for now");
  // Cleared, both are folded as they were kept.
  await page.getByPlaceholder(/^Search/).fill('');
  await page.locator('.compose .line').first().waitFor({ state: 'detached' });
  assert.equal(await project.getAttribute('aria-expanded'), 'false');
  assert.equal(await harbor.getAttribute('aria-expanded'), 'false');
  assert.equal(await harbor.getAttribute('aria-label'), "Show harbor's containers");
  // Images narrowed to a folded VM lists its images, and says so.
  await page.evaluate(() => localStorage.setItem('folded-vms:images', '["harbor"]'));
  await page.goto(page.url().replace(/\/containers.*$/, '/images?vm=harbor'));
  const images = page.getByRole('group', { name: 'VM harbor' }).locator('button.fold');
  await page.locator('.line', { hasText: 'valkey' }).waitFor();
  assert.equal(await images.getAttribute('aria-expanded'), 'true');
  assert.equal(await images.getAttribute('aria-label'), "Keep harbor's images shown: folded, listed for now");
  assert.deepEqual(errors, []);
  await close();
});

test("A project's lines hang in a bracket in the gutter, in the columns of the lines in no project", async () => {
  const { page, errors, close } = await open('/containers');
  const atlas = page.locator('section', { has: page.locator('h2 a', { hasText: 'atlas' }) });
  const project = atlas.getByRole('group', { name: 'Compose project atlas' });
  await project.locator('.share').waitFor();
  // No texture: the heading is told apart by its name and the bracket.
  assert.equal(await project.evaluate((el) => getComputedStyle(el).backgroundImage), 'none');
  const bracket = await project.evaluate((el) => {
    const b = getComputedStyle(el.parentElement, '::before');
    return { left: parseFloat(b.borderLeftWidth) > 0, top: parseFloat(b.borderTopWidth) > 0, bottom: parseFloat(b.borderBottomWidth) > 0, right: parseFloat(b.borderRightWidth) > 0 };
  });
  // Open to the right: a bracket, not a box.
  assert.deepEqual(bracket, { left: true, top: true, bottom: true, right: false });
  // Hung in the gutter: a project's heading and lines start their columns where harbor-devbox's do,
  // a running line in no project.
  const harbor = page.locator('section', { has: page.locator('h2 a', { hasText: 'harbor' }) });
  const columns = (line) => line.evaluate((el) => [...el.children].slice(0, 5).map((c) => Math.round(c.getBoundingClientRect().left)));
  const loose = await columns(harbor.locator('.line', { hasText: 'harbor-devbox' }));
  assert.deepEqual(await columns(harbor.locator('.compose .line').first()), loose);
  assert.deepEqual(await columns(harbor.getByRole('group', { name: 'Compose project harbor' })), loose);
  assert.deepEqual(errors, []);
  await close();
});

test('On a narrow window a project indents its lines rather than hang its bracket in the thin gutter', async () => {
  const { page, errors, close } = await open('/containers', { width: 420, height: 900 });
  const group = page.locator('.compose').first();
  await group.waitFor();
  const [groupLeft, mainLeft] = await group.evaluate((el) => [el.getBoundingClientRect().left, document.querySelector('main').getBoundingClientRect().left]);
  assert.equal(Math.round(groupLeft), Math.round(mainLeft));
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 420);
  assert.deepEqual(errors, []);
  await close();
});

test("A VM's memory and CPU bars on the overview split what its containers use from what runs outside them", async () => {
  const { page, errors, close } = await open('/');
  const atlas = page.locator('article', { has: page.locator('a.name', { hasText: /^atlas$/ }) });
  await atlas.locator('.meter').first().waitFor();
  for (const [i, what] of [[0, 'Memory'], [1, 'CPU']]) {
    const meter = atlas.locator('.meter').nth(i);
    // Its containers' part solid, the rest of the bar hatched, inside the bar's own width.
    const bar = meter.locator('.bar');
    assert.equal(await bar.locator('.inside').count(), 1, what);
    assert.match(await bar.locator('.fill').evaluate((el) => getComputedStyle(el).backgroundImage), /^repeating-linear-gradient\(135deg/, what);
    const [inside, fill] = await bar.evaluate((el) => ['.inside', '.fill'].map((s) => el.querySelector(s).getBoundingClientRect().width));
    assert.ok(inside > 0 && inside <= fill, `${what}: ${inside} within ${fill}`);
    // Said under it, and in the bar's label: CPU's rest is what runs outside its containers; memory's
    // is parted again into its other processes' own, a paler solid part, and the kernel's and cache.
    if (what === 'CPU') {
      assert.match(await meter.locator('.part').innerText(), /^.+ in containers\n.+ outside them$/);
      assert.match(await bar.getAttribute('aria-label'), /: .+ in containers, .+ outside them$/);
      assert.equal(await bar.locator('.others').count(), 0);
    } else {
      // atlas, whose memory leaks outside its containers, has that said under it too.
      assert.match(await meter.locator('.part').innerText(), /^.+ in containers\n.+ running the VM\n.+ kernel and cache\n.+ in other processes$/);
      assert.match(await bar.getAttribute('aria-label'), /: .+ in containers, .+ running the VM, .+ kernel and cache$/);
      const [inEnd, othersStart, othersEnd, fillEnd] = await bar.evaluate((el) => {
        const r = (s) => el.querySelector(s).getBoundingClientRect();
        return [r('.inside').right, r('.others').left, r('.others').right, r('.fill').right];
      });
      assert.ok(Math.abs(othersStart - inEnd) < 1 && othersEnd <= fillEnd + 0.5, `others from ${othersStart} to ${othersEnd}, after ${inEnd}, within ${fillEnd}`);
    }
  }
  // A VM whose containers can't be read isn't split: it would all be "outside".
  const ember = page.locator('article', { has: page.locator('a.name', { hasText: /^ember$/ }) });
  await ember.locator('.meter').first().waitFor();
  assert.equal(await ember.locator('.bar .inside').count(), 0);
  assert.equal(await ember.locator('.part').count(), 0);
  assert.deepEqual(errors, []);
  await close();
});

test("A VM's memory bar shows a card: its parts, what runs the VM parted, and what's worth a look", async () => {
  const { page, errors, close } = await open('/');
  const harbor = page.locator('article', { has: page.locator('a.name', { hasText: /^harbor$/ }) });
  const meter = harbor.locator('.meter').first();
  await meter.locator('.bar').waitFor();
  // Under the bar, a line for the ssh sessions a client left behind.
  assert.match(await meter.locator('.part').innerText(), /in containers\n.+ running the VM\n.+ kernel and cache\n235\.4 MiB in 64 ssh sessions$/);
  // Resting on the bar: a card, the parts in rows, what runs the VM parted under its own row.
  // Two moves, as a pointer arrives: the tooltip follows pointermove. In view first, as moving the
  // mouse doesn't scroll.
  await meter.locator('.bar').scrollIntoViewIfNeeded();
  const box = await meter.locator('.bar').boundingBox();
  await page.mouse.move(box.x + 2, box.y + box.height / 2);
  await page.mouse.move(box.x + 4, box.y + box.height / 2);
  const card = page.locator('[role=tooltip].card');
  await card.waitFor({ timeout: 1500 });
  const text = await card.innerText();
  assert.match(text, /^harbor's memory\s+.+ of 7\.8 GiB in use/);
  for (const row of ['Containers', 'Running the VM', 'Podman and your services', "The VM's system", 'SSH sessions', 'Other processes', 'Kernel and cache']) assert.ok(text.includes(row), row);
  assert.match(text, /64 open: Lima's own/);
  assert.equal(await card.locator('.name.flag').innerText(), 'SSH sessions');
  // Its plain text stays the bar's description for a screen reader.
  assert.match(await meter.locator('.bar').getAttribute('aria-description'), /^harbor's memory: .+\nContainers /);
  // A container's memory bar has its card too, in place of the paragraph it had.
  await page.goto(page.url().replace(/\/$/, '/containers'));
  const line = page.locator('.line', { hasText: 'harbor-devbox' });
  // In the middle of the window: just scrolled into view, it would sit under its VM's pinned heading.
  await line.locator('.bar').first().evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await page.waitForTimeout(100); // scrolling hides a tooltip: let it settle
  const bar = await line.locator('.bar').first().boundingBox();
  await page.mouse.move(bar.x + 1, bar.y + bar.height / 2);
  await page.mouse.move(bar.x + 3, bar.y + bar.height / 2);
  await card.waitFor({ timeout: 1500 });
  assert.match(await card.innerText(), /^Memory\s+.+ of the VM's 8\.0 GiB\n[\s\S]*Its processes' own[\s\S]*File cache and kernel[\s\S]*Full width is the VM's 8\.0 GiB/);
  assert.deepEqual(errors, []);
  await close();
});

test("A VM's page lists where its memory and CPU go under their bars, as their cards do", async () => {
  const { page, errors, close } = await open('/vm/harbor');
  const memory = page.locator('figure', { has: page.locator('h2', { hasText: /^Memory$/ }) });
  const cpu = page.locator('figure', { has: page.locator('h2', { hasText: /^CPU$/ }) });
  await memory.locator('.rows').waitFor();
  const rows = await memory.locator('.rows .name').allInnerTexts();
  assert.deepEqual(rows, ['Containers', 'Running the VM', 'Podman and your services', "The VM's system", 'SSH sessions', 'Other processes', 'Kernel and cache']);
  // What's worth a look is in the warning colour, as in the card.
  assert.deepEqual(await memory.locator('.rows .name.flag').allInnerTexts(), ['SSH sessions']);
  assert.match(await memory.locator('.rows').innerText(), /64 open: Lima's own/);
  // A hairline between rows, so each figure reads with its own name and line: from the indent for
  // what runs the VM, under its own row.
  // Some width, not 1px: WebKit says a hairline as wide as it's drawn, a whole number of the screen's own pixels.
  const rules = await memory.locator('.rows .row').evaluateAll((rows) => rows.map((r) => [parseFloat(getComputedStyle(r).borderTopWidth) > 0, Math.round(r.getBoundingClientRect().left - r.parentElement.getBoundingClientRect().left) > 0]));
  assert.deepEqual(rules, [[false, false], [true, false], [true, true], [true, true], [true, true], [true, true], [true, false]]);
  // The bar is split as the overview's is, keeping its tick at the peak.
  const bar = memory.locator('.bar').first();
  assert.equal(await bar.locator('.inside').count(), 1);
  assert.equal(await bar.locator('.others').count(), 1);
  assert.equal(await bar.locator('.tick').count(), 1);
  assert.match(await bar.getAttribute('aria-description'), /^harbor's memory: /);
  assert.deepEqual(await cpu.locator('.rows .name').allInnerTexts(), ['In containers', 'Outside them']);
  assert.equal(await cpu.locator('.bar .inside').count(), 1);
  assert.deepEqual(errors, []);
  await close();
});

test("Side by side, a VM's memory and CPU charts start level, the vz note above memory's", async () => {
  const { page, errors, close } = await open('/vm/harbor');
  const figure = (name) => page.locator('figure', { has: page.locator('h2', { hasText: new RegExp(`^${name}$`) }) });
  await figure('Memory').locator('.rows').waitFor();
  // Their tops: a legend that wraps (memory's, here) only adds to what's under its chart.
  const top = (name) => figure(name).locator('.chart').evaluate((el) => Math.round(el.getBoundingClientRect().top));
  assert.equal(await top('Memory'), await top('CPU'));
  assert.equal(await top('Pressure'), await top('Disk'));
  // Memory's says more above its chart than CPU's does: they're level all the same.
  const above = (name) => figure(name).locator('.above').evaluate((el) => el.lastElementChild.getBoundingClientRect().bottom - el.getBoundingClientRect().top);
  assert.ok(await above('Memory') > (await above('CPU')) + 100);
  // The note on what vz holds comes before the chart, with the figures it's about.
  assert.equal(await figure('Memory').locator('.above > p.note', { hasText: /^On vz/ }).count(), 1);
  assert.equal(await figure('Memory').evaluate((el) => el.lastElementChild.classList.contains('chart')), true);
  assert.deepEqual(errors, []);
  await close();
});

test("An open card follows its bar's reading as it changes, as the bar's description does", async () => {
  const { page, errors, close } = await open('/');
  const bar = page.locator('article', { has: page.locator('a.name', { hasText: /^harbor$/ }) }).locator('.meter').first().locator('.bar');
  await bar.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  const box = await bar.boundingBox();
  await page.mouse.move(box.x + 2, box.y + box.height / 2);
  await page.mouse.move(box.x + 4, box.y + box.height / 2);
  const figure = page.locator('[role=tooltip].card .figure');
  await figure.waitFor({ timeout: 1500 });
  const described = async () => (await bar.getAttribute('aria-description')).split('\n')[0].replace(/^harbor's memory: /, '').replace(/\.$/, '');
  const before = await described();
  assert.equal(await figure.innerText(), before);
  // Half an hour on, the next poll reads harbor anew: the pointer hasn't moved, and the open card
  // says what its bar now says.
  await page.clock.setFixedTime(new Date(NOW.getTime() + 30 * 60_000));
  await page.waitForFunction(({ el, was }) => !el.getAttribute('aria-description').startsWith(`harbor's memory: ${was}`), { el: await bar.elementHandle(), was: before }, { timeout: 15_000 });
  assert.notEqual(await described(), before);
  const now = await described();
  await page.waitForFunction(({ el, want }) => el.textContent === want, { el: await figure.elementHandle(), want: now }, { timeout: 1500 });
  assert.deepEqual(errors, []);
  await close();
});

test("An open chart card follows its chart as the history moves on, without the pointer moving", async () => {
  const { page, errors, close } = await open('/containers');
  // 1 h: a column is 36 s and the charts fetch again every minute.
  await page.getByRole('group', { name: 'Time range' }).getByRole('button', { name: '1 h' }).click();
  const line = page.locator('.line', { hasText: 'harbor-devbox' });
  const title = page.locator('[role=tooltip].card .title');
  // The newest column of a container's CPU sketch, then of its memory share chart.
  for (const chart of [line.locator('.sketch'), line.locator('.share')]) {
    await chart.locator('svg').waitFor();
    await chart.evaluate((el) => el.scrollIntoView({ block: 'center' }));
    const b = await chart.boundingBox();
    await page.mouse.move(b.x + b.width - 3, b.y + b.height / 2);
    await page.mouse.move(b.x + b.width - 1, b.y + b.height / 2);
    await title.waitFor({ timeout: 1500 });
    const before = await title.textContent();
    await page.clock.setFixedTime(new Date((await page.evaluate(() => Date.now())) + 2 * 60_000));
    await page.waitForFunction(({ el, was }) => el.isConnected && el.textContent !== was, { el: await title.elementHandle(), was: before }, { timeout: 15_000 });
    await page.mouse.move(0, 0);
    await title.waitFor({ state: 'detached', timeout: 1500 });
  }
  assert.deepEqual(errors, []);
  await close();
});

test("A chart card put away stays away as the history moves on, until the pointer moves again", async () => {
  const { page, errors, close } = await open('/containers');
  await page.getByRole('group', { name: 'Time range' }).getByRole('button', { name: '1 h' }).click();
  const line = page.locator('.line', { hasText: 'harbor-devbox' });
  const card = page.locator('[role=tooltip].card');
  for (const [chart, drawn] of [[line.locator('.sketch'), 'path.col'], [line.locator('.share'), 'path.me']]) {
    await chart.locator('svg').waitFor();
    await chart.evaluate((el) => el.scrollIntoView({ block: 'center' }));
    const b = await chart.boundingBox();
    await page.mouse.move(b.x + b.width - 3, b.y + b.height / 2);
    await page.mouse.move(b.x + b.width - 1, b.y + b.height / 2);
    await card.waitFor({ timeout: 1500 });
    // A key puts it away; the pointer rests where it was while the chart is drawn anew.
    await page.keyboard.press('Shift');
    await card.waitFor({ state: 'detached', timeout: 1500 });
    const path = chart.locator(drawn);
    const was = await path.getAttribute('d');
    await page.clock.setFixedTime(new Date((await page.evaluate(() => Date.now())) + 2 * 60_000));
    await page.waitForFunction(({ el, was }) => el.getAttribute('d') !== was, { el: await path.elementHandle(), was }, { timeout: 15_000 });
    await page.waitForTimeout(500);
    assert.equal(await card.count(), 0, 'stays away');
    // Moved again, it's back, with the stretch now under the pointer.
    await page.mouse.move(b.x + b.width - 2, b.y + b.height / 2);
    await card.waitFor({ timeout: 1500 });
    await page.mouse.move(0, 0);
    await card.waitFor({ state: 'detached', timeout: 1500 });
  }
  assert.deepEqual(errors, []);
  await close();
});

test("Moving from a bar's card up onto its chart shows the chart's own card, not the bar's", async () => {
  const { page, errors, close } = await open('/containers');
  const line = page.locator('.line', { hasText: 'harbor-devbox' });
  const bar = line.locator('.bar').first();
  await bar.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  const b = await bar.boundingBox();
  await page.mouse.move(b.x + 20, b.y + b.height / 2);
  await page.mouse.move(b.x + 22, b.y + b.height / 2);
  await page.locator('[role=tooltip].card').waitFor({ timeout: 1500 });
  // Straight up onto the chart above it, skipping the gap between them.
  const chart = await line.locator('.share').first().boundingBox();
  await page.mouse.move(b.x + 22, chart.y + chart.height / 2);
  await page.mouse.move(b.x + 24, chart.y + chart.height / 2);
  // The chart's own card, for the column under the pointer, not the bar's.
  await page.waitForFunction(() => document.querySelector('[role=tooltip].card')?.textContent?.includes("This container's highest in these"), null, { timeout: 1500 });
  assert.doesNotMatch(await page.locator('[role=tooltip].card').innerText(), /Its processes' own/);
  assert.deepEqual(errors, []);
  await close();
});

test("Every chart above a bar has a dashed line at the full scale, as a container's memory chart has", async () => {
  const { page, errors, close } = await open('/');
  const meter = page.locator('article', { has: page.locator('a.name', { hasText: /^harbor$/ }) }).locator('.meter');
  await meter.first().locator('.sketch svg').first().waitFor();
  // Where the line is in each chart: a VM's memory, CPU and disk, and a container's memory and CPU.
  const lineAt = (chart) => chart.evaluate((el) => {
    const svg = el.querySelector('svg');
    const line = svg.querySelector('line.ceiling');
    return line && { y: +line.getAttribute('y1'), dashed: getComputedStyle(line).strokeDasharray !== 'none' };
  });
  for (let i = 0; i < 3; i++) assert.deepEqual(await lineAt(meter.nth(i).locator('.sketch')), { y: 8, dashed: true }, `meter ${i}`);
  // Nothing drawn reaches above it: the columns, at most the whole scale, stop at the line.
  const top = await meter.first().locator('.sketch svg').evaluate((svg) => Math.min(...[...svg.querySelectorAll('path, rect')].map((e) => e.getBBox().y)));
  assert.ok(top >= 8 - 0.01, `drawn from ${top}`);
  await page.goto(page.url().replace(/\/$/, '/containers'));
  const line = page.locator('.line', { hasText: 'harbor-devbox' });
  // Its memory and CPU histories come separately, in either order: wait for both charts.
  await line.locator('.share svg').waitFor();
  await line.locator('.sketch svg').waitFor();
  assert.deepEqual(await lineAt(line.locator('.share')), { y: 8, dashed: true });
  assert.deepEqual(await lineAt(line.locator('.sketch')), { y: 8, dashed: true });
  assert.deepEqual(errors, []);
  await close();
});

test("Every chart above a bar reads out the column under the pointer as a card, and a list's charts are all one height", async () => {
  const { page, errors, close } = await open('/');
  const meter = page.locator('article', { has: page.locator('a.name', { hasText: /^harbor$/ }) }).locator('.meter');
  const point = async (chart) => {
    // Drawn first: before its history arrives a chart is an empty box whose title is its own tip.
    await chart.locator('svg').waitFor();
    await chart.evaluate((el) => el.scrollIntoView({ block: 'center' }));
    const b = await chart.boundingBox();
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
    await page.mouse.move(b.x + b.width / 2 + 2, b.y + b.height / 2);
    await page.locator('[role=tooltip].card').waitFor({ timeout: 1500 });
    return page.locator('[role=tooltip].card').innerText();
  };
  // A VM's memory, CPU and disk: the column's stretch, its average (and highest, if more), the range's
  // peak that the grey ground shows, and what the dashed line is.
  const memory = await point(meter.nth(0).locator('.sketch'));
  assert.match(memory, /^Memory, \d\d:\d\d–\d\d:\d\d\s+of 7\.8 GiB\nAverage in these 14 min\n\d+\.\d [KMG]iB\n/);
  assert.match(memory, /Peak in the last 24 h\n.+GiB\nthe grey behind the columns\n/);
  assert.match(memory, /The dashed line is its full scale\.$/);
  assert.match(await point(meter.nth(1).locator('.sketch')), /^CPU, \d\d:\d\d–\d\d:\d\d\s+of 4 cores\nAverage in these 14 min\n\d+\.\d+\n/);
  assert.match(await point(meter.nth(2).locator('.sketch')), /^Disk, \d\d:\d\d–\d\d:\d\d\s+of 59\.9 GiB\n/);
  // On Containers, a container's CPU reads out the same way its memory does.
  await page.goto(page.url().replace(/\/$/, '/containers'));
  const harbor = page.locator('section', { has: page.locator('h2 a', { hasText: 'harbor' }) });
  const line = harbor.locator('.line', { hasText: 'harbor-devbox' });
  await line.locator('.sketch svg').waitFor();
  assert.match(await point(line.locator('.sketch')), /^CPU, \d\d:\d\d–\d\d:\d\d\s+of 4 cores\n/);
  assert.match(await point(line.locator('.share')), /^Memory, \d\d:\d\d–\d\d:\d\d\s+of the VM's 8\.0 GiB\nThis container's highest in these 14 min\n[\s\S]*This container's peak in the last 24 h\n/);
  // Every chart in the list one height: a VM's heading, a project's and a line's.
  const heights = await harbor.evaluate((el) => [...el.querySelectorAll('.vm-head .sketch, .project .sketch, .project .share, .line .sketch, .line .share')].map((c) => Math.round(c.getBoundingClientRect().height)));
  assert.ok(heights.length >= 6, `${heights.length} charts`);
  assert.deepEqual([...new Set(heights)], [22]);
  assert.deepEqual(errors, []);
  await close();
});

test('On a narrow window the order is chosen from a word, as the heads are gone', async () => {
  const { page, errors, close } = await open('/', { width: 420, height: 900 });
  await page.locator('article').first().waitFor();
  const picker = page.getByLabel('Listed by');
  assert.ok(await picker.isVisible());
  assert.equal(await picker.inputValue(), 'name');
  await picker.selectOption('disk');
  assert.equal((await vmNames(page))[0], 'quill');
  await page.getByLabel('Which way').selectOption({ label: 'least first' });
  assert.equal((await vmNames(page)).at(-1), 'quill');
  assert.deepEqual(errors, []);
  await close();
});

test('Container details open inline, several at once, and hold a value being read', async () => {
  const { page, errors, close } = await open('/containers', { height: 1400 });
  // A range answered from every sample, not minute rollups.
  await page.getByRole('group', { name: 'Time range' }).getByRole('button', { name: '1 h' }).click();
  const line = (name) => page.locator('.line', { has: page.locator('.name', { hasText: new RegExp(`^${name}`) }) }).first();
  // Each unfolds (Svelte's transitions are Web Animations): click and measure once it's still.
  const still = () => page.waitForFunction(() => document.getAnimations().length === 0);
  await line('frontend').click();
  await still();
  await line('graph-api').click();
  await still();
  // Each opens right under its own line, and both stay open.
  const details = page.locator('section.detail');
  assert.equal(await details.count(), 2);
  for (const name of ['frontend', 'graph-api']) {
    const next = await line(name).evaluate((el) => el.nextElementSibling?.querySelector(':scope > .detail h3')?.textContent);
    assert.ok(String(next).includes(name), `${name}'s detail follows its line`);
  }
  // Hovering a chart fills its legend without changing its height.
  const chart = details.first().locator('.chart').first();
  await chart.locator('.u-over').waitFor();
  await chart.scrollIntoViewIfNeeded();
  // Its title says how often it was measured, as Settings has it.
  assert.equal(await chart.locator('h3 .res').textContent(), 'every second');
  const legend = chart.locator('.u-legend');
  const before = await legend.boundingBox();
  const over = await chart.locator('.u-over').boundingBox();
  await page.mouse.move(over.x + over.width * 0.6, over.y + over.height / 2);
  const value = legend.locator('.u-series').nth(3).locator('.u-value');
  await page.waitForFunction((el) => el.textContent !== '–', await value.elementHandle());
  assert.equal((await legend.boundingBox()).height, before.height, 'the legend keeps its height');
  // The snapshot updates every second: the value under the pointer stays shown.
  await page.waitForTimeout(2500);
  assert.notEqual(await value.textContent(), '–');
  // Closing one leaves the other (once it has folded away).
  await details.first().getByRole('button', { name: 'Close' }).click();
  await page.waitForFunction(() => document.querySelectorAll('section.detail').length === 1);
  assert.deepEqual(errors, []);
  await close();
});

test("A container's detail says what it publishes, and opens a TCP port in the browser by either scheme", async () => {
  const { page, errors, close } = await open('/containers');
  await page.locator('.line', { has: page.locator('.name', { hasText: /^frontend/ }) }).first().click();
  const ports = page.locator('section.detail .ports li');
  await ports.first().waitFor();
  await still(page);
  assert.deepEqual(
    (await ports.allInnerTexts()).map((t) => t.replace(/\s+/g, ' ').trim()),
    [
      '53/udp → localhost:5353',
      '3000/tcp → http://localhost:3000 | https://localhost:3000',
      '5199/tcp → localhost:5199 (harbor publishes it too)',
    ],
  );
  assert.equal(await ports.first().getByRole('button').count(), 0, 'a UDP port is said, not linked');
  assert.equal(await ports.nth(2).getByRole('button').count(), 0, "one another VM publishes too isn't linked");
  await ports.nth(1).getByRole('button', { name: 'https://localhost:3000' }).click();
  await page.waitForFunction(() => window.__fakeCalls.some((c) => c.cmd === 'open_url'));
  assert.equal((await page.evaluate(() => window.__fakeCalls.find((c) => c.cmd === 'open_url'))).args.url, 'https://localhost:3000');
  assert.deepEqual(errors, []);
  await close();
});

test("A container's log opens at its newest line, each with podman's time", async () => {
  const { page, errors, close } = await open('/containers');
  await page.locator('.line', { has: page.locator('.name', { hasText: /^frontend/ }) }).first().click();
  await page.locator('section.detail').getByRole('tab', { name: 'logs' }).click();
  const log = page.locator('section.detail .log');
  await log.locator('.ln').first().waitFor();
  assert.equal(await log.locator('.ln').count(), 120);
  // The day is said where it changes (the fake log crosses midnight), the time on every line.
  assert.match(await log.locator('.day').first().innerText(), /^Monday 9 November$/);
  assert.match(await log.locator('.ln .t').last().innerText(), /^\d\d:\d\d:\d\d$/);
  const { top, height, client } = await log.evaluate((el) => ({ top: el.scrollTop, height: el.scrollHeight, client: el.clientHeight }));
  assert.ok(top > 0 && top + client >= height - 1, `scrolled to the end (${top} + ${client} of ${height})`);
  // Scrolled up to read, it stays there: the live updates don't fetch it again.
  await log.evaluate((el) => (el.scrollTop = 0));
  await page.waitForTimeout(2500);
  assert.equal(await log.evaluate((el) => el.scrollTop), 0);
  assert.deepEqual(errors, []);
  await close();
});

test("A container's detail keeps its tabs beside its name when the name and image don't fit, the image wrapping under", async () => {
  const { page, errors, close } = await open('/containers', { width: 640 });
  await page.locator('.line', { has: page.locator('.name', { hasText: /^frontend/ }) }).first().click();
  const head = page.locator('section.detail .head');
  const name = await head.locator('h3').boundingBox();
  const image = await head.locator('.image').boundingBox();
  assert.ok(image.y >= name.y + name.height - 1, 'the image is under the name');
  for (const label of ['metrics', 'logs', 'inspect', 'Close']) {
    const b = await head.getByRole(label === 'Close' ? 'button' : 'tab', { name: label, exact: true }).boundingBox();
    const middle = b.y + b.height / 2;
    assert.ok(middle > name.y && middle < name.y + name.height, `${label} is level with the name`);
  }
  assert.deepEqual(errors, []);
  await close();
});

test("A container's log is searched by its words, filtered by level, stream and time, and opens in a full window", async () => {
  const { page, errors, close } = await open('/containers');
  await page.locator('.line', { has: page.locator('.name', { hasText: /^frontend/ }) }).first().click();
  const detail = page.locator('section.detail');
  await detail.getByRole('tab', { name: 'logs' }).click();
  const log = detail.locator('.log');
  await log.locator('.ln').first().waitFor();
  const note = detail.locator('.logs p.note');
  assert.equal(await note.innerText(), 'All 120 lines.');

  // The levels the lines say, and the streams, each with its count; a stack trace's lines are its error's.
  const chip = (name) => detail.getByRole('button', { name, exact: true });
  for (const name of ['errors 4', 'warnings 4', 'no level 112', 'stdout 112', 'stderr 8']) assert.ok(await chip(name).isVisible(), name);
  assert.equal(await detail.getByRole('button', { name: /^info / }).count(), 0, 'no chip for a level no line says');
  assert.equal(await log.locator('.ln[data-level="error"]').count(), 4);

  // Words, each marked; every one must be there; the last may be the start of one.
  const search = detail.getByRole('searchbox', { name: 'Search the log' });
  await search.fill('slow quer');
  assert.equal(await log.locator('.ln').count(), 4);
  assert.match(await note.innerText(), /4 of 120 lines match\.$/);
  assert.deepEqual(new Set(await log.locator('mark').allInnerTexts()), new Set(['slow', 'quer']));
  await search.fill('slow -select');
  assert.equal(await log.locator('.ln').count(), 0);
  assert.match(await note.innerText(), /No line matches\.$/);
  await search.fill('');

  // A level chip shows only its level's lines; another adds its own.
  await chip('errors 4').click();
  assert.equal(await chip('errors 4').getAttribute('aria-pressed'), 'true');
  assert.equal(await log.locator('.ln').count(), 4);
  assert.match(await log.innerText(), /at TCPConnectWrap/);
  await chip('warnings 4').click();
  assert.equal(await log.locator('.ln').count(), 8);
  await chip('errors 4').click();
  await chip('warnings 4').click();
  await chip('stderr 8').click();
  assert.equal(await log.locator('.ln').count(), 8);
  await chip('stderr 8').click();

  // The time asks podman for that window only, and says so.
  await detail.getByRole('combobox', { name: 'Time' }).selectOption({ label: 'last 1 h' });
  await page.waitForFunction(() => document.querySelector('.logs p.note')?.textContent?.includes('the last hour'));
  assert.equal(await note.innerText(), 'All 6 lines of the last hour.');
  assert.equal(await log.locator('.ln').count(), 6);
  await detail.getByRole('combobox', { name: 'Time' }).selectOption({ label: 'any time' });
  await page.waitForFunction(() => document.querySelector('.logs p.note')?.textContent?.trim() === 'All 120 lines.');

  // The full window: the log fills it, the search keeps its words and is ready to type in; Escape closes it.
  await search.fill('items');
  const shown = await log.locator('.ln').count();
  await detail.getByRole('button', { name: 'Full window' }).click();
  const win = page.getByRole('dialog', { name: /frontend-1's log$/ });
  await win.waitFor();
  assert.match(await win.locator('h3').innerText(), /frontend-1$/);
  assert.equal(await win.locator('.ln').count(), shown);
  assert.equal(await win.getByRole('searchbox').inputValue(), 'items');
  assert.ok(await win.getByRole('searchbox').evaluate((el) => el === document.activeElement), 'the search has the focus');
  const box = await win.locator('.log').boundingBox();
  const viewport = page.viewportSize();
  assert.ok(box.height > viewport.height * 0.7, `the log fills the window (${box.height} of ${viewport.height})`);
  // The window, not the full page: the dialog covers the window, and the page under it would show below.
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: join(shots, 'container-log-window.png'), animations: 'disabled' });
  await page.keyboard.press('Escape');
  await win.waitFor({ state: 'hidden' });
  assert.equal(await detail.locator('.log .ln').count(), shown);
  assert.deepEqual(errors, []);
  await close();
});

/** A container's log tab opened, on Containers. */
async function openLog(page, name) {
  await page.locator('.line', { has: page.locator('.name', { hasText: name }) }).first().click();
  const detail = page.locator('section.detail');
  await detail.getByRole('tab', { name: 'logs' }).click();
  const log = detail.locator('.log');
  await log.locator('.ln').first().waitFor();
  return { detail, log, note: detail.locator('.logs p.note') };
}
/** Waits for the log's note to match `re`; failing, says what it says instead. */
const noteSays = (page, re) =>
  page.waitForFunction((src) => new RegExp(src).test(document.querySelector('.logs p.note')?.textContent?.trim() ?? ''), re.source, { timeout: 5000 }).catch(async (e) => {
    throw new Error(`the note didn't come to match ${re}: ${await page.locator('.logs p.note').innerText().catch(() => '(none)')}`, { cause: e });
  });

test("A long log says what the backend left out, and marks a line it cut", async () => {
  const { page, errors, close } = await open('/containers');
  const { detail, log, note } = await openLog(page, /^scraper/);
  assert.match(await note.innerText(), /^The newest 500 lines; there may be more\./);
  // The one line in these the backend cut says so beside its text, in the UI's words, not the log's.
  const cut = log.locator('.ln', { has: page.locator('.cut') });
  assert.equal(await cut.count(), 1);
  assert.match(await cut.locator('.x').innerText(), /page=9970 200 \{"html":.*…/s);
  assert.equal(await cut.locator('.cut').innerText(), 'cut at 16 KiB');
  assert.equal(await log.locator('.cut').count(), 1);
  // Asking for more than the backend sends at once: fewer come back, the note says why and never
  // "All", and a still longer tail isn't offered, as it would bring no more.
  await detail.getByRole('button', { name: 'Fetch up to 5,000' }).click();
  await noteSays(page, /^The newest 5,000 lines; there may be more\./);
  await detail.getByRole('button', { name: 'Fetch up to 20,000' }).click();
  await noteSays(page, /earlier ones/);
  assert.match(await note.innerText(), /^The newest 9,080 lines; earlier ones were too much to fetch at once\./);
  assert.ok(await detail.getByRole('button', { name: 'Fetch earlier' }).isVisible(), 'but they can be fetched next');
  assert.equal(await detail.getByRole('button', { name: /^Fetch up to/ }).count(), 0);
  assert.deepEqual(errors, []);
  await close();
});

test('A log pages back a fetch at a time, search reaching every line held, each line once', async () => {
  const { page, errors, close } = await open('/containers');
  const { detail, log, note } = await openLog(page, /^scraper/);
  const earlier = detail.getByRole('button', { name: 'Fetch earlier' });
  const search = detail.getByRole('searchbox', { name: 'Search the log' });
  // The one line about robots.txt is older than the newest 500, and than the 500 before them.
  await search.fill('robots');
  assert.match(await note.innerText(), /No line matches\.$/);
  await earlier.click();
  await noteSays(page, /^The newest 998 lines, from 14:13 to now; there may be more\./);
  assert.match(await note.innerText(), /No line matches\.$/);
  await earlier.click();
  await noteSays(page, /^The newest 1,496 lines, from 14:05 to now; there may be more\./);
  assert.match(await note.innerText(), /1 of 1,496 lines matches\.$/);
  assert.match(await log.locator('.ln').innerText(), /page=9600 disallowed by robots\.txt/);

  // Each page was asked for up to the oldest line held, whose millisecond came again, two lines
  // alike in it: every line is there once, in order, none dropped at the joins.
  await search.fill('');
  const texts = await log.locator('.ln .x').allInnerTexts();
  assert.equal(texts.length, 1496);
  assert.deepEqual(texts.slice(0, 2), ['skipped a link already seen', 'skipped a link already seen']);
  for (let i = 2; i < texts.length; i += 3) {
    assert.match(texts[i], new RegExp(`page=${9502 + (i - 2) / 3}\\b`), `line ${i}`);
    assert.deepEqual(texts.slice(i + 1, i + 3), ['skipped a link already seen', 'skipped a link already seen'], `lines ${i + 1}–${i + 2}`);
  }

  // A longer tail starts afresh, as does another time.
  await detail.getByRole('button', { name: 'Fetch up to 5,000' }).click();
  await noteSays(page, /^The newest 5,000 lines; there may be more\./);
  await earlier.click();
  await noteSays(page, /^The newest 9,998 lines, from /);
  await detail.getByRole('combobox', { name: 'Time' }).selectOption({ label: 'last 1 h' });
  await noteSays(page, /^All 3,600 lines of the last hour\.$/);
  assert.equal(await detail.getByRole('button', { name: 'Fetch earlier' }).count(), 0);
  assert.deepEqual(errors, []);
  await close();
});

test("An image's layers open under its line, config steps folded away, each layer's files under it", async () => {
  const { page, errors, close } = await open('/images');
  const line = page.locator('.line', { has: page.locator('.name', { hasText: 'atlas_frontend' }) }).first();
  await line.click();
  // The image's detail (a layer's files are a detail inside it).
  const detail = page.locator('section.detail').first();
  await detail.locator('ol.steps li').first().waitFor();
  await still(page);
  assert.equal(await line.locator('button.who').getAttribute('aria-expanded'), 'true');
  // Four layers in Dockerfile order, the base first; the three config steps only when asked for,
  // their wrapper taken off.
  const steps = detail.locator('ol.steps li');
  assert.equal(await steps.count(), 4);
  assert.match(await steps.first().innerText(), /debian\.sh --arch arm64/);
  assert.match(await steps.last().innerText(), /COPY \. \/app/);
  const config = detail.getByRole('button', { name: 'Show 3 config steps' });
  assert.equal(await config.getAttribute('aria-expanded'), 'false');
  assert.equal(await config.getAttribute('aria-controls'), await detail.locator('ol.steps').getAttribute('id'));
  await config.click();
  assert.equal(await detail.getByRole('button', { name: 'Hide 3 config steps' }).getAttribute('aria-expanded'), 'true');
  assert.equal(await steps.count(), 7);
  assert.match(await steps.first().innerText(), /debian\.sh --arch arm64/);
  assert.match(await steps.last().innerText(), /^config\s+CMD \["node", "server\.js"\]/);
  // A layer opens what it added, under its step; a deletion is said as one.
  await detail.locator('.step', { hasText: 'npm ci' }).click();
  const files = detail.locator('.files section.detail');
  await files.getByRole('button', { name: 'var/' }).click();
  await files.getByRole('button', { name: 'lib/' }).click();
  await files.getByRole('button', { name: 'apt/' }).click();
  await files.locator('.entries li', { hasText: 'lists' }).waitFor();
  assert.match(await files.locator('.entries').innerText(), /lists\s+removed/);
  assert.match(await files.locator('nav.path').innerText(), /layer 3\s*\/\s*var\s*\/\s*lib\s*\/\s*apt/);
  await detail.getByRole('button', { name: 'Close' }).click();
  await page.waitForFunction(() => document.querySelectorAll('section.detail').length === 0);
  assert.deepEqual(errors, []);
  await close();
});

test('An image says what removing it frees, what goes with it and what keeps the rest', async () => {
  const { page, errors, close } = await open('/images');
  const lineOf = (name) => page.locator('.line', { has: page.locator('.name', { hasText: name }) }).first();
  const ledger = lineOf('atlas_ledger');
  await ledger.getByText(/^frees /).waitFor();
  // The ledger holds next to nothing alone, but its last build step, which podman hides, goes with it.
  assert.match(await ledger.innerText(), /1\.1 GiB\s+frees 388\.4 MiB/);
  const dangling = await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('images', { vm: 'atlas' }));
  const newer = dangling.find((i) => !i.intermediate && i.tags.length === 0 && i.parent).id.slice(0, 12);
  assert.equal(await ledger.locator('.said').getAttribute('title'),
    "Removing it frees 388.4 MiB, with the build-cache image left from building it, which podman doesn't list and removes with it.\n" +
    `The other 738.0 MiB is in layers it shares with untagged ${newer} and docker.io/library/postgres:16.`);
  // The steps podman hides aren't lines of their own.
  assert.equal(await page.locator('section', { hasText: 'atlas holds' }).locator('.line').count(), dangling.filter((i) => !i.intermediate).length);
  // postgres: what was built on it keeps its layers.
  const postgres = lineOf('postgres:16');
  assert.match(await postgres.innerText(), /438\.0 MiB\s+frees 12\.0 MiB/);
  assert.equal(await postgres.locator('.said').getAttribute('title'),
    `Removing it frees 12.0 MiB.\nThe other 426.0 MiB is in layers it shares with localhost/atlas_ledger:2026-10-28 and untagged ${newer}.`);
  // One of two tags: removing it only untags.
  const rust = lineOf('rust:latest');
  assert.match(await rust.innerText(), /frees nothing/);
  assert.match(await rust.locator('.said').getAttribute('title'), /^It has another tag, docker\.io\/library\/rust:1\.91-trixie: removing this one only untags it\. Removing the last would free 1\.7 GiB\./);
  // Nothing shares alpine.
  assert.match(await lineOf('alpine:3.20').innerText(), /frees all of it/);
  // The label fits its column, and the tooltip shows on resting over it.
  const label = ledger.locator('.said .label');
  const fit = await label.evaluate((e) => [e.scrollWidth, e.clientWidth]);
  assert.ok(fit[0] <= fit[1], `the label is cut short: ${fit}`);
  // Scrolled to first: scrolling hides a tooltip.
  await ledger.scrollIntoViewIfNeeded();
  await page.waitForTimeout(100);
  await ledger.locator('.said').hover();
  await page.locator('[role=tooltip]').waitFor({ timeout: 1000 });
  assert.match(await page.locator('[role=tooltip]').textContent(), /^Removing it frees 388\.4 MiB, with the build-cache image/);
  assert.deepEqual(errors, []);
  await close();
});

test("A volume's files open under its line, a folder and a file at a time", async () => {
  const { page, errors, close } = await open('/volumes');
  await volumesMeasured(page);
  await page.locator('.line', { has: page.locator('.name', { hasText: /^atlas_pgdata$/ }) }).first().click();
  const detail = page.locator('section.detail');
  await detail.getByRole('button', { name: 'pg_wal/' }).waitFor();
  await still(page);
  // Folders first, then files; a file's size, a folder's none.
  const names = await detail.locator('.entries .name').allInnerTexts();
  assert.deepEqual(names, ['base/', 'pg_wal/', 'current', 'PG_VERSION', 'postgresql.conf', 'postmaster.pid']);
  assert.match(await detail.innerText(), /2 folders, 3 files, 1 link/);
  await detail.getByRole('button', { name: 'base/' }).click();
  await detail.getByRole('button', { name: 'pg_filenode.map' }).waitFor();
  assert.match(await detail.locator('nav.path').innerText(), /atlas_pgdata\s*\/\s*base/);
  // A file that isn't text says it's a file, and how big.
  await detail.getByRole('button', { name: 'pg_filenode.map' }).click();
  await detail.getByText('A binary file of 524 B.').waitFor();
  // Back up by the path, then into a file: its text.
  await detail.locator('nav.path').getByRole('button', { name: 'atlas_pgdata' }).click();
  await detail.getByRole('button', { name: 'postgresql.conf' }).click();
  await detail.locator('pre').waitFor();
  assert.match(await detail.locator('pre').innerText(), /^# PostgreSQL configuration file/);
  assert.match(await detail.innerText(), /A text file of 29\.1 KiB\./);
  // A link to a folder lists it.
  await detail.getByRole('button', { name: 'Back to the folder' }).click();
  await detail.getByRole('button', { name: /^current/ }).click();
  await detail.getByRole('button', { name: 'pg_filenode.map' }).waitFor();
  // The list refreshing under it (a new row for the same volume) leaves it where it is.
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await page.waitForTimeout(500);
  assert.match(await detail.locator('nav.path').innerText(), /atlas_pgdata\s*\/\s*current/);
  assert.deepEqual(errors, []);
  await close();
});

// A hostile guest's podman can say anything: the same container, image or volume listed twice, or
// two files whose undecodable names read alike. Each page still draws every one of them.
function listedTwice() {
  const twice = (list) => [list[0], ...list];
  const file = (name) => ({ name, kind: 'file', size: 1, modified: 1_794_000_000 });
  window.__fakeAnswer = (cmd, args, answer) => {
    // harbor's first container is the largest, so the popover lists it, twice.
    if (cmd === 'snapshot') return { ...answer, vms: answer.vms.map((v) => (['atlas', 'harbor'].includes(v.instance.name) ? { ...v, containers: twice(v.containers) } : v)) };
    if ((cmd === 'images' || cmd === 'volumes') && args.vm === 'atlas') return twice(answer);
    if (cmd === 'guest_files' && args.path === '') return { ...answer, entries: [...answer.entries, file('a\uFFFD'), file('a\uFFFD')] };
    return answer;
  };
}

test('The same container, image, volume or file listed twice breaks no page', async () => {
  const pages = [
    ['/', async (page) => {
      const atlas = page.locator('article', { has: page.locator('a.name', { hasText: /^atlas$/ }) });
      await atlas.locator('.dot').first().waitFor();
      assert.equal(await atlas.locator('.dot').count(), 14);
    }],
    ['/containers', (page) => page.locator('.line .name[title="atlas-frontend-1"]').nth(1).waitFor()],
    ['/vm/atlas', (page) => page.locator('.line .name[title="atlas-frontend-1"]').nth(1).waitFor()],
    ['/images', (page) => page.locator('.line', { hasText: 'atlas_frontend' }).nth(1).waitFor()],
    ['/volumes', async (page) => {
      const line = page.locator('.line', { has: page.locator('.name', { hasText: /^atlas_pgdata$/ }) });
      await line.nth(1).waitFor();
      await volumesMeasured(page);
      await line.first().click();
      // Both lines open, as one volume listed twice: the first one's files.
      const detail = page.locator('section.detail').first();
      await detail.locator('.entries .name', { hasText: 'a\uFFFD' }).nth(1).waitFor();
      await still(page);
      assert.match(await detail.innerText(), /2 folders, 5 files, 1 link/);
    }],
    ['/menubar?tab=mem', async (page) => {
      await page.locator('.legend .row[data-container]').first().waitFor();
      const names = await page.locator('.legend .row[data-container]').evaluateAll((rows) => rows.map((r) => r.dataset.container));
      assert.equal(names[0], names[1]);
    }],
  ];
  for (const [path, check] of pages) {
    const { page, errors, close } = await open(path, { init: listedTwice });
    await check(page);
    assert.deepEqual(errors, [], path);
    await close();
  }
});

// Should a guest's answer find a way to make drawing fail (stood in for here by a value that throws
// when it's read), only its own part of the page says so, and it's drawn again once it can be.
function drawingFails() {
  window.__breaks = true;
  const breaking = (o, key) => {
    const value = o[key];
    return Object.defineProperty({ ...o }, key, {
      enumerable: true,
      get: () => { if (window.__breaks) throw new Error('drawing this fails'); return value; },
    });
  };
  window.__fakeAnswer = (cmd, args, answer) => {
    // lantern's own figures, and its one container's memory, as they're drawn.
    const lantern = (v) => ({ ...v, latest: breaking(v.latest, 'psi_cpu_some'), containers: v.containers.map((c) => ({ ...c, latest: breaking(c.latest, 'mem_peak') })) });
    if (cmd === 'snapshot') return { ...answer, vms: answer.vms.map((v) => (v.instance.name === 'lantern' ? lantern(v) : v)) };
    if (cmd === 'guest_files' && args.path === 'base') return { ...answer, entries: answer.entries.map((e, i) => (i === 0 ? breaking(e, 'modified') : e)) };
    return answer;
  };
}

test("A VM whose report can't be drawn says so in its own row, and the rest of the overview carries on", async () => {
  const { page, errors, close } = await open('/', { init: drawingFails });
  const row = (name) => page.locator('article', { has: page.locator('a.name', { hasText: new RegExp(`^${name}$`) }) });
  await page.locator('article .failed').waitFor();
  assert.equal(await page.locator('article .failed').innerText(), "Something lantern reported couldn't be drawn.");
  assert.equal(await page.locator('article .failed').count(), 1);
  // Every other VM is drawn as usual.
  assert.equal(await page.locator('article a.name').count(), 4);
  assert.match(await row('atlas').innerText(), /More than three quarters of its memory is in use/);
  // Once its report can be drawn again, it is, with the next measurement.
  await page.evaluate(() => (window.__breaks = false));
  await row('lantern').locator('a.name').waitFor();
  await page.locator('article .failed').waitFor({ state: 'detached' });
  assert.deepEqual(errors, []);
  await close();
});

test("On Containers, a VM whose containers can't be drawn says so in its own group", async () => {
  const { page, errors, close } = await open('/containers', { init: drawingFails });
  const failed = page.locator('section .failed');
  await failed.waitFor();
  assert.equal(await failed.innerText(), "Something lantern reported couldn't be drawn.");
  assert.equal(await failed.count(), 1);
  assert.ok(await page.locator('.line .name[title="atlas-frontend-1"]').count() > 0);
  await page.evaluate(() => (window.__breaks = false));
  await page.locator('.line .name[title="lantern-devbox"]').waitFor();
  assert.equal(await failed.count(), 0);
  assert.deepEqual(errors, []);
  await close();
});

test("A folder whose listing can't be drawn says so under its path, which still leads back", async () => {
  const { page, errors, close } = await open('/volumes', { init: drawingFails });
  await volumesMeasured(page);
  await page.locator('.line', { has: page.locator('.name', { hasText: /^atlas_pgdata$/ }) }).first().click();
  const detail = page.locator('section.detail');
  await (await unfolded(page, detail.getByRole('button', { name: 'base/' }))).click();
  await detail.locator('.failed').waitFor();
  assert.equal(await detail.locator('.failed').innerText(), "Something in this folder couldn't be drawn.");
  assert.match(await detail.locator('nav.path').innerText(), /atlas_pgdata\s*\/\s*base/);
  // Back up the path, the folder above lists as usual.
  await detail.locator('nav.path').getByRole('button', { name: 'atlas_pgdata' }).click();
  await detail.getByRole('button', { name: 'pg_wal/' }).waitFor();
  assert.equal(await detail.locator('.failed').count(), 0);
  assert.deepEqual(errors, []);
  await close();
});

// A hostile guest's names, made to deceive: a right-to-left override that turns the end of a name
// round ("evil" RLO "gnp.exe" reads "evilexe.png"), a zero-width space that makes two names look
// alike, and a name 300 characters long.
function craftedNames() {
  const RLO = String.fromCodePoint(0x202e), ZWSP = String.fromCodePoint(0x200b);
  const long = `${'x'.repeat(299)}y`;
  const modified = 1_794_000_000;
  window.__fakeAnswer = (cmd, args, answer) => {
    if (cmd === 'snapshot') return {
      ...answer,
      vms: answer.vms.map((v) => v.instance.name !== 'atlas' ? v : {
        ...v,
        containers: v.containers.map((c, i) => (
          i === 0 ? { ...c, name: `evil${RLO}gnp.exe`, composeService: `web${RLO}1`, composeProject: `atlas${ZWSP}` }
          : i === 1 ? { ...c, name: long, composeService: undefined, composeProject: undefined, image: `localhost/${long}:latest` }
          : c)),
      }),
    };
    // atlas_pgdata stays as it is, so its files open.
    if (cmd === 'volumes' && args.vm === 'atlas') return answer.map((v, i) => (i === 3 ? { ...v, name: `data${RLO}txt.exe` } : i === 4 ? { ...v, name: long } : v));
    if (cmd === 'images' && args.vm === 'atlas') return answer.map((im, i) => (i === 0 ? { ...im, tags: [`localhost/app${RLO}:latest`] } : im));
    if (cmd === 'guest_files' && args.path === '') return { ...answer, entries: [...answer.entries, { name: `notes${RLO}txt.sh`, kind: 'file', size: 1, modified }, { name: long, kind: 'file', size: 1, modified }] };
    return answer;
  };
}

/** What the page shows that would hide or reorder text, in its text and its tooltips. */
const hidden = (page) => page.evaluate(() => {
  // Line breaks and tabs are a tooltip's own.
  const re = /(?![\n\t])[\p{Cf}\p{Cc}]/u;
  const texts = [document.body.innerText, ...[...document.querySelectorAll('[title], [aria-label], [aria-description]')].flatMap((e) => [e.getAttribute('title'), e.getAttribute('aria-label'), e.getAttribute('aria-description')]).filter(Boolean)];
  return texts.filter((t) => re.test(t));
});
const sideways = (page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

test("A guest's names are shown as they are: what would hide or turn text round is spelt out, and a long one stays in its line", async () => {
  for (const [path, check] of [
    ['/containers', async (page) => {
      await page.locator('.line .name', { hasText: 'web⟨U+202E⟩1' }).waitFor();
      assert.equal(await page.locator('.line .name', { hasText: 'web⟨U+202E⟩1' }).getAttribute('title'), 'evil⟨U+202E⟩gnp.exe');
      // Set apart from what's beside it, so it can't reorder that either.
      assert.equal(await page.locator('.line .name bdi', { hasText: 'web⟨U+202E⟩1' }).count(), 1);
      assert.match(await page.locator('main').innerText(), /atlas⟨U\+200B⟩/);
      // The long name is cut short in its line, which keeps to the page.
      const line = page.locator('.line', { has: page.locator(`.name[title="${'x'.repeat(299)}y"]`) });
      const [l, lines] = [await line.boundingBox(), await page.locator('.lines').boundingBox()];
      assert.ok(l.x + l.width <= lines.x + lines.width + 1, 'the line keeps to the list');
    }],
    ['/', (page) => page.locator('article .dot[title^="web⟨U+202E⟩1"]').waitFor()],
    ['/menubar?tab=mem', async (page) => {
      await page.locator('.legend .row[data-container]').first().waitFor();
    }],
    ['/images', (page) => page.locator('.line .name', { hasText: 'app⟨U+202E⟩:latest' }).waitFor()],
    ['/volumes', async (page) => {
      await page.locator('.line .name', { hasText: 'data⟨U+202E⟩txt.exe' }).waitFor();
      await volumesMeasured(page);
      await page.locator('.line', { has: page.locator('.name', { hasText: /^atlas_pgdata$/ }) }).first().click();
      const detail = page.locator('section.detail');
      await detail.locator('.entries .name', { hasText: 'notes⟨U+202E⟩txt.sh' }).waitFor();
      const [entry, list] = [await detail.locator('.entries li', { hasText: 'xxxxy' }).boundingBox(), await detail.locator('.entries').boundingBox()];
      assert.ok(entry.width <= list.width + 1, "the long file name keeps to the folder's list");
    }],
  ]) {
    for (const width of [1320, 420]) {
      const { page, errors, close } = await open(path, { width, init: craftedNames });
      await check(page);
      assert.deepEqual(await hidden(page), [], `${path} at ${width} px: text that would hide or reorder`);
      assert.ok(await sideways(page) <= 0, `${path} at ${width} px scrolls sideways`);
      assert.deepEqual(errors, [], path);
      await close();
    }
  }
});

// All of atlas's containers in one project, so the headlines name it: a guest's name in a sentence.
function oneCraftedProject() {
  const RLO = String.fromCodePoint(0x202e);
  window.__fakeAnswer = (cmd, args, answer) => cmd !== 'snapshot' ? answer : {
    ...answer,
    vms: answer.vms.map((v) => v.instance.name !== 'atlas' ? v : { ...v, containers: v.containers.map((c) => ({ ...c, composeProject: `web${RLO}exe.gpj` })) }),
  };
}

test("A headline that names a guest's compose project spells out what would turn the sentence round", async () => {
  for (const [path, ready] of [['/containers', '.line'], ['/vm/atlas', '.line']]) {
    const { page, errors, close } = await open(path, { init: oneCraftedProject });
    await page.locator(ready).first().waitFor();
    await page.waitForFunction(() => document.querySelector('main').innerText.includes('all in web⟨U+202E⟩exe.gpj'));
    assert.deepEqual(await hidden(page), [], `${path}: text that would hide or reorder`);
    assert.deepEqual(errors, [], path);
    await close();
  }
});

test("A click on a volume's line opens it, though the sizes come in while the mouse is down", async () => {
  // Sizes re-sort the lines and draw a bar for "not measured": done under a press, no line gets the click.
  for (const part of ['.name', '.unmeasured', '.users']) {
    const { page, errors, close } = await open('/volumes', {
      init: () => {
        const go = new Promise((r) => { window.__land = r; });
        window.__fakeAnswer = async (cmd, args, answer) => { if (cmd === 'system_df') await go; return answer; };
      },
    });
    const line = page.locator('.line', { has: page.locator('.name', { hasText: /^atlas_pgdata$/ }) }).first();
    await line.locator(part).hover();
    await page.mouse.down();
    await page.evaluate(() => window.__land());
    await page.waitForTimeout(150);
    await page.mouse.up();
    await page.locator('section.detail', { hasText: 'pg_wal/' }).waitFor({ timeout: 5000 }).catch(() => assert.fail(`a press on its ${part} opened nothing`));
    // And the sizes are in, now that it's let go.
    await line.locator('.drawn').waitFor();
    assert.deepEqual(errors, []);
    await close();
  }
});

// Snapshots wait, once `hold()` is called, for `land()`, and from then on frontend and atlas use a fiftieth of the memory.
function reSortOnLanding() {
  window.__pace = (rate) => { for (const a of document.getAnimations()) a.playbackRate = rate; };
  // Heard before the app hears it.
  window.addEventListener('pointerdown', () => window.__pace(1), true);
  localStorage.setItem('order:vms', 'memory');
  let holding = false;
  const landed = new Promise((r) => { window.__land = r; });
  window.__hold = () => new Promise((waiting) => { holding = waiting; });
  const shrunk = (o, metric) => ({ ...o, latest: { ...o.latest, [metric]: o.latest[metric] / 50 } });
  window.__fakeAnswer = async (cmd, args, answer) => {
    if (cmd !== 'snapshot' || !holding) return answer;
    holding();
    await landed;
    return { ...answer, vms: answer.vms.map((v) => v.instance.name !== 'atlas' ? v
      : { ...shrunk(v, 'mem_used'), containers: v.containers.map((c) => (c.composeService === 'frontend' ? shrunk(c, 'mem') : c)) }) };
  };
}

test('A click reaches the line it was pressed on, though a poll re-sorts the list under it or the line is still gliding', async () => {
  const line = (page) => page.locator('.line', { has: page.locator('.name', { hasText: /^frontend/ }) }).first();
  const opened = (page) => line(page).locator('xpath=..').locator('section.detail').waitFor({ timeout: 3000 });
  for (const [path, target, came] of [
    ['/containers', (page) => line(page).locator('.name'), opened],
    ['/vm/atlas', (page) => line(page).locator('.name'), opened],
    ['/', (page) => page.locator('article.vm a.name', { hasText: 'atlas' }), (page) => page.waitForURL('**/vm/atlas', { timeout: 3000 })],
  ]) {
    for (const when of ['under the press', 'just before it']) {
      // Tall enough for the line to be on the page wherever it goes.
      const { page, errors, close } = await open(path, { init: reSortOnLanding, height: 2600 });
      const on = target(page);
      await on.waitFor();
      await page.evaluate(() => window.__hold());
      const top = () => on.evaluate((e) => e.getBoundingClientRect().top);
      const was = await top();
      if (when === 'just before it') {
        await page.evaluate(() => window.__land());
        // Once it's off, held to be aimed at, and off again as the button goes down.
        await page.waitForFunction(([e, was]) => {
          if (Math.abs(e.getBoundingClientRect().top - was) <= 5) return false;
          window.__pace(0);
          return true;
        }, [await on.elementHandle(), was]);
      }
      const [x, y] = await on.evaluate((e) => { const r = e.getBoundingClientRect(); return [r.left + 12, r.top + r.height / 2]; });
      await page.mouse.move(x, y);
      await page.mouse.down();
      if (when === 'under the press') await page.evaluate(() => window.__land());
      // Time enough for the line to leave the pointer, if it moves.
      await page.waitForTimeout(600);
      await page.mouse.up();
      await came(page).catch(() => assert.fail(`${path}: a click with the re-sort ${when} was lost`));
      assert.deepEqual(errors, [], path);
      await close();
    }
  }
});

test('A click on an image or a volume opens it, though a reload drops lines above it while the mouse is down', async () => {
  for (const [path, cmd, name] of [['/images', 'images', 'postgres'], ['/volumes', 'volumes', 'atlas_pgdata']]) {
    const { page, errors, close } = await open(path, {
      // Tall enough not to scroll: at its end, a page grown shorter would scroll the line back under the pointer.
      height: 2600,
      init: () => {
        const landed = new Promise((r) => { window.__land = r; });
        window.__fakeAnswer = async (cmd, args, answer) => {
          if (cmd !== window.__holding || args.vm !== 'atlas') return answer;
          window.__asked = true;
          await landed;
          // The untagged images; an unused volume.
          return answer.filter((x) => (x.tags ? x.tags.length > 0 : x.name !== 'atlas_node_modules'));
        };
      },
    });
    // The sizes coming in add a line to the summary, which moves the list down.
    await page.getByRole('button', { name: 'Measure again' }).waitFor();
    await still(page);
    const line = page.locator('.line', { has: page.locator('.name', { hasText: name }) }).first();
    const top = () => line.evaluate((e) => e.getBoundingClientRect().top + scrollY);
    await page.evaluate((cmd) => { window.__holding = cmd; }, cmd);
    await page.getByRole('button', { name: 'Refresh' }).click();
    await page.waitForFunction(() => window.__asked);
    await line.locator('.name').hover();
    const was = await top();
    await page.mouse.down();
    await page.evaluate(() => window.__land());
    // Time enough for the line to leave the pointer, if it moves.
    await page.waitForTimeout(600);
    await page.mouse.up();
    await line.locator('xpath=..').locator('section.detail').waitFor({ timeout: 3000 }).catch(() => assert.fail(`${path}: the click was lost`));
    // And the reload comes in, now that it's let go: waited for, as nothing moves for an instant before it does.
    await page.waitForFunction(({ el, was }) => el.isConnected && el.getBoundingClientRect().top + scrollY < was - 20, { el: await line.elementHandle(), was }, { timeout: 3000 })
      .catch(() => assert.fail(`${path}: the lines above are still there`));
    assert.deepEqual(errors, [], path);
    await close();
  }
});

test('Images and Volumes open on what was already fetched', async () => {
  const { page, errors, close } = await open('/');
  await page.locator('article').first().waitFor();
  // Fetched from the start: the first visit already has its lines, and nothing says Loading.
  await page.waitForTimeout(600);
  for (const [tab, name, search] of [['Images', 'atlas_frontend', 'Search name or id'], ['Volumes', 'atlas_pgdata', 'Search name'], ['Images', 'atlas_frontend', 'Search name or id']]) {
    await page.locator('header nav').getByRole('link', { name: tab }).click();
    // The view is there (its search box shows in every state); what it shows is then checked at once.
    await page.getByPlaceholder(search, { exact: true }).waitFor();
    assert.equal(await page.getByText('Loading…').count(), 0, `${tab} opens without loading`);
    assert.ok(await page.locator('.line', { hasText: name }).count() > 0, `${tab} has its lines at once`);
  }
  assert.deepEqual(errors, []);
  await close();
});

// A VM's page is checked once its out-of-memory list is there (harbor's kill and stall are in the
// 24 h the app opens on): a table's columns are what would push it wider.
for (const [path, ready] of [['/', 'article'], ['/containers', '.line'], ['/images', '.line'], ['/volumes', '.line'], ['/vm/harbor', '#oom tbody tr']]) {
  test(`${path} stacks on a narrow window`, async () => {
    const { page, errors, close } = await open(path, { width: 420, height: 900 });
    await page.locator(ready).first().waitFor();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(overflow <= 0, `the page scrolls sideways by ${overflow}px`);
    assert.deepEqual(errors, []);
    await close();
  });
}

test("Hovering one chart reads the same moment off every chart on the page", async () => {
  const { page, errors, close } = await open('/vm/harbor', { height: 1400 });
  const charts = page.locator('.chart');
  await charts.nth(1).locator('.u-over').waitFor();
  const time = (n) => charts.nth(n).locator('.u-legend .u-series').first().locator('.u-value');
  // Until a chart is hovered, each shows its latest measurement; hovering moves them all off it.
  await page.waitForFunction((el) => el.textContent !== '–', await time(0).elementHandle());
  const latest = await time(0).textContent();
  const over = await charts.first().locator('.u-over').boundingBox();
  await page.mouse.move(over.x + over.width * 0.6, over.y + over.height / 2);
  await page.waitForFunction(({ el, was }) => el.textContent !== was, { el: await time(0).elementHandle(), was: latest });
  const read = await time(0).textContent();
  const count = await charts.count();
  assert.ok(count >= 4, `${count} charts`);
  for (let n = 1; n < count; n++) assert.equal(await time(n).textContent(), read, `chart ${n} reads the same moment`);
  assert.deepEqual(errors, []);
  await close();
});

test('A full chart is one Tab stop, stepped through by keyboard as a hover reads it, every chart on the page following', async () => {
  const { page, errors, close } = await open('/vm/harbor', { height: 1600, init: () => localStorage.setItem('range', '6h') });
  const sliders = page.getByRole('slider');
  await sliders.nth(3).waitFor();
  assert.deepEqual(
    await sliders.evaluateAll((els) => els.map((el) => el.getAttribute('aria-label'))),
    ['Memory', 'CPU', 'Pressure', 'Disk'].map((what) => `${what} chart, harbor, the last 6 h`),
  );
  const charts = page.locator('.chart');
  const time = (n) => charts.nth(n).locator('.u-legend .u-series').first().locator('.u-value').textContent();
  const said = () => sliders.first().getAttribute('aria-valuetext');
  const latest = await time(0);
  // Before any stepping, a sentence a line: its latest, average and highest, and what's marked.
  const memory = sliders.first();
  const summary = await memory.evaluate((el) => document.getElementById(el.getAttribute('aria-describedby')).textContent);
  assert.match(
    summary,
    /^used in the guest: latest [\d.]+ GiB, [\d.]+ GiB on average, 7\.4 GiB at its highest \(12:\d\d:\d\d\)\. RAM on your computer: latest [\d.]+ GiB, [\d.]+ GiB on average, [\d.]+ GiB at its highest \(\d\d:\d\d:\d\d\)\. allocated: 8\.0 GiB\. 2 marked on it, the latest stalled \(12:30:00\)\.$/,
  );
  // One Tab stop each (some have a button between them), a ring round the one it's on, and arriving says the latest.
  await tabTo(page, memory);
  await page.keyboard.press(TAB);
  assert.equal(await charts.first().evaluate((el) => el.contains(document.activeElement)), false, 'nothing else in it is a Tab stop');
  await tabTo(page, sliders.nth(1));
  await tabTo(page, memory);
  assert.deepEqual(await memory.evaluate((el) => [el === document.activeElement, getComputedStyle(el).outlineStyle]), [true, 'solid']);
  assert.match(await said(), /^Latest, 14:\d\d:\d\d: used in the guest [\d.]+ GiB, RAM on your computer [\d.]+ GiB$/);
  assert.equal(await time(0), latest);
  // A step back reads the moment before, in the legend, on every chart and in words alike.
  await page.keyboard.press('ArrowLeft');
  const before = await time(0);
  assert.notEqual(before, latest);
  for (let n = 1; n < 4; n++) assert.equal(await time(n), before, `chart ${n} reads the same moment`);
  const [, at, used] = (await said()).match(/^(\d\d:\d\d:\d\d): used in the guest ([\d.]+ GiB), /);
  assert.ok(before.endsWith(at), `${before} is said as ${at}`);
  assert.equal(await charts.first().locator('.u-legend .u-series').nth(3).locator('.u-value').textContent(), used);
  await page.keyboard.press('ArrowRight');
  assert.equal(await time(0), latest);
  await page.keyboard.press('Home');
  assert.match(await said(), /^Earliest, 08:3\d:\d\d: /);
  assert.equal(await memory.getAttribute('aria-valuenow'), '0');
  await page.keyboard.press('PageUp');
  assert.match(await said(), /^09:0\d:\d\d: /);
  await page.keyboard.press('End');
  assert.match(await said(), /^Latest, 14:/);
  // The 17 min of its stall, with nothing measured, are one step, from the reading before it, which says so.
  await page.keyboard.press('PageDown');
  await page.keyboard.press('PageDown');
  await page.keyboard.press('PageDown');
  let after = '';
  for (let i = 0; i < 120 && !/; stalled$/.test(await said()); i++) {
    after = await said();
    await page.keyboard.press('ArrowLeft');
  }
  assert.match(await said(), /^12:(29|30):\d\d: used in the guest 7\.\d GiB, .*; stalled$/);
  assert.match(after, /^12:4[78]:\d\d: used in the guest [\d.]+ GiB/);
  // The up and down arrows, and a key with a modifier, are the page's and the app's.
  const kept = await said();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Alt+ArrowLeft');
  assert.equal(await said(), kept);
  // Leaving puts every chart back to its latest, as the pointer leaving does.
  await page.keyboard.press('Tab');
  for (let n = 0; n < 4; n++) assert.equal(await time(n), latest, `chart ${n} is back to its latest`);
  assert.deepEqual(errors, []);
  await close();
});

test("A line's highest, which the summary names a moment for, is said at that moment beside its average", async () => {
  const { page, errors, close } = await open('/vm/harbor', { height: 1600, init: () => localStorage.setItem('range', '24h') });
  const cpu = page.getByRole('slider', { name: /^CPU chart/ });
  await cpu.waitFor();
  const summary = await cpu.evaluate((el) => document.getElementById(el.getAttribute('aria-describedby')).textContent);
  const [, highest, when] = summary.match(/^guest: latest .*?, ([\d.]+ cores) at its highest \((\d\d:\d\d)\)/);
  await cpu.focus();
  await page.keyboard.press('Home');
  const found = [];
  for (let i = 0, said = ''; i < 1000 && !said.startsWith('Latest'); i++) {
    said = await cpu.getAttribute('aria-valuetext');
    const [, at, peak] = said.match(/(\d\d:\d\d): guest [\d.]+ cores(?:, up to ([\d.]+ cores), its highest)?/);
    if (peak) found.push([at, peak]);
    await page.keyboard.press('ArrowRight');
  }
  assert.deepEqual(found, [[when, highest]]);
  assert.deepEqual(errors, []);
  await close();
});

test('A moment stepped to on a chart stays put as new data comes in, and nothing is said until the next key', async () => {
  const { page, errors, close } = await open('/vm/harbor', { height: 1600, init: () => localStorage.setItem('range', '15m') });
  const memory = page.getByRole('slider').first();
  await memory.waitFor();
  const charts = page.locator('.chart');
  const legend = (n) => charts.nth(n).locator('.u-legend .u-series').first().locator('.u-value').textContent();
  const seconds = (text) => text.match(/(\d\d):(\d\d):(\d\d)/).slice(1).reduce((s, n) => s * 60 + Number(n), 0);
  const latest = seconds(await legend(0));
  /** The clock `minutes` past the start, and the charts drawn anew. */
  const later = async (minutes) => {
    await page.evaluate(() => (window.__drawn = 0));
    await page.evaluate(() => (window.__fakeSeries = (_args, answer) => (window.__drawn++, answer)));
    await page.clock.setFixedTime(new Date(NOW.getTime() + minutes * 60_000));
    await page.waitForFunction(() => window.__drawn > 2, null, { timeout: 10_000 });
  };
  // What a screen reader hears of: any change to the chart's own attributes, or to what describes it.
  await memory.focus();
  await page.evaluate(() => {
    const el = document.activeElement;
    window.__changes = [];
    const seen = new MutationObserver((ms) => ms.forEach((m) => window.__changes.push(m.attributeName ?? 'text')));
    seen.observe(el, { attributes: true, attributeFilter: [...el.attributes].map((a) => a.name) });
    seen.observe(document.getElementById(el.getAttribute('aria-describedby')), { characterData: true, childList: true, subtree: true });
  });
  // At the latest, the legend goes on with the time, unsaid.
  await later(1);
  assert.ok(seconds(await legend(0)) >= latest + 55, 'the legend shows the newest reading');
  assert.deepEqual(await page.evaluate(() => window.__changes), []);
  // The next key goes on from what was said, not from what has come in since.
  await page.keyboard.press('ArrowLeft');
  const stepped = seconds(await memory.getAttribute('aria-valuetext'));
  assert.ok(stepped < latest && stepped >= latest - 5, `${stepped} is just before ${latest}`);
  const line = () => charts.first().locator('.u-cursor-x').evaluate((el) => el.getBoundingClientRect().left);
  const was = await line();
  await page.evaluate(() => (window.__changes = []));
  await later(4);
  for (const n of [0, 3]) assert.ok(Math.abs(seconds(await legend(n)) - stepped) <= 2, `chart ${n} still reads that moment`);
  assert.ok((await line()) < was - 50, 'which has moved left as time went on');
  assert.deepEqual(await page.evaluate(() => window.__changes), []);
  await page.keyboard.press('ArrowRight');
  assert.ok(Math.abs(seconds(await memory.getAttribute('aria-valuetext')) - stepped) <= 4);
  assert.deepEqual(errors, []);
  await close();
});

test("A chart's moment gone from the range moves on to the earliest left, on every chart alike", async () => {
  const { page, errors, close } = await open('/vm/harbor', { height: 1600, init: () => localStorage.setItem('range', '15m') });
  const memory = page.getByRole('slider').first();
  await memory.waitFor();
  const time = (n) => page.locator('.chart').nth(n).locator('.u-legend .u-series').first().locator('.u-value').textContent();
  const latest = await time(0);
  await memory.focus();
  await page.keyboard.press('Home');
  const earliest = await time(0);
  for (const minutes of [2, 4]) {
    await page.evaluate(() => ((window.__drawn = 0), (window.__fakeSeries = (_args, answer) => (window.__drawn++, answer))));
    await page.clock.setFixedTime(new Date(NOW.getTime() + minutes * 60_000));
    await page.waitForFunction(() => window.__drawn > 2, null, { timeout: 10_000 });
    const now = await time(0);
    assert.ok(now > earliest && now < latest, `${now} is on from ${earliest}`);
    for (let n = 1; n < 4; n++) assert.equal(await time(n), now, `chart ${n} reads the same moment`);
  }
  assert.deepEqual(errors, []);
  await close();
});

test("A range chosen just before the focus comes to a chart is said once it's in, and nothing of the last one if it fails", async () => {
  const { page, errors, close } = await open('/vm/harbor', { height: 1600, init: () => localStorage.setItem('range', '24h') });
  const memory = page.getByRole('slider').first();
  await memory.waitFor();
  const read = () => memory.evaluate((el) => ({
    name: el.getAttribute('aria-label'), said: el.getAttribute('aria-valuetext'),
    summary: document.getElementById(el.getAttribute('aria-describedby') ?? '')?.textContent ?? '',
  }));
  const day = (await read()).summary;
  assert.match(day, /2 marked on it/);
  const choose = async (range, answer) => {
    await page.evaluate((answer) => {
      window.__fakeSeries = (_args, real) => new Promise((yes, no) => (window.__land = () => (answer ? yes(real) : no(new Error('no'))), (window.__lands ??= []).push(window.__land)));
    }, answer);
    await page.getByRole('group', { name: 'Time range' }).getByRole('button', { name: range, exact: true }).click();
    await page.waitForFunction(() => window.__lands?.length);
    await memory.focus();
    await page.keyboard.press('Home');
    await page.evaluate(() => (window.__lands.forEach((land) => land()), (window.__lands = null)));
  };
  await choose('1 h', true);
  await page.waitForFunction(() => /the last hour$/.test(document.activeElement.getAttribute('aria-label')));
  const hour = await read();
  assert.notEqual(hour.summary, day);
  assert.doesNotMatch(hour.summary, /marked on it/);
  assert.match(hour.said, /^Earliest, 13:3\d:\d\d: used in the guest /);
  // One that fails: the focus is kept, with nothing to read or to step through.
  await choose('6 h', false);
  await page.waitForFunction(() => /the last 6 h$/.test(document.activeElement.getAttribute('aria-label')));
  assert.deepEqual(await read(), { name: 'Memory chart, harbor, the last 6 h', said: 'No readings', summary: '' });
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Home');
  assert.equal((await read()).said, 'No readings');
  // Once the range can be read, "No readings" is taken back.
  await page.evaluate(() => (window.__fakeSeries = undefined));
  await page.clock.setFixedTime(new Date(NOW.getTime() + 60_000));
  await page.waitForFunction(() => /used in the guest [\d.]+ GiB/.test(document.activeElement.getAttribute('aria-valuetext')), null, { timeout: 5000 });
  assert.deepEqual(errors, []);
  await close();
});

test('A refresh that fails under the keyboard says nothing on the chart, and a key goes on through what was read before it', async () => {
  const { page, errors, close } = await open('/vm/harbor', { height: 1600, init: () => localStorage.setItem('range', '15m') });
  const memory = page.getByRole('slider').first();
  await memory.waitFor();
  await memory.focus();
  await page.keyboard.press('ArrowLeft');
  const read = () => memory.evaluate((el) => [el.getAttribute('aria-valuetext'), document.getElementById(el.getAttribute('aria-describedby') ?? '')?.textContent]);
  const was = await read();
  let minutes = 0;
  /** The charts fetched again, a little later, with an answer or none. */
  const refresh = async (fails) => {
    await page.evaluate((fails) => {
      window.__asked = 0;
      window.__fakeSeries = (_args, answer) => { window.__asked++; if (fails) throw new Error('no'); return answer; };
    }, fails);
    await page.clock.setFixedTime(new Date(NOW.getTime() + ++minutes * 60_000));
    await page.waitForFunction(() => window.__asked > 2, null, { timeout: 10_000 });
  };
  await page.evaluate(() => {
    window.__said = [];
    new MutationObserver(() => window.__said.push(document.activeElement.getAttribute('aria-valuetext'))).observe(document.activeElement, { attributeFilter: ['aria-valuetext', 'aria-valuenow'] });
  });
  await refresh(true);
  await refresh(false);
  assert.deepEqual(await page.evaluate(() => window.__said), []);
  assert.deepEqual(await read(), was);
  await refresh(true);
  await page.keyboard.press('ArrowLeft');
  const [before] = await read();
  assert.notEqual(before, was[0]);
  assert.match(before, /^14:\d\d:\d\d: used in the guest [\d.]+ GiB/);
  await refresh(false);
  assert.equal((await read())[0], before);
  assert.deepEqual(errors, []);
  await close();
});

// The full charts' own requests (600 points; the small charts ask for 100): counted, and failed while `__fails`.
function historyFails() {
  window.__asks = 0;
  window.__fails = false;
  window.__fakeSeries = (args, answer) => {
    if (args.points !== 600) return answer;
    window.__asks++;
    if (window.__fails) throw new Error('database is locked');
    return answer;
  };
}

/** Where a history is charted: a VM's page, and a container's detail. Each gives what holds its charts. */
const CHARTED = [
  ["a VM's page", '/vm/harbor', async (page) => page.locator('main')],
  ["a container's detail", '/containers', async (page) => {
    await page.locator('.line', { has: page.locator('.name', { hasText: /^frontend/ }) }).first().click();
    return page.locator('section.detail');
  }],
];

for (const [where, path, chartsIn] of CHARTED) {
  test(`On ${where}, a long range that can't be read says so once in place of the last one's charts, and is tried again until it's in`, async () => {
    const { page, errors, close } = await open(path, { height: 1600, init: `localStorage.setItem('range', '24h'); (${historyFails})();` });
    const part = await chartsIn(page);
    const plots = part.locator('.u-wrap');
    await plots.nth(3).waitFor();
    const status = part.getByRole('status');
    assert.equal(await status.innerText(), '');
    const asks = () => page.evaluate(() => window.__asks);
    // Nothing has failed: nothing more is asked.
    const once = await asks();
    await page.clock.fastForward(30_000);
    await page.waitForTimeout(200);
    assert.equal(await asks(), once);

    await page.evaluate(() => (window.__fails = true));
    await page.getByRole('group', { name: 'Time range' }).getByRole('button', { name: '7 days' }).click();
    await status.getByText("The history couldn't be read.", { exact: true }).waitFor({ timeout: 3000 });
    assert.equal(await plots.count(), 0, "none of the last range's charts");
    assert.equal(await part.locator('.u-legend').count(), 0);
    assert.equal(await part.getByRole('slider').count(), 0);
    assert.equal(await part.getByRole('heading', { name: /^(Memory|CPU|Network|Block I\/O)/, level: 3 }).count(), 0, 'nor a heading over nothing');
    const text = await part.innerText();
    assert.equal(text.match(/The history couldn't be read/g).length, 1);
    assert.doesNotMatch(text, /database is locked/);

    // Tried again by itself, and said no more than once.
    await status.evaluate((el) => {
      window.__said = 0;
      new MutationObserver(() => window.__said++).observe(el, { childList: true, characterData: true, subtree: true });
    });
    const failed = await asks();
    await page.clock.fastForward(5000);
    await page.waitForTimeout(200);
    assert.equal(await asks(), failed, 'not at once');
    for (const n of [1, 2]) {
      await page.clock.fastForward(10_000);
      await page.waitForFunction((n) => window.__asks === n, failed + n, { timeout: 3000 });
      await page.waitForTimeout(100);
    }
    assert.equal(await page.evaluate(() => window.__said), 0);

    // Once one works, its charts are there, under its own name, and it's asked for no more.
    await page.evaluate(() => (window.__fails = false));
    await page.clock.fastForward(10_000);
    await plots.nth(3).waitFor({ timeout: 3000 });
    await part.getByRole('slider', { name: /^Memory chart, .*, the last 7 days$/ }).waitFor();
    assert.equal(await status.innerText(), '');
    const read = await asks();
    await page.clock.fastForward(60_000);
    await page.waitForTimeout(200);
    assert.equal(await asks(), read);
    assert.deepEqual(errors, []);
    await close();
  });

  test(`On ${where}, a refresh that fails keeps the charts on screen, and says so until one works`, async () => {
    const { page, errors, close } = await open(path, { height: 1600, init: `localStorage.setItem('range', '15m'); (${historyFails})();` });
    const part = await chartsIn(page);
    const memory = part.getByRole('slider', { name: /^Memory chart, .*, the last 15 min$/ });
    await memory.waitFor();
    const status = part.getByRole('status');
    const time = () => part.locator('.chart').first().locator('.u-legend .u-series').first().locator('.u-value').textContent();
    const was = await time();
    // A live range is asked for again as the clock moves on.
    const later = (minutes) => page.clock.setFixedTime(new Date(NOW.getTime() + minutes * 60_000));
    await page.evaluate(() => (window.__fails = true));
    await later(1);
    await status.getByText("The latest history couldn't be read, so the charts may be behind.", { exact: true }).waitFor({ timeout: 5000 });
    assert.equal(await part.locator('.u-wrap').count(), 4);
    assert.equal(await memory.count(), 1);
    assert.equal(await time(), was, 'true up to their end');
    assert.doesNotMatch(await part.innerText(), /database is locked/);
    await page.evaluate(() => (window.__fails = false));
    await later(2);
    await page.waitForFunction((el) => !el.textContent, await status.elementHandle(), { timeout: 5000 });
    assert.notEqual(await time(), was);
    // Another range chosen takes the sentence away too.
    await page.evaluate(() => (window.__fails = true));
    await later(3);
    await status.getByText("The latest history couldn't be read, so the charts may be behind.", { exact: true }).waitFor({ timeout: 5000 });
    await page.evaluate(() => (window.__fails = false));
    await page.getByRole('group', { name: 'Time range' }).getByRole('button', { name: '24 h' }).click();
    await part.getByRole('slider', { name: /^Memory chart, .*, the last 24 h$/ }).waitFor();
    assert.equal(await status.innerText(), '');
    assert.deepEqual(errors, []);
    await close();
  });
}

test("A chart whose range can't be read lets go of the page's other charts as the keyboard leaves it", async () => {
  const { page, errors, close } = await open('/vm/harbor', { height: 1600, init: () => localStorage.setItem('range', '24h') });
  await page.getByRole('slider').nth(3).waitFor();
  await page.locator('.line', { has: page.locator('.name', { hasText: /^app/ }) }).first().click();
  const detail = page.locator('section.detail');
  await detail.getByRole('slider').nth(2).waitFor();
  const time = () => detail.locator('.chart').first().locator('.u-legend .u-series').first().locator('.u-value').textContent();
  const latest = await time();
  const memory = page.getByRole('slider').first();
  await memory.focus();
  await page.keyboard.press('PageDown');
  assert.notEqual(await time(), latest);
  // The page's own history fails for the range chosen; the detail's is read.
  await page.evaluate(async () => {
    const { vms } = await window.__TAURI_INTERNALS__.invoke('snapshot');
    const { entity } = vms.find((v) => v.instance.name === 'harbor');
    window.__fakeSeries = (args, answer) => { if (args.entity === entity) throw new Error('no'); return answer; };
  });
  await page.getByRole('group', { name: 'Time range' }).getByRole('button', { name: '7 days' }).evaluate((el) => el.click());
  await page.waitForFunction(() => document.activeElement.getAttribute('aria-valuetext') === 'No readings');
  await detail.getByRole('slider', { name: /the last 7 days$/ }).first().waitFor();
  const stepped = await time();
  // The room it had, so that where the focus is can still be seen.
  assert.ok(await page.evaluate(() => document.activeElement.getBoundingClientRect().height > 100));
  await page.keyboard.press('Home');
  assert.equal(await page.evaluate(() => document.activeElement.getAttribute('aria-valuetext')), 'No readings');
  await page.keyboard.press('Tab');
  assert.ok(await time() > stepped, `${await time()} is the latest again, on from ${stepped}`);
  assert.deepEqual(errors, []);
  await close();
});

test("A pointer on a chart doesn't take the focus, and moving it takes over from the keyboard", async () => {
  const { page, errors, close } = await open('/vm/harbor', { height: 1600, init: () => localStorage.setItem('range', '24h') });
  const charts = page.locator('.chart');
  const memory = page.getByRole('slider').first();
  await memory.waitFor();
  const time = () => charts.first().locator('.u-legend .u-series').first().locator('.u-value').textContent();
  const latest = await time();
  const over = await charts.nth(1).locator('.u-over').boundingBox();
  await page.mouse.click(over.x + over.width * 0.6, over.y + over.height / 2);
  assert.equal(await page.evaluate(() => document.activeElement === document.body), true, 'a click leaves the focus alone');
  const pointed = await time();
  assert.notEqual(pointed, latest);
  // The keyboard goes on from what's pointed at…
  await memory.focus();
  await page.keyboard.press('ArrowLeft');
  const stepped = await time();
  assert.notEqual(stepped, pointed);
  assert.notEqual(stepped, latest);
  // (kept as the charts are drawn afresh in the other theme, at a range no new data comes in for)
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForTimeout(300);
  assert.equal(await time(), stepped);
  // …and the pointer, moved again, has it back; leaving, the latest shows.
  await page.mouse.move(over.x + over.width * 0.3, over.y + over.height / 2);
  assert.notEqual(await time(), stepped);
  await page.mouse.move(2, 2);
  assert.equal(await time(), latest);
  assert.deepEqual(errors, []);
  await close();
});

test("A chart that goes away with the keyboard on it lets go of the page's other charts", async () => {
  const { page, errors, close } = await open('/vm/harbor', { height: 1600, init: () => localStorage.setItem('range', '24h') });
  await page.getByRole('slider').nth(3).waitFor();
  const time = () => page.locator('.chart').first().locator('.u-legend .u-series').first().locator('.u-value').textContent();
  const latest = await time();
  await page.locator('.line', { has: page.locator('.name', { hasText: /^app/ }) }).first().click();
  const memory = page.locator('section.detail').getByRole('slider', { name: 'Memory chart, harbor-app-1, the last 24 h' });
  await memory.focus();
  await page.keyboard.press('PageDown');
  assert.notEqual(await time(), latest);
  // Another tab is chosen without the focus being moved first: WebKit says nothing of it leaving.
  await page.locator('section.detail').getByRole('tab', { name: 'logs' }).evaluate((el) => el.click());
  await memory.waitFor({ state: 'detached' });
  assert.equal(await time(), latest);
  assert.deepEqual(errors, []);
  await close();
});

test('The small charts say their range in figures, not again what is beside them, and are no Tab stops', async () => {
  const { page, errors, close } = await open('/containers', { height: 1400, init: () => localStorage.setItem('range', '24h') });
  const labels = (selector) => page.locator(selector).evaluateAll((els) => els.map((el) => el.getAttribute('aria-label')));
  const line = page.locator('.line', { has: page.locator('.name', { hasText: /^frontend/ }) }).first();
  await line.locator('.sketch:not(.empty)').waitFor();
  await line.locator('.share:not(.empty)').waitFor();
  assert.match((await labels('.line .share'))[0], /^Memory, the last 24 h: this container [\d.]+ [MG]iB on average, of the VM's [\d.]+ GiB$/);
  assert.match((await labels('.project .share'))[0], /^Memory, the last 24 h: this project [\d.]+ [MG]iB on average, of the VM's [\d.]+ GiB$/);
  assert.match(await line.locator('.sketch').getAttribute('aria-label'), /^CPU, the last 24 h: [\d.]+ on average, [\d.]+ at its highest, of 8 cores$/);
  // A VM's heading says its memory's peak in words beside the chart, and not its CPU's.
  const head = page.locator('.vm-head').first();
  assert.match(await head.innerText(), /peak [\d.]+ GiB in 24 h/);
  assert.match(await head.locator('.sketch').first().getAttribute('aria-label'), /^Memory, the last 24 h: [\d.]+ GiB on average, of [\d.]+ GiB$/);
  assert.match(await head.locator('.sketch').nth(1).getAttribute('aria-label'), /^CPU, the last 24 h: [\d.]+ on average, [\d.]+ at its highest, of \d+ cores$/);
  assert.equal(await page.locator('.sketch[tabindex], .share[tabindex], .sketch [tabindex], .share [tabindex]').count(), 0);
  await page.goto(`${base}/`);
  await page.locator('article .sketch:not(.empty)').nth(2).waitFor();
  const [memory, , disk] = await labels('article .sketch');
  assert.match(memory, /^Memory, the last 24 h: [\d.]+ GiB on average, [\d.]+ GiB at its highest, of [\d.]+ GiB$/);
  assert.match(disk, /^Disk, the last 24 h: [\d.]+ GiB on average(, [\d.]+ GiB| and) at its highest, of [\d.]+ GiB$/);
  assert.deepEqual(errors, []);
  await close();
});

test("A container's memory is drawn against its VM or its own limit, its peak from the last 24 hours", async () => {
  const { page, errors, close } = await open('/containers', { height: 1400 });
  const line = (name) => page.locator('.line', { has: page.locator('.name', { hasText: new RegExp(`^${name}`) }) }).first();
  const memory = (name) => line(name).locator('.said').first();
  // warehouse was restarted three minutes ago after growing to about 18 GiB: its cgroup's peak
  // started again, but the line says the peak of its last 24 hours, from the history.
  await line('warehouse').locator('.share:not(.empty)').waitFor();
  await page.waitForFunction(() => /in 24 h/.test(document.body.innerText));
  assert.match(await memory('warehouse').innerText(), /^\d+\.\d MiB of VM\npeak 1[78]\.\d GiB in 24 h$/);
  const bar = await line('warehouse').locator('.bar').first().getAttribute('aria-label');
  assert.match(bar, /^Memory \d+\.\d MiB now, \d+\.\d MiB of it the processes' own memory, the rest file cache and kernel memory, most of which the VM can reclaim; peak 1[78]\.\d GiB in the last 24 h, 300\.0 MiB since it started 3 min ago; full width is the VM's 48\.0 GiB$/);
  // The figure is podman's; the bar's strongest part, inside it, is the processes' own memory.
  const [fill, own] = await Promise.all(['.fill', '.own'].map((s) => line('warehouse').locator(`.bar ${s}`).first().evaluate((el) => el.getBoundingClientRect().width)));
  assert.ok(own > 0 && own < fill, `the processes' own ${own}px inside the figure's ${fill}px`);
  // Where it ends inside the figure, a notch like the quarters' parts it from the rest: in dark mode the
  // two are close in lightness.
  const [ownBox, cut] = await Promise.all(['.own', '.notch.cut'].map((s) => line('warehouse').locator(`.bar ${s}`).first().boundingBox()));
  assert.ok(Math.abs(cut.x + cut.width / 2 - (ownBox.x + ownBox.width)) < 1, `the notch at ${cut.x}px, the processes' own ending at ${ownBox.x + ownBox.width}px`);
  // It moves with the part it ends, as the bar's widths do, rather than jumping ahead of it.
  const moves = await line('warehouse').locator('.bar .notch.cut').first().evaluate((el) => [getComputedStyle(el).transitionProperty, getComputedStyle(el).transitionDuration]);
  assert.deepEqual(moves, ['left', '0.4s']);
  // harbor's app has a limit of its own: its bar is that wide, and it's past three quarters of it.
  assert.match(await memory('app').innerText(), /^\d+\.\d MiB of 1\.0 GiB limit\npeak \d+\.\d MiB in 24 h$/);
  assert.match(await line('app').locator('.bar').first().getAttribute('aria-label'), /full width is its 1\.0 GiB limit$/);
  assert.equal(await memory('app').locator('strong').evaluate((el) => el.classList.contains('hot')), true);
  // Hovering the chart above the bar reads the column under the pointer: its stretch, the most this
  // container and its VM held in it, and this container's peak in the range.
  const chart = await line('warehouse').locator('.share').boundingBox();
  await page.mouse.move(chart.x + chart.width * 0.97, chart.y + chart.height / 2);
  assert.match(await page.getByRole('tooltip').innerText(), /^Memory, \d\d:\d\d–\d\d:\d\d\s+of the VM's 48\.0 GiB\nThis container's highest in these 14 min\n1\d\.\d GiB\n\d+ % of the VM\nThe VM's highest in these 14 min\n\d+\.\d GiB\nin use\nThis container's peak in the last 24 h\n/);
  await page.mouse.move(0, 0);
  assert.equal(await page.getByRole('tooltip').count(), 0);
  // Its detail measures it against itself over the app's range.
  await line('warehouse').click();
  const self = page.locator('section.detail .self');
  await self.waitFor();
  await still(page);
  assert.match(await self.innerText(), /^It uses less than a quarter of its peak in the last 24 h\.\n+\d+\.\d MiB now · peak 1[78]\.\d GiB in the last 24 h, 300\.0 MiB since it started 3 min ago\n+\d+\.\d MiB of the \d+\.\d MiB is the processes' own memory; the rest is file cache and kernel memory, most of which the VM can reclaim\.$/);
  assert.deepEqual(errors, []);
  await close();
});

test("An open container's charts show their latest measurement, and keep up with time", async () => {
  const { page, errors, close } = await open('/containers', { height: 1400 });
  // A range up to 6 h follows live; a longer one is fetched once, as it's chosen.
  await page.getByRole('group', { name: 'Time range' }).getByRole('button', { name: '1 h' }).click();
  await page.locator('.line', { has: page.locator('.name', { hasText: /^frontend/ }) }).first().click();
  const chart = page.locator('section.detail .chart').first();
  await chart.locator('.u-over').waitFor();
  const time = chart.locator('.u-legend .u-series').first().locator('.u-value');
  // Not hovered, the legend reads the newest sample rather than a dash.
  await page.waitForFunction((el) => el.textContent !== '–', await time.elementHandle());
  const before = await time.textContent();
  // Two minutes on, the open detail has fetched again and its newest sample is later.
  await page.clock.setFixedTime(new Date(NOW.getTime() + 2 * 60_000));
  await page.waitForFunction(({ el, was }) => el.textContent !== was && el.textContent !== '–', { el: await time.elementHandle(), was: before }, { timeout: 15_000 });
  assert.deepEqual(errors, []);
  await close();
});

test("Tooltips show after a short rest, not the browser's slow ones, and screen readers keep them", async () => {
  const { page, errors, close } = await open('/');
  const history = page.locator('.status span', { hasText: 'history' });
  await history.waitFor();
  const box = await history.boundingBox();
  await page.mouse.move(box.x + 5, box.y + box.height / 2);
  await page.waitForTimeout(100);
  assert.equal(await page.locator('[role=tooltip]').count(), 0, 'not while the pointer only passes');
  const tip = page.locator('[role=tooltip]');
  await tip.waitFor({ timeout: 1000 });
  assert.match(await tip.textContent(), /Metrics history on disk/);
  // The browser's own would show too, a second later: its title is emptied, kept for screen readers.
  assert.equal(await history.getAttribute('title'), '');
  assert.match(await history.getAttribute('aria-description'), /Metrics history on disk/);
  // Off it, the tooltip goes.
  await page.mouse.move(2, 2);
  await tip.waitFor({ state: 'detached', timeout: 1000 });
  assert.deepEqual(errors, []);
  await close();
});

test('One time range for the whole app, chosen in the masthead and kept for next time', async () => {
  const { page, errors, close } = await open('/containers', { height: 1400 });
  const ranges = page.getByRole('group', { name: 'Time range' });
  // allInnerTexts doesn't wait: on a slow machine the picker may not be drawn yet.
  const chosen = async () => {
    await ranges.locator('button[aria-pressed="true"]').first().waitFor();
    return ranges.locator('button[aria-pressed="true"]').allInnerTexts();
  };
  // 24 h on first run.
  assert.deepEqual(await chosen(), ['24 h']);
  await page.waitForFunction(() => /peak [^\n]+ in 24 h/.test(document.body.innerText));
  await ranges.getByRole('button', { name: '6 h' }).click();
  assert.deepEqual(await chosen(), ['6 h']);
  await page.waitForFunction(() => /peak [^\n]+ in 6 h/.test(document.body.innerText) && !/ in 24 h/.test(document.body.innerText));
  assert.match(await page.locator('main > .note').last().innerText(), /the tick is the peak in the last 6 h\./);
  // A VM's page follows it: its lines, charts and verdicts.
  await page.locator('header nav').getByRole('link', { name: 'VMs' }).click();
  await page.locator('article .name', { hasText: 'harbor' }).click();
  await page.getByRole('heading', { level: 1, name: /judging by the last 6 h\.$/ }).waitFor();
  assert.deepEqual(await chosen(), ['6 h']);
  await page.waitForFunction(() => /peak [^\n]+ in 6 h/.test(document.querySelector('.containers')?.innerText ?? ''));
  assert.match(await page.locator('figure', { hasText: 'CPU' }).first().innerText(), /the last 6 h/);
  // Kept across a reload, as across a restart.
  await page.reload();
  await page.getByRole('heading', { level: 1, name: /judging by the last 6 h\.$/ }).waitFor();
  assert.deepEqual(await chosen(), ['6 h']);
  // Only where there is history to range over.
  for (const tab of ['Images', 'Volumes', 'Settings']) {
    await page.locator('header nav').getByRole('link', { name: tab }).click();
    await page.waitForURL(`**/${tab.toLowerCase()}`);
    await page.getByRole('heading', { level: 1 }).waitFor();
    assert.equal(await ranges.count(), 0, `no range on ${tab}`);
  }
  await page.locator('header nav').getByRole('link', { name: 'VMs' }).click();
  await page.locator('article').first().waitFor();
  assert.deepEqual(await chosen(), ['6 h']);
  assert.match(await page.locator('.fleet > .note').innerText(), /^Above each bar: the last 6 h,/);
  assert.deepEqual(errors, []);
  await close();
});

test("Arriving from an OOM badge widens the app's range to reach the latest kill", async () => {
  const { page, errors, close } = await open('/containers');
  const ranges = page.getByRole('group', { name: 'Time range' });
  await ranges.getByRole('button', { name: '1 h' }).click();
  await page.locator('header nav').getByRole('link', { name: 'VMs' }).click();
  await page.locator('article', { hasText: 'harbor' }).getByRole('link', { name: '1 OOM' }).click();
  // The kill three hours ago, the stall two: the shortest range holding both is 6 h.
  await page.getByText('in the last 6 h, newest first').waitFor();
  assert.deepEqual(await ranges.locator('button[aria-pressed="true"]').allInnerTexts(), ['6 h']);
  assert.deepEqual(errors, []);
  await close();
});

test("A failed lookup of the latest kill is said, and the verdicts don't wait on it", async () => {
  // In the last hour harbor neither killed nor stalled, so its page asks when it last did; that fails.
  const { page, errors, close } = await open('/vm/harbor', {
    init: () => {
      localStorage.setItem('range', '1h');
      window.__fakeLatestKillFails = true;
    },
  });
  await page.locator('#oom .error', { hasText: 'the store could not be read' }).waitFor();
  const memory = page.locator('figure', { hasText: 'Memory' }).first().locator('.verdict');
  await page.waitForFunction((el) => !/Collecting history/.test(el.textContent), await memory.elementHandle());
  assert.deepEqual(errors, []);
  await close();
});

test("An earlier range's kills and stalls aren't shown under the range chosen since", async () => {
  // The 24 h answer is slow, the 1 h answers slower: choosing 1 h while 24 h is on its way has
  // the 24 h answer land first, after the range has changed.
  const { page, errors, close } = await open('/vm/harbor', {
    height: 1400,
    init: () => {
      localStorage.setItem('range', '24h');
      window.__fakeOomDelay = ({ from, to, limit }) => (limit === 1 ? 0 : to - from > 12 * 3_600_000 ? 1500 : 3000);
    },
  });
  await page.getByRole('group', { name: 'Time range' }).getByRole('button', { name: '1 h' }).click();
  // Past the 24 h answer, before the 1 h one: harbor's kill (3 h ago) and stall (2 h ago) are
  // outside the last hour, so nothing may be listed as in it.
  await page.waitForTimeout(2200);
  assert.equal(await page.locator('#oom tbody tr').count(), 0, "the 24 h answer's rows under 1 h");
  assert.doesNotMatch(await page.locator('main').innerText(), /in the last hour, newest first/);
  // Once the 1 h answer lands: none in it, and when the latest was.
  await page.getByText(/None in the last hour; the latest was/).waitFor({ timeout: 10_000 });
  assert.deepEqual(errors, []);
  await close();
});

test("A range whose lookup fails says so, without listing the previous range's kills as its own", async () => {
  const { page, errors, close } = await open('/vm/harbor', {
    height: 1400,
    init: () => {
      localStorage.setItem('range', '24h');
      // Every lookup of an hour's kills fails; 24 h's work.
      window.__fakeOomFails = ({ from, to, limit }) => limit !== 1 && to - from < 2 * 3_600_000;
    },
  });
  await page.locator('#oom tbody tr').first().waitFor();
  await page.getByRole('group', { name: 'Time range' }).getByRole('button', { name: '1 h' }).click();
  await page.locator('#oom .error', { hasText: 'the store could not be read' }).waitFor();
  assert.equal(await page.locator('#oom tbody tr').count(), 0, "the 24 h rows listed under 1 h");
  assert.doesNotMatch(await page.locator('main').innerText(), /in the last hour, newest first/);
  assert.deepEqual(errors, []);
  await close();
});

test("The kill count waits for the range just chosen rather than count the previous one's", async () => {
  const { page, errors, close } = await open('/vm/harbor', {
    height: 1400,
    init: () => {
      localStorage.setItem('range', '24h');
      // The hour's answers come late; the day's at once.
      window.__fakeOomDelay = ({ from, to, limit }) => (limit !== 1 && to - from < 2 * 3_600_000 ? 3000 : 0);
    },
  });
  const pressure = page.locator('figure', { hasText: 'Pressure' }).first().locator('.stats');
  await page.waitForFunction((el) => /\b1\s*OOM kill in/.test(el.innerText), await pressure.elementHandle());
  await page.getByRole('group', { name: 'Time range' }).getByRole('button', { name: '1 h' }).click();
  await page.waitForTimeout(800);
  assert.doesNotMatch(await pressure.innerText(), /\b1\s*OOM kill in/, "the day's kill counted as the hour's");
  await page.waitForFunction((el) => /\b0\s*OOM kills in/.test(el.innerText), await pressure.elementHandle(), { timeout: 10_000 });
  assert.deepEqual(errors, []);
  await close();
});

test("An open container's kill markers are only the range's own", async () => {
  const { page, errors, close } = await open('/vm/harbor', {
    height: 1600,
    init: () => {
      localStorage.setItem('range', '24h');
      // A week's lookups fail; a day's work.
      window.__fakeOomFails = ({ from, to, limit }) => limit !== 1 && to - from > 2 * 24 * 3_600_000;
    },
  });
  await page.locator('#oom tbody tr').first().waitFor();
  // app's kill, three hours ago, is marked on its memory chart.
  await page.locator('.line', { has: page.locator('.name', { hasText: /^app/ }) }).first().click();
  const memory = page.locator('section.detail .chart').first();
  await page.waitForFunction((el) => el.dataset.markers === '1', await memory.elementHandle());
  // Over a week whose lookup failed, it isn't kept as if it were all the week held.
  await page.getByRole('group', { name: 'Time range' }).getByRole('button', { name: '7 days' }).click();
  await page.locator('#oom .error', { hasText: 'the store could not be read' }).waitFor();
  assert.equal(await memory.getAttribute('data-markers'), '0');
  assert.deepEqual(errors, []);
  await close();
});

test("A VM's charts show the range chosen last, however late an earlier range's answer lands", async () => {
  const { page, errors, close } = await open('/vm/harbor', { height: 1400, init: () => localStorage.setItem('range', '24h') });
  const memory = page.locator('figure', { hasText: 'Memory' }).first().locator('.chart');
  const DAY = 24 * 3_600_000;
  const span = async () => Number(await memory.getAttribute('data-span'));
  await page.waitForFunction((el) => Number(el.dataset.span) > 20 * 3_600_000, await memory.elementHandle());
  // A week's answer comes late, and spans the week (the invented history is shorter); choosing a
  // week, then a day again, has it land after the day's.
  await page.evaluate(() => {
    window.__fakeSeries = ({ from, to }, answer) => {
      if (to - from <= 2 * 24 * 3_600_000) return answer;
      const step = (to - from) / Math.max(1, answer.ts.length - 1);
      const week = { ...answer, ts: answer.ts.map((_, i) => Math.round(from + i * step)) };
      return new Promise((resolve) => setTimeout(() => resolve(week), 1500));
    };
  });
  const ranges = page.getByRole('group', { name: 'Time range' });
  await ranges.getByRole('button', { name: '7 days' }).click();
  await ranges.getByRole('button', { name: '24 h' }).click();
  await page.waitForTimeout(2500);
  assert.ok((await span()) < 2 * DAY, `the memory chart spans ${((await span()) / DAY).toFixed(1)} days under 24 h`);
  assert.deepEqual(errors, []);
  await close();
});

test("A VM's page never shows the previous VM's summary, even when its own fails", async () => {
  const { page, errors, close } = await open('/vm/harbor', { height: 1400, init: () => localStorage.setItem('range', '24h') });
  const memoryStats = page.locator('figure', { hasText: 'Memory' }).first().locator('.stats');
  await page.waitForFunction((el) => /7\.4 GiB\s*peak in 24 h/.test(el.innerText), await memoryStats.elementHandle());
  // Every summary from now on fails; go to another VM on the same page.
  await page.evaluate(() => (window.__fakeSummary = () => { throw new Error('the store could not be read'); }));
  await page.getByRole('link', { name: 'All VMs' }).click();
  await page.locator('article .name', { hasText: 'atlas' }).click();
  await page.getByRole('heading', { level: 1, name: /^atlas/ }).waitFor();
  await page.waitForTimeout(800);
  assert.doesNotMatch(await memoryStats.innerText(), /7\.4 GiB/, "harbor's peak shown on atlas's page");
  assert.match(await memoryStats.innerText(), /–\s*peak in 24 h/);
  assert.deepEqual(errors, []);
  await close();
});

test("A range whose charts fail to load shows none, not the previous range's", async () => {
  const { page, errors, close } = await open('/vm/harbor', { height: 1400, init: () => localStorage.setItem('range', '24h') });
  const memory = page.locator('figure', { hasText: 'Memory' }).first().locator('.chart');
  await page.waitForFunction((el) => Number(el.dataset.span) > 0, await memory.elementHandle());
  // A week's series fails.
  await page.evaluate(() => {
    window.__fakeSeries = ({ from, to }, answer) => {
      if (to - from > 2 * 24 * 3_600_000) throw new Error('the store could not be read');
      return answer;
    };
  });
  await page.getByRole('group', { name: 'Time range' }).getByRole('button', { name: '7 days' }).click();
  await page.waitForFunction((el) => el.dataset.span === '0', await memory.elementHandle(), { timeout: 5000 });
  assert.deepEqual(errors, []);
  await close();
});

// The app as Tauri serves a built one, under the policy in tauri.conf.json (tauri-csp.mjs): every
// page draws, moves and opens what it should without the policy refusing anything, while what an
// injected script would do (run inline code, reach a server) is refused.
test("Every page runs under the app's Content Security Policy, which refuses an injected script", async () => {
  const policy = await configuredPolicy(join(root, 'src-tauri/tauri.conf.json'));
  assert.ok(policy, 'tauri.conf.json sets no Content Security Policy');
  const served = await serveAsTauri(join(root, 'build'), policy);
  const context = await browser.newContext({ viewport: { width: 1320, height: 900 }, locale: 'en-GB', timezoneId: 'UTC' });
  try {
    // The clock first, as open() has it: the fake backend reads the time as it loads.
    await context.clock.setFixedTime(NOW);
    await context.addInitScript({ path: join(root, 'e2e-ui/fake-backend.js') });
    await context.addInitScript(() => {
      window.__refused = [];
      window.addEventListener('securitypolicyviolation', (e) => window.__refused.push(`${e.effectiveDirective} refused ${e.blockedURI || 'inline'}: ${e.sample}`), true);
    });
    const visit = async (path, use) => {
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(String(e)));
      page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
      const response = await page.goto(served.base + path);
      assert.match(response.headers()['content-security-policy'], /script-src 'self' 'sha256-/, 'the inline scripts are hashed into the policy');
      await use(page, errors);
      await page.waitForTimeout(300);
      assert.deepEqual(await page.evaluate(() => window.__refused), [], `${path}: what the policy refused`);
      assert.deepEqual(errors, [], path);
      await page.close();
    };
    await visit('/', async (page, errors) => {
      // The page's own inline scripts ran (the theme's, and SvelteKit's start), its fonts and styles are in.
      await page.locator('article .sketch:not(.empty)').first().waitFor();
      await page.evaluate(() => document.fonts.ready);
      assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('a.name')).fontFamily.includes('Newsreader')), true);
      // A bar's card, placed by an inline style.
      await page.locator('article .meter').first().locator('.bar').hover();
      await page.locator('[role=tooltip]').first().waitFor();
      // What an injected script would do is refused, and said (the refusals are reported a moment later).
      const tried = await page.evaluate(async () => {
        const s = document.createElement('script');
        s.textContent = 'window.__ran = true';
        document.head.append(s);
        const fetched = await fetch('https://example.com/').then(() => 'fetched', () => 'refused');
        return { ran: window.__ran ?? false, fetched };
      });
      assert.deepEqual(tried, { ran: false, fetched: 'refused' });
      await page.waitForFunction(() => window.__refused.length >= 2);
      const refused = await page.evaluate(() => window.__refused.splice(0).map((r) => r.split(' ')[0]));
      assert.deepEqual(refused.map((d) => d.replace(/-elem$/, '')).sort(), ['connect-src', 'script-src']);
      assert.deepEqual(errors.splice(0).filter((e) => !/Content Security Policy|ERR_BLOCKED_BY_CSP/.test(e)), []);
    });
    await visit('/vm/harbor', async (page) => {
      // uPlot's charts, a container's detail unfolding, its charts and log.
      await page.locator('.uplot').first().waitFor();
      await page.locator('.line').first().click();
      await page.locator('.detail .uplot').first().waitFor();
      await page.locator('.detail').getByRole('tab', { name: 'logs', exact: true }).click();
      await page.locator('.ln').first().waitFor();
    });
    await visit('/containers', async (page) => {
      await page.locator('.line').first().waitFor();
      await page.locator('section .head button, section [aria-expanded]').first().click();
    });
    await visit('/volumes', async (page) => {
      await volumesMeasured(page);
      await page.locator('.line', { has: page.locator('.name', { hasText: /^atlas_pgdata$/ }) }).first().click();
      await (await unfolded(page, page.locator('section.detail').getByRole('button', { name: 'postgresql.conf' }))).click();
      await page.locator('section.detail pre').waitFor();
    });
    await visit('/images', (page) => page.locator('.line').first().waitFor());
    await visit('/settings', (page) => page.getByRole('heading', { level: 1 }).waitFor());
    // The popover's hatched patterns.
    await visit('/menubar?tab=mem', (page) => page.locator('svg path.band.vm').first().waitFor());
  } finally {
    await context.close();
    await served.close();
  }
});

// ---- Keyboard and screen readers (#28, docs/accessibility.md) ----

test('A labelled element keeps its tooltip as its description once the pointer has shown it', async () => {
  const { page, errors, close } = await open('/');
  const ranges = page.getByRole('group', { name: 'Time range' });
  const said = 'Every chart, peak and verdict in the app is over this range';
  assert.equal(await ranges.getAttribute('title'), said);
  await ranges.hover();
  await page.locator('[role=tooltip]').waitFor({ timeout: 1000 });
  assert.equal(await ranges.getAttribute('title'), '');
  assert.equal(await ranges.getAttribute('aria-description'), said);
  // Labelled by another element: a tooltip that says the same isn't said again, one that says more is.
  await page.evaluate(() => document.body.insertAdjacentHTML('beforeend',
    '<p style="position:fixed;bottom:0"><span id="t-name">harbor</span><span id="t-long">harbor\n   running</span><button id="t-same" aria-labelledby="t-name" title="harbor">a</button><button id="t-more" aria-labelledby="t-name" title="harbor, running">b</button><button id="t-wrapped" aria-labelledby="t-long" title="harbor running">c</button></p>'));
  // The label's text as a screen reader says it, its spaces and line breaks one space.
  for (const [id, described] of [['t-same', null], ['t-more', 'harbor, running'], ['t-wrapped', null]]) {
    await page.locator(`#${id}`).hover();
    await page.locator('[role=tooltip]').waitFor({ timeout: 1000 });
    assert.equal(await page.locator(`#${id}`).getAttribute('aria-description'), described, id);
  }
  assert.deepEqual(errors, []);
  await close();
});

test("A tooltip's text goes or changes with what it's about, for screen readers too, whether it's open or was once", async () => {
  const { page, errors, close } = await open('/images');
  const tip = page.locator('[role=tooltip]');
  const users = page.locator('.line', { has: page.locator('.name', { hasText: 'harbor-devbox' }) }).first().locator('.users');
  await users.hover();
  await tip.waitFor({ timeout: 1000 });
  assert.equal(await tip.textContent(), 'Used by harbor-devbox');
  assert.equal(await users.getAttribute('aria-description'), 'Used by harbor-devbox');
  // A second container of the image: said at once, the pointer resting where it was.
  const containers = (change) => page.evaluate((change) => {
    window.__fakeAnswer = (cmd, args, answer) => cmd !== 'snapshot' ? answer : {
      ...answer,
      vms: answer.vms.map((v) => (v.instance.name !== 'harbor' ? v : {
        ...v,
        containers: v.containers.flatMap((c) => (c.name !== 'harbor-devbox' ? [c] : change === 'gone' ? [] : [c, { ...c, id: 'f'.repeat(64), name: 'second' }])),
      })),
    };
  }, change);
  await containers('two');
  await page.waitForFunction(() => document.querySelector('[role=tooltip]')?.textContent === 'Used by harbor-devbox, second', null, { timeout: 5000 });
  assert.equal(await users.getAttribute('aria-description'), 'Used by harbor-devbox, second');
  // Put away, it's still right for a screen reader: one container again, then none.
  await page.mouse.move(2, 2);
  await tip.waitFor({ state: 'detached', timeout: 1000 });
  await page.evaluate(() => (window.__fakeAnswer = undefined));
  const described = (el, said) => page.waitForFunction(([el, said]) => el.getAttribute('aria-description') === said, [el, said], { timeout: 5000 });
  const el = await users.elementHandle();
  await described(el, 'Used by harbor-devbox');
  await users.hover();
  await tip.waitFor({ timeout: 1000 });
  await containers('gone');
  await tip.waitFor({ state: 'detached', timeout: 5000 });
  await described(el, null);
  assert.equal(await users.getAttribute('data-tip'), null);
  await page.mouse.move(2, 2);
  await users.hover();
  await page.waitForTimeout(400);
  assert.equal(await tip.count(), 0, 'and it stays gone');
  // Changed and pointed at again at once, before the change is heard: the new text is kept.
  const kept = await page.evaluate(async () => {
    document.body.insertAdjacentHTML('beforeend', '<span id="t-at-once" title="before">a</span>');
    const el = document.getElementById('t-at-once');
    const point = () => el.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 5, clientY: 5 }));
    point();
    await new Promise((r) => setTimeout(r));
    el.title = 'after';
    point();
    await new Promise((r) => setTimeout(r));
    return [el.dataset.tip, el.getAttribute('aria-description')];
  });
  assert.deepEqual(kept, ['after', 'after']);
  assert.deepEqual(errors, []);
  await close();
});

// The key that goes to the next control. On a Mac, WebKit's Tab alone skips buttons and links, as
// Safari's does; Option+Tab never does (nor Tab with the Mac's Keyboard navigation on).
const TAB = process.platform === 'darwin' ? 'Alt+Tab' : 'Tab';
const SHIFT_TAB = process.platform === 'darwin' ? 'Alt+Shift+Tab' : 'Shift+Tab';

// What has focus, by its label, else its text; BODY when nothing has.
const focused = (page) =>
  page.evaluate(() => {
    const el = document.activeElement;
    return !el || el === document.body ? 'BODY' : el.getAttribute('aria-label') ?? (el.labels?.[0] ?? el).textContent.trim();
  });

test("The popover's tabs are one Tab stop, chosen with the arrow keys, Home and End, each labelling its panel", async () => {
  const { page, errors, close } = await open('/menubar?tab=mem', { width: 396, height: 560 });
  const tab = (name) => page.getByRole('tab', { name });
  await page.locator('.legend .row[data-vm]').first().waitFor();
  await tab('Memory').focus();
  await page.keyboard.press('ArrowRight');
  assert.equal(await focused(page), 'CPU');
  assert.equal(await tab('CPU').getAttribute('aria-selected'), 'true');
  assert.equal(await page.getByRole('tabpanel', { name: 'CPU' }).count(), 1);
  await page.keyboard.press('End');
  assert.equal(await focused(page), 'Disk');
  await page.keyboard.press('ArrowRight');
  assert.equal(await focused(page), 'Memory', 'round from the end');
  await page.keyboard.press('ArrowLeft');
  assert.equal(await focused(page), 'Disk');
  await page.keyboard.press('Home');
  assert.equal(await focused(page), 'Memory');
  // Tab leaves the row for the panel, not the next tab.
  await page.keyboard.press(TAB);
  assert.notEqual(await page.evaluate(() => document.activeElement?.getAttribute('role')), 'tab');
  assert.deepEqual(errors, []);
  await close();
});

/**
 * The snapshot from now on with every VM's figures a little different each time, as a real one's are;
 * `window.__without` names a VM to leave out, and `window.__first` one to put above all the others.
 */
function restless(page) {
  return page.evaluate(() => {
    let n = 0;
    window.__fakeAnswer = (cmd, args, answer) => {
      if (cmd !== 'snapshot') return answer;
      n++;
      const moved = (v) => {
        const l = { ...v.latest };
        for (const k of ['mem_used', 'cpu_mc', 'host_mem', 'host_cpu_mc']) if (l[k] != null) l[k] *= 1 - (n % 7) / 50;
        if (v.instance.name === window.__first) Object.assign(l, { mem_total: 60 * 2 ** 30, host_mem: 50 * 2 ** 30 });
        return { ...v, latest: l };
      };
      return { ...answer, vms: answer.vms.filter((v) => v.instance.name !== window.__without).map(moved) };
    };
  });
}

/** What a screen reader is given at the focus: the list's name, and the item the arrows are at in it. */
const listed = (page) =>
  page.evaluate(() => {
    const list = document.activeElement;
    const id = list?.getAttribute('aria-activedescendant');
    const item = id ? document.getElementById(id) : null;
    return {
      role: list?.getAttribute('role'),
      name: list?.getAttribute('aria-label'),
      item: item && list.contains(item) && item.getAttribute('role') === 'option' ? item.getAttribute('aria-label') : null,
      selected: [...(list?.querySelectorAll('[role=option][aria-selected=true]') ?? [])].map((o) => o.id === id),
    };
  });

test("A capacity bar is one Tab stop, the arrow keys reading out its blocks as pointing at them does", async () => {
  const { page, errors, close } = await open('/');
  const memory = page.locator('.capacity', { hasText: 'Memory' });
  const bar = memory.getByRole('listbox');
  const line = async () => (await memory.locator('p').innerText()).replace(/\s+/g, ' ');
  await bar.waitFor();
  const whole = await line();
  assert.match(whole, /in use · .* allocated · 128\.0 GiB on this computer$/);
  // Every VM is there for a screen reader, with its figures, as items of a list.
  const names = await bar.getByRole('option').evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')));
  assert.equal(names.length, 5);
  assert.match(names[0], /^atlas: [\d.]+ GiB of [\d.]+ GiB$/);
  // Pointed at first, for what it says; then the same by keyboard.
  const pointed = [];
  for (let i = 0; i < names.length; i++) {
    await bar.locator('.block').nth(i).hover();
    pointed.push(await line());
  }
  await page.mouse.move(0, 0);
  assert.equal(await line(), whole);

  await tabTo(page, bar);
  assert.equal(await line(), pointed[0], 'it starts at the first block');
  assert.equal(await bar.locator('.block.over').count(), 1);
  assert.notEqual(await bar.evaluate((el) => getComputedStyle(el).outlineStyle), 'none', 'with a ring round the bar');
  const at = await listed(page);
  assert.equal(at.role, 'listbox');
  assert.match(at.name, /^Memory: [\d.]+ GiB in use, [\d.]+ GiB allocated, 128\.0 GiB on this computer$/);
  assert.equal(at.item, names[0]);
  assert.deepEqual(at.selected, [true]);
  for (let i = 1; i < names.length; i++) {
    await page.keyboard.press('ArrowRight');
    assert.equal(await line(), pointed[i]);
    assert.equal((await listed(page)).item, names[i]);
  }
  await page.keyboard.press('ArrowRight');
  assert.equal(await line(), pointed.at(-1), 'it stops at the end');
  await page.keyboard.press('Home');
  assert.equal(await line(), pointed[0]);
  await page.keyboard.press('End');
  assert.equal(await line(), pointed.at(-1));
  await page.keyboard.press('ArrowLeft');
  assert.equal(await line(), pointed.at(-2));
  // No tooltip over the line that says it already, or over the bar.
  await page.waitForTimeout(400);
  assert.equal(await page.locator('[role=tooltip]').count(), 0);
  // Tab goes on to the next bar, not the next block, and this one is as it was.
  await page.keyboard.press(TAB);
  assert.match(await page.evaluate(() => document.activeElement.getAttribute('aria-label')), /^CPU: /);
  assert.equal(await line(), whole);
  assert.equal(await bar.locator('.block.over').count(), 0);
  // A click only points, as before: no block stays picked once the pointer has left.
  await bar.locator('.block').nth(1).click();
  await page.mouse.move(0, 0);
  assert.equal(await line(), whole);
  assert.deepEqual(errors, []);
  await close();
});

test("A capacity bar keeps the keyboard's place by the VM as the figures change, silently, and goes on from where one that is gone was", async () => {
  const { page, errors, close } = await open('/');
  const memory = page.locator('.capacity', { hasText: 'Memory' });
  const bar = memory.getByRole('listbox');
  const shown = () => memory.locator('p strong').innerText();
  const order = () => bar.locator('.block').evaluateAll((els) => els.map((e) => e.getAttribute('aria-label').split(':')[0]));
  await bar.waitFor();
  const [first, second, third] = await order();
  await restless(page);
  await tabTo(page, bar);
  await page.keyboard.press('ArrowRight');
  assert.equal(await shown(), second);
  // The line follows the figures; what a screen reader is given at the focus doesn't change with them.
  const said = await listed(page);
  const lines = new Set();
  for (let i = 0; i < 12; i++) {
    lines.add(await memory.locator('p').innerText());
    assert.deepEqual(await listed(page), said);
    await page.waitForTimeout(250);
  }
  assert.ok(lines.size > 1, 'the figures in the line go on changing');
  // Another VM goes before it: still this one, and the arrows go by the order there is now.
  await page.evaluate((n) => (window.__first = n), third);
  await page.waitForFunction((n) => document.querySelector('.capacity .block').getAttribute('aria-label').startsWith(`${n}:`), third);
  assert.equal(await shown(), second);
  assert.deepEqual(await listed(page), said);
  await page.evaluate(() => (window.__first = null));
  await page.waitForFunction((n) => document.querySelector('.capacity .block').getAttribute('aria-label').startsWith(`${n}:`), first);
  // It goes: the line is the whole computer's again, the focus still on the bar, and the next arrow carries on from there.
  await page.evaluate((n) => (window.__without = n), second);
  await page.waitForFunction((n) => !document.querySelector('.capacity p').innerText.includes(n), second);
  assert.match(await memory.locator('p').innerText(), /allocated/);
  assert.equal((await listed(page)).role, 'listbox');
  assert.equal((await listed(page)).item, null);
  await page.keyboard.press('ArrowRight');
  assert.equal(await shown(), third);
  assert.deepEqual(errors, []);
  await close();
});

for (const dark of [false, true]) {
  test(`The popover's chart is one Tab stop, the arrow keys bringing each row and its band forward${dark ? ', dark' : ''}`, async () => {
    const { page, errors, close } = await open('/menubar?tab=mem', { dark, width: 396, height: 900 });
    const chart = page.getByRole('listbox');
    await page.locator('svg path.band.wired').waitFor();
    await page.locator('.row[data-app]').first().waitFor();
    const size = () => page.evaluate(() => [document.documentElement.scrollWidth, document.querySelector('.popover').getBoundingClientRect().height]);
    const before = await size();
    /** The band that's forward, and the row lit above its own breakdown. */
    const lit = () =>
      page.evaluate(() => ({
        bands: [...document.querySelectorAll('svg .band.hl')].map((b) => b.dataset.lit),
        rows: [...document.querySelectorAll('.legend .row.hl:not(.sub)')].map((r) => r.dataset.vm ? `vm:${r.dataset.vm}` : r.dataset.part),
      }));
    assert.deepEqual(await lit(), { bands: [], rows: [] });

    // After the ranges, before the footer's buttons: one stop for all of it.
    await tabTo(page, chart);
    const seen = [];
    for (let i = 0; i < 7; i++) {
      const { bands, rows } = await lit();
      assert.deepEqual(bands, rows, 'the row and its band');
      seen.push([...rows, (await listed(page)).item].join(' | '));
      if (i === 1) await shoot(page, `menubar-keyboard${dark ? '-dark' : ''}`);
      await page.keyboard.press('ArrowDown');
    }
    // Down the legend, the largest first: up the stack from the bottom.
    assert.deepEqual(seen.map((s) => s.replace(/[\d.]+ GiB/, 'N')), [
      'vm:atlas | atlas: N', 'vm:harbor | harbor: N', 'vm:lantern | lantern: N', 'vm:quill | quill: N', 'vm:ember | ember: N',
      'wired | wired (kernel, GPU and drivers): N', 'rest | everything else: N',
    ]);
    assert.deepEqual((await lit()).rows, ['rest'], 'it stops at the end');
    await page.keyboard.press('ArrowUp');
    assert.deepEqual((await lit()).rows, ['wired']);
    await page.keyboard.press('Home');
    assert.deepEqual((await lit()).rows, ['vm:atlas']);
    await page.keyboard.press('End');
    assert.deepEqual((await lit()).rows, ['rest']);
    assert.match((await listed(page)).name, /^Each VM's memory stacked over the last hour, wired memory/);
    // No tooltip over the legend it's about, and the ring neither moves anything nor is cut off.
    await page.waitForTimeout(400);
    assert.equal(await page.locator('[role=tooltip]').count(), 0);
    assert.deepEqual(await size(), before);
    const ring = await chart.evaluate((el) => {
      const [b, s] = [el.getBoundingClientRect(), getComputedStyle(el)];
      const out = parseFloat(s.outlineWidth) + parseFloat(s.outlineOffset);
      return { style: s.outlineStyle, left: b.left - out, right: innerWidth - b.right - out };
    });
    assert.notEqual(ring.style, 'none');
    assert.ok(ring.left >= 0 && ring.right >= 0, JSON.stringify(ring));

    await page.keyboard.press(TAB);
    assert.equal(await focused(page), 'Open Lima Desktop');
    assert.deepEqual(await lit(), { bands: [], rows: [] });
    assert.equal(await page.locator('svg.lit').count(), 0);
    assert.deepEqual(errors, []);
    await close();
  });
}

test("The popover's chart keeps the keyboard's place by the VM as the figures and the order change, silently, and the pointer still points", async () => {
  const { page, errors, close } = await open('/menubar?tab=mem', { width: 396, height: 900 });
  const chart = page.getByRole('listbox');
  await page.locator('svg path.band.wired').waitFor();
  const lit = () => page.locator('.legend .row.hl:not(.sub) .name').allInnerTexts();
  const rows = () => page.locator('.legend .row[data-vm] .name').allInnerTexts();
  await restless(page);
  await tabTo(page, chart);
  await page.keyboard.press('ArrowDown');
  assert.deepEqual(await lit(), ['harbor']);
  const said = await listed(page);
  const figures = new Set();
  for (let i = 0; i < 12; i++) {
    figures.add(await page.locator('.row[data-vm="harbor"] .fig').innerText());
    assert.deepEqual(await listed(page), said);
    await page.waitForTimeout(250);
  }
  assert.ok(figures.size > 1, 'the figures in the legend go on changing');
  // Another VM comes to use more: still harbor, one row further down.
  await page.evaluate(() => (window.__first = 'quill'));
  await page.waitForFunction(() => document.querySelector('.legend .row[data-vm]').dataset.vm === 'quill');
  assert.deepEqual(await lit(), ['harbor']);
  assert.deepEqual(await listed(page), said);
  const now = await rows();
  await page.keyboard.press('ArrowUp');
  assert.deepEqual(await lit(), [now[now.indexOf('harbor') - 1]]);
  // Pointing at a row brings that one forward instead; once the pointer has left, the keyboard's again, as its focus is still there.
  const kept = await lit();
  await page.locator('.row[data-part="rest"]').hover();
  assert.deepEqual(await lit(), ['everything else']);
  await page.mouse.move(1, 1);
  assert.deepEqual(await lit(), kept);
  // And a key takes over from a pointer left resting on a row.
  await page.locator('.row[data-part="rest"]').hover();
  await page.keyboard.press('Home');
  assert.deepEqual(await lit(), [now[0]]);
  // Shown again on another tab, a VM on both is said with that tab's figure once its history is in, and held as before.
  assert.match((await listed(page)).item, /^[a-z]+: [\d.]+ GiB$/);
  await page.evaluate(() => window.__fakeEmit('popover-shown', { tab: 'cpu', theme: 'light' }));
  await page.waitForFunction(() => document.querySelector('.legend .fig').innerText.includes('cores') && document.querySelector('svg .band.rest'));
  const cpu = await listed(page);
  assert.match(cpu.item, new RegExp(`^${now[0]}: [\\d.]+ cores$`));
  assert.match(cpu.name, /^Each VM's CPU/);
  await page.waitForTimeout(2500);
  assert.deepEqual(await listed(page), cpu);
  await page.evaluate(() => window.__fakeEmit('popover-shown', { tab: 'mem', theme: 'light' }));
  await page.locator('svg path.band.wired').waitFor();
  assert.match((await listed(page)).item, new RegExp(`^${now[0]}: [\\d.]+ GiB$`));
  assert.match((await listed(page)).name, /wired memory/);
  // Shown again on a tab without wired memory, nothing is left picked that isn't there.
  await page.keyboard.press('End');
  await page.keyboard.press('ArrowUp');
  assert.deepEqual(await lit(), ['wired']);
  await page.evaluate(() => window.__fakeEmit('popover-shown', { tab: 'cpu', theme: 'light' }));
  await page.waitForFunction(() => document.querySelector('.legend .fig').innerText.includes('cores') && document.querySelector('svg .band.rest'));
  assert.deepEqual(await lit(), []);
  assert.equal(await page.locator('svg.lit').count(), 0);
  assert.ok(await chart.evaluate((el) => el === document.activeElement), 'the focus stays');
  await page.keyboard.press('Home');
  assert.match((await listed(page)).item, /^[a-z]+: [\d.]+ cores$/);
  assert.deepEqual(errors, []);
  await close();
});

test("A container's detail's tabs say which is chosen, and the arrow keys choose another", async () => {
  const { page, errors, close } = await open('/containers', { height: 1400 });
  const line = page.locator('.line', { has: page.locator('.name', { hasText: /^frontend/ }) }).first();
  await line.locator('button.who').focus();
  await page.keyboard.press('Enter');
  const detail = page.locator('section.detail');
  await detail.waitFor();
  const tabs = detail.getByRole('tablist');
  assert.equal(await tabs.getByRole('tab', { name: 'metrics' }).getAttribute('aria-selected'), 'true');
  await tabs.getByRole('tab', { name: 'metrics' }).focus();
  await page.keyboard.press('ArrowRight');
  assert.equal(await focused(page), 'logs');
  assert.equal(await tabs.getByRole('tab', { name: 'logs' }).getAttribute('aria-selected'), 'true');
  await detail.getByRole('tabpanel', { name: 'logs' }).waitFor();
  assert.deepEqual(errors, []);
  await close();
});

test("An OOM kill's container is a button, so the keyboard opens its detail too, and goes on there", async () => {
  const { page, errors, close } = await open('/vm/harbor');
  const app = page.locator('#oom').getByRole('button', { name: 'app', exact: true });
  await app.focus();
  await page.keyboard.press('Enter');
  await page.locator('[id^="detail-"]').waitFor();
  // The detail is further down the page, brought into view: the focus goes with it, to its heading,
  // so Tab goes on into the detail, not back in the table.
  await page.waitForFunction(() => document.activeElement?.matches('section.detail h3'));
  await page.keyboard.press(TAB);
  assert.ok(await page.evaluate(() => !!document.activeElement?.closest('section.detail')), 'Tab goes on in the detail');
  // A removed container has no detail to open, so it isn't a button.
  assert.equal(await page.locator('#oom tbody tr:not(.clickable) button').count(), 0);
  assert.deepEqual(errors, []);
  await close();
});

test("A container's inspect output is a named region the keyboard reaches and scrolls, as WebKit won't on its own", async () => {
  const { page, errors, close } = await open('/containers', { height: 900 });
  await page.locator('.line', { has: page.locator('.name', { hasText: /^frontend/ }) }).first().click();
  const detail = page.locator('section.detail');
  await detail.getByRole('tab', { name: 'inspect' }).click();
  const region = detail.getByRole('region', { name: 'Inspect output' });
  await page.waitForFunction(() => document.querySelector('section.detail pre')?.textContent.length > 10);
  assert.equal(await region.getAttribute('tabindex'), '0');
  await region.focus();
  await page.keyboard.press('End');
  await page.waitForFunction(() => document.querySelector('section.detail pre').scrollTop > 0);
  assert.deepEqual(errors, []);
  await close();
});

test('Each list\'s search is labelled for what it searches, not only by its placeholder', async () => {
  for (const [path, label] of [['/containers', 'Search containers'], ['/images', 'Search images'], ['/volumes', 'Search volumes']]) {
    const { page, errors, close } = await open(path);
    const search = page.locator('input[type=search]');
    await search.waitFor();
    assert.equal(await search.getAttribute('aria-label'), label, path);
    assert.deepEqual(errors, []);
    await close();
  }
});

// ---- Keyboard: focus kept and returned ----

test('Each action button is named for what it acts on, its visible word first', async () => {
  const { page, errors, close } = await open('/containers');
  // 17 containers have a Stop: each says which.
  await page.getByRole('button', { name: 'Stop harbor-devbox', exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Stop', exact: true }).count(), 0);
  await page.getByRole('button', { name: 'Restart harbor-devbox', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Start atlas-devbox', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Remove atlas-devbox', exact: true }).waitFor();
  await page.goto(`${base}/`);
  await page.getByRole('button', { name: 'Stop harbor', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Restart harbor', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Delete harbor', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Start foundry', exact: true }).waitFor();
  // While it works, the name says so, as the button does.
  await page.getByRole('button', { name: 'Stop harbor', exact: true }).focus();
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: 'Stopping… harbor', exact: true }).waitFor();
  await page.goto(`${base}/volumes`);
  await page.getByRole('button', { name: 'Remove atlas_pgdata', exact: true }).waitFor();
  await page.goto(`${base}/images`);
  await page.getByText('atlas_frontend').first().waitFor();
  assert.equal(await page.getByRole('button', { name: 'Remove', exact: true }).count(), 0);
  await page.getByRole('button', { name: /^Remove localhost\/atlas_frontend/ }).first().waitFor();
  assert.deepEqual(errors, []);
  await close();
});

/** Waits for focus to come to rest on `name`, else fails saying where it is. */
async function focusComesTo(page, name, timeout = 3000) {
  const until = Date.now() + timeout;
  let now;
  while ((now = await focused(page)) !== name && Date.now() < until) await page.waitForTimeout(50);
  assert.equal(now, name);
}
// The snapshot from now on with `vm` stopped (`change` 'stop'), or one of its containers exited
// or shrunk to use far less memory (`change` [name, 'exited' | 'shrunk']).
function changeSnapshot(page, vm, change) {
  return page.evaluate(([vm, change]) => {
    const stopped = (v) => ({ instance: { ...v.instance, status: 'Stopped', podmanSocket: undefined }, latest: {}, containers: [] });
    const changed = {
      exited: (c) => ({ ...c, state: 'exited', status: 'Exited (0)', latest: {} }),
      shrunk: (c) => ({ ...c, latest: { ...c.latest, mem: c.latest.mem / 50 } }),
    };
    window.__fakeAnswer = (cmd, args, answer) => cmd !== 'snapshot' ? answer : {
      ...answer,
      vms: answer.vms.map((v) => {
        if (v.instance.name !== vm) return v;
        if (change === 'stop') return stopped(v);
        const [name, how] = change;
        return { ...v, containers: v.containers.map((c) => (c.name === name ? changed[how](c) : c)) };
      }),
    };
  }, [vm, change]);
}

test("A VM's Stop keeps focus while it works, and hands it to Start once the VM has stopped", async () => {
  // On the overview a stopped VM moves to the list below, its buttons drawn afresh there.
  const { page, errors, close } = await open('/');
  // A stop that takes a moment, as a real one does.
  await page.evaluate(() => (window.__fakeAnswer = (cmd, args, answer) => (cmd === 'vm_action' ? new Promise((r) => setTimeout(() => r(answer), 1000)) : answer)));
  await page.getByRole('button', { name: 'Stop harbor', exact: true }).focus();
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: 'Stopping… harbor', exact: true }).waitFor();
  await focusComesTo(page, 'Stopping… harbor');
  // Still a Tab stop while it works, but pressed again it does nothing more.
  assert.equal(await page.getByRole('button', { name: 'Stopping… harbor' }).getAttribute('aria-disabled'), 'true');
  await page.keyboard.press('Enter');
  assert.equal((await page.evaluate(() => window.__fakeCalls.filter((c) => c.cmd === 'vm_action'))).length, 1);
  await focusComesTo(page, 'Stop harbor');
  await changeSnapshot(page, 'harbor', 'stop');
  await focusComesTo(page, 'Start harbor');
  await page.keyboard.press(TAB);
  assert.equal(await focused(page), 'Delete harbor');
  // On its own page, the same buttons swap in place.
  await page.goto(`${base}/vm/lantern`);
  await page.getByRole('button', { name: 'Stop lantern', exact: true }).focus();
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: 'Stopping… lantern', exact: true }).waitFor();
  await focusComesTo(page, 'Stop lantern');
  await changeSnapshot(page, 'lantern', 'stop');
  await focusComesTo(page, 'Start lantern');
  // Focus put down by the user (a click on the page itself) stays down as the buttons change again.
  await page.evaluate(() => document.activeElement.blur());
  await page.evaluate(() => (window.__fakeAnswer = undefined));
  await page.getByRole('button', { name: 'Stop lantern', exact: true }).waitFor();
  assert.equal(await focused(page), 'BODY');
  assert.deepEqual(errors, []);
  await close();
});

test("A container's Stop keeps focus while it works and turns into Start, its line keeping its place while focus is in the list", async () => {
  const { page, errors, close } = await open('/containers');
  await page.getByRole('button', { name: 'Stop atlas-graph-api-1', exact: true }).focus();
  await page.keyboard.press('Enter');
  await focusComesTo(page, 'Stop atlas-graph-api-1');
  const at = async () => (await page.locator('.line .name').allInnerTexts()).indexOf('graph-api');
  const before = await at();
  // The largest first: shrunk, then stopped, it would move down, but not under the keyboard.
  await changeSnapshot(page, 'atlas', ['atlas-graph-api-1', 'shrunk']);
  await page.waitForTimeout(2500);
  assert.equal(await at(), before, 'its line stays put while focus is on it');
  assert.equal(await focused(page), 'Stop atlas-graph-api-1');
  await changeSnapshot(page, 'atlas', ['atlas-graph-api-1', 'exited']);
  await focusComesTo(page, 'Start atlas-graph-api-1');
  assert.equal(await at(), before);
  await page.keyboard.press(TAB);
  assert.equal(await focused(page), 'Remove atlas-graph-api-1');
  // Focus gone from the list (to its search), it takes its place among the stopped.
  await page.getByRole('searchbox', { name: 'Search containers' }).focus();
  await page.waitForFunction((before) => [...document.querySelectorAll('.line .name')].map((n) => n.innerText).indexOf('graph-api') > before, before);
  assert.deepEqual(errors, []);
  await close();
});

test('A Settings control keeps focus as what it chose is saved, and choices made at once are each saved', async () => {
  const { page, errors, close } = await open('/settings');
  await page.getByRole('heading', { level: 1 }).waitFor();
  const dark = page.getByRole('group', { name: 'Theme' }).getByRole('button', { name: 'Dark' });
  await dark.focus();
  await page.keyboard.press('Enter');
  await page.waitForFunction((el) => el.getAttribute('aria-pressed') === 'true', await dark.elementHandle());
  assert.equal(await focused(page), 'Dark');
  await page.getByRole('checkbox', { name: /Keep recording/ }).focus();
  await page.keyboard.press('Space');
  await page.waitForTimeout(400);
  assert.equal(await focused(page), 'Keep recording, in the menu bar');
  // Another theme, then the saved one again before the first is saved: the last choice is what's stored.
  const theme = (await settingsCome(page, () => true)).theme;
  const other = theme === 'light' ? 'Dark' : 'Light';
  const label = { system: 'System', light: 'Light', dark: 'Dark' }[theme];
  await page.getByRole('group', { name: 'Theme' }).evaluate((g, [a, b]) => {
    const press = (name) => [...g.querySelectorAll('button')].find((x) => x.textContent.trim() === name).click();
    press(a);
    press(b);
  }, [other, label]);
  await page.waitForTimeout(600);
  assert.equal((await settingsCome(page, () => true)).theme, theme);
  // Two at once, the second sent before the first is saved: neither is lost to the other.
  const boxes = page.locator('input[type=checkbox]');
  const was = await boxes.evaluateAll((bs) => bs.map((b) => b.checked));
  await boxes.evaluateAll((bs) => { bs.at(-1).click(); bs.at(-2).click(); });
  await page.waitForTimeout(600);
  // What's stored, not what the boxes show: a box shows its click even where the choice was dropped.
  const stored = await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('settings'));
  assert.deepEqual([stored.checkUpdates, stored.keepRunning], was.slice(-2).map((c) => !c).reverse());
  assert.deepEqual(errors, []);
  await close();
});

test('Refresh and Measure on Images and Volumes keep focus while they work', async () => {
  const { page, errors, close } = await open('/images', {
    // Lists that take a moment to come, as a busy VM's do.
    init: () => {
      window.__fakeAnswer = (cmd, args, answer) => (cmd === 'images' || cmd === 'volumes' ? new Promise((r) => setTimeout(() => r(answer), 300)) : answer);
    },
  });
  for (const path of ['/images', '/volumes']) {
    if (path !== '/images') await page.goto(base + path);
    const measure = page.getByRole('button', { name: 'Measure again' });
    await measure.waitFor();
    await measure.focus();
    await page.keyboard.press('Enter');
    await page.getByRole('button', { name: 'Measuring…' }).waitFor();
    await focusComesTo(page, 'Measure again');
    await page.getByRole('button', { name: 'Refresh', exact: true }).focus();
    await page.keyboard.press('Enter');
    await page.getByRole('button', { name: 'Refreshing…' }).waitFor();
    await focusComesTo(page, 'Refresh');
  }
  assert.deepEqual(errors, []);
  await close();
});

test("Closing a container's detail, an image's layers or a volume's files gives focus back to its line", async () => {
  const { page, errors, close } = await open('/containers');
  // Each line's button opens its detail with Enter, says which it controls, and takes focus back from its ✕.
  const opensAndCloses = async (name) => {
    const line = page.locator('.line', { has: page.locator('.name', { hasText: name }) }).first().locator('button.who');
    await line.focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction((el) => el.getAttribute('aria-expanded') === 'true', await line.elementHandle());
    const detail = page.locator(`[id="${await line.getAttribute('aria-controls')}"]`);
    await detail.waitFor();
    assert.ok(await detail.evaluate((el) => el.matches('section.detail')), 'it controls its detail');
    await detail.getByRole('button', { name: 'Close', exact: true }).focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelectorAll('section.detail').length === 0);
    assert.ok(await line.evaluate((el) => el === document.activeElement), `focus is back on ${name}'s line`);
    assert.equal(await line.getAttribute('aria-expanded'), 'false');
  };
  await opensAndCloses(/^frontend/);
  await page.goto(`${base}/vm/harbor`);
  await opensAndCloses(/^harbor-devbox/);
  await page.goto(`${base}/images`);
  await opensAndCloses('atlas_frontend');
  await page.goto(`${base}/volumes`);
  await opensAndCloses(/^atlas_pgdata$/);
  assert.deepEqual(errors, []);
  await close();
});

test('Escape in an open detail or on its line closes it, focus back on its line, and nothing does from elsewhere', async () => {
  const { page, errors, close } = await open('/containers');
  const line = (name) => page.locator('.line', { has: page.locator('.name', { hasText: name }) }).first();
  const opener = (name) => line(name).locator('button.who');
  const opens = async (name) => {
    await opener(name).focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction((el) => el.getAttribute('aria-expanded') === 'true', await opener(name).elementHandle());
    await still(page);
    return page.locator(`[id="${await opener(name).getAttribute('aria-controls')}"]`);
  };
  const expanded = (name) => opener(name).getAttribute('aria-expanded');
  const closesFrom = async (name, control) => {
    await control.focus();
    await page.keyboard.press('Escape');
    assert.equal(await expanded(name), 'false', `Escape closes ${name}`);
    assert.ok(await opener(name).evaluate((el) => el === document.activeElement), `focus is back on ${name}'s line`);
    await page.waitForFunction(() => document.querySelectorAll('section.detail').length === 0);
  };
  const frontend = /^frontend/;
  await closesFrom(frontend, (await opens(frontend)).getByRole('tab', { name: 'metrics' }));
  await opens(frontend);
  await closesFrom(frontend, opener(frontend));
  // From the line's other buttons too, the focus staying where it is.
  await opens(frontend);
  const stop = line(frontend).getByRole('button', { name: /^Stop / });
  await stop.focus();
  await page.keyboard.press('Escape');
  assert.equal(await expanded(frontend), 'false');
  assert.ok(await stop.evaluate((el) => el === document.activeElement), 'focus stays on Stop');
  // From elsewhere, another line too, it closes nothing.
  const detail = await opens(frontend);
  for (const elsewhere of [page.getByRole('checkbox', { name: 'running only' }), opener(/^graph-api/)]) {
    await elsewhere.focus();
    await page.keyboard.press('Escape');
    assert.equal(await expanded(frontend), 'true');
  }
  // In the log's search it clears the words, or does nothing, as a field's Escape does.
  await detail.getByRole('tab', { name: 'logs' }).focus();
  await page.keyboard.press('Enter');
  await detail.locator('.ln').first().waitFor();
  const search = detail.getByRole('searchbox', { name: 'Search the log' });
  await search.fill('error');
  for (let i = 0; i < 2; i++) {
    await page.keyboard.press('Escape');
    assert.equal(await expanded(frontend), 'true', "a field's Escape is its own");
  }
  // The log's full window closes, and the detail it came from doesn't close with it.
  await detail.getByRole('button', { name: 'Full window' }).focus();
  await page.keyboard.press('Enter');
  const win = page.getByRole('dialog', { name: /frontend-1's log$/ });
  await win.waitFor();
  await page.keyboard.press('Escape');
  await win.waitFor({ state: 'hidden' });
  await focusComesTo(page, 'Full window');
  assert.equal(await expanded(frontend), 'true', 'only the window closes');
  // A tooltip goes first.
  await tabTo(page, detail.getByRole('button', { name: 'Full window' }));
  await page.locator('[role=tooltip]').waitFor({ timeout: 1000 });
  await page.keyboard.press('Escape');
  assert.equal(await expanded(frontend), 'true', 'the tooltip goes first');
  await page.keyboard.press('Escape');
  assert.equal(await expanded(frontend), 'false');
  // A VM's page alike.
  await page.goto(`${base}/vm/harbor`);
  await closesFrom(/^harbor-devbox/, (await opens(/^harbor-devbox/)).getByRole('tab', { name: 'metrics' }));
  // A volume's files too.
  await page.goto(`${base}/volumes`);
  await volumesMeasured(page);
  const files = await opens(/^atlas_pgdata$/);
  await closesFrom(/^atlas_pgdata$/, files.getByRole('button', { name: 'pg_wal/' }));
  // In an image's layers, a layer's files close first, the focus back on their step; then the layers.
  await page.goto(`${base}/images`);
  const layers = await opens('atlas_frontend');
  const step = layers.locator('.step', { hasText: 'npm ci' });
  await step.focus();
  await page.keyboard.press('Enter');
  await layers.locator('.files').getByRole('button', { name: 'var/' }).focus();
  await page.keyboard.press('Escape');
  assert.equal(await step.getAttribute('aria-expanded'), 'false');
  assert.ok(await step.evaluate((el) => el === document.activeElement), "focus is back on the layer's step");
  assert.equal(await expanded('atlas_frontend'), 'true', 'the layers stay');
  await closesFrom('atlas_frontend', step);
  assert.deepEqual(errors, []);
  await close();
});

// From here on images, volumes and containers a test puts in `__gone` (a tag, a name) are listed no more, once
// a Remove is pressed and `__land()` called, and what was asked to go is confirmed.
function removals() {
  window.confirm = () => true;
  window.__gone = new Set();
  const landed = new Promise((r) => { window.__land = r; });
  const left = (list, name) => list.filter((x) => !window.__gone.has(name(x)));
  let removed = false;
  window.__fakeAnswer = async (cmd, args, answer) => {
    if (cmd === 'image_remove' || cmd === 'volume_remove' || cmd === 'container_action') removed = true;
    else if (removed && (cmd === 'images' || cmd === 'volumes')) {
      await landed;
      return left(answer, (x) => x.name ?? x.tags[0]);
    } else if (removed && cmd === 'snapshot') {
      await landed;
      return { ...answer, vms: answer.vms.map((v) => ({ ...v, containers: left(v.containers, (c) => c.name) })) };
    }
    return answer;
  };
}
// The lines whose name has `name` in it.
const lineOf = (page, name) => page.locator('.line', { has: page.locator('.name', { hasText: name }) });
// The names of the lines under `vm`, in order.
const namesUnder = (page, vm) =>
  page.locator('.lines section', { has: page.locator('h2 a', { hasText: vm }) }).locator('.line .name').allInnerTexts();

test("Removing an image, a volume or a container puts focus on the next line, else the one before, else the VM's fold", async () => {
  const removing = async (path, name, gone, comesTo) => {
    const { page, errors, close } = await open(path, { init: removals });
    await lineOf(page, name).first().waitFor();
    if (/images|volumes/.test(path)) await page.getByRole('button', { name: 'Measure again' }).waitFor();
    await still(page);
    await page.evaluate((gone) => gone.forEach((g) => window.__gone.add(g)), gone);
    await lineOf(page, name).getByRole('button', { name: /^Remove / }).focus();
    await page.keyboard.press('Enter');
    await page.waitForTimeout(200);
    await page.evaluate(() => window.__land());
    await lineOf(page, name).waitFor({ state: 'detached' });
    // Where it went, by its line's name, or the control's own.
    const at = () => page.evaluate(() => document.activeElement.closest('.line') && document.activeElement.matches('.who')
      ? document.activeElement.querySelector('.name').textContent : document.activeElement === document.body ? 'BODY' : document.activeElement.getAttribute('aria-label') ?? document.activeElement.textContent);
    assert.equal(await at(), comesTo, `${path}, ${name}`);
    // And there it stays as the VM is measured again.
    await page.waitForTimeout(800);
    assert.equal(await at(), comesTo, `${path}, ${name}, a while later`);
    assert.deepEqual(errors, []);
    await close();
  };
  const listed = async (path, vm) => {
    const { page, close } = await open(path);
    await page.locator('.line').first().waitFor();
    if (path !== '/containers') await page.getByRole('button', { name: 'Measure again' }).waitFor();
    await still(page);
    const names = await namesUnder(page, vm);
    await close();
    return names;
  };
  const volumes = await listed('/volumes', 'quill');
  assert.equal(volumes[0], 'quill_target');
  await removing('/volumes', 'quill_target', ['quill_target'], volumes[1]);
  // The last one: the one before it, here the only other, as the unused anonymous one goes with it.
  await removing('/volumes', volumes[1], [volumes[1], 'quill_cargo'], 'quill_target');
  await removing('/volumes', 'quill_target', volumes, "Fold quill's volumes away");
  const images = await listed('/images', 'atlas');
  const tagged = images.indexOf('localhost/atlas_ledger:2026-10-28');
  assert.ok(tagged >= 0);
  await removing('/images', 'atlas_ledger:2026-10-28', ['localhost/atlas_ledger:2026-10-28'], images[tagged + 1]);
  const containers = await listed('/containers', 'atlas');
  const devbox = containers.indexOf('atlas-devbox');
  assert.ok(devbox >= 0);
  await removing('/containers', 'atlas-devbox', ['atlas-devbox'], containers[devbox + 1] ?? containers[devbox - 1]);
  // On a VM's page the list goes with its last line, and the button by its heading stays.
  await removing('/vm/quill', 'wasm-build', ['quill-devbox', 'wasm-build'], 'Disk usage');
});

test('A line gone or moved takes no focus from where the keyboard has gone since, and one that only moved keeps it', async () => {
  const { page, errors, close } = await open('/volumes', { init: removals });
  await volumesMeasured(page);
  const remove = lineOf(page, 'quill_target').getByRole('button', { name: 'Remove quill_target' });
  await page.evaluate(() => window.__gone.add('quill_target'));
  await remove.focus();
  await page.keyboard.press('Enter');
  const search = page.getByRole('searchbox', { name: 'Search volumes' });
  await search.focus();
  await page.evaluate(() => window.__land());
  await lineOf(page, 'quill_target').waitFor({ state: 'detached' });
  await page.waitForTimeout(200);
  assert.equal(await focused(page), 'Search volumes');
  // Nor is one put down picked up again.
  await lineOf(page, 'quill_cargo').locator('button.who').focus();
  await page.evaluate(() => { document.activeElement.blur(); window.__gone.add('quill_cargo'); });
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await lineOf(page, 'quill_cargo').waitFor({ state: 'detached' });
  await page.waitForTimeout(200);
  assert.equal(await lineOf(page, '').evaluateAll((ls) => ls.some((l) => l.contains(document.activeElement))), false);
  // A measurement that puts the focus's own line elsewhere leaves the focus on it.
  await lineOf(page, 'atlas_cache').locator('button.who').focus();
  const at = async () => (await namesUnder(page, 'atlas')).indexOf('atlas_cache');
  const before = await at();
  await page.evaluate(() => {
    const was = window.__fakeAnswer;
    window.__fakeAnswer = async (cmd, args, answer) => {
      const a = await was(cmd, args, answer);
      return cmd !== 'system_df' ? a : { ...a, Volumes: a.Volumes.map((v) => (v.VolumeName === 'atlas_cache' ? { ...v, Links: 0, Size: v.Size * 100 } : v)) };
    };
    [...document.querySelectorAll('.toolbar button')].find((b) => /^Measure again/.test(b.textContent.trim())).click();
  });
  for (const until = Date.now() + 3000; (await at()) === before && Date.now() < until; ) await page.waitForTimeout(50);
  assert.notEqual(await at(), before, 'it moved');
  assert.ok(await lineOf(page, 'atlas_cache').locator('button.who').evaluate((el) => el === document.activeElement), 'focus stays on the line that moved');
  assert.deepEqual(errors, []);
  await close();
});

test("A filter that takes the focus's line away as it changes puts focus on the next", async () => {
  // Only the running, and one stops under the keyboard.
  const { page, errors, close } = await open('/containers?running=1');
  await page.getByRole('button', { name: 'Stop atlas-graph-api-1', exact: true }).focus();
  const names = await namesUnder(page, 'atlas');
  const next = names[names.findIndex((n) => n.startsWith('graph-api')) + 1];
  await changeSnapshot(page, 'atlas', ['atlas-graph-api-1', 'exited']);
  await lineOf(page, /^graph-api/).waitFor({ state: 'detached' });
  await page.waitForTimeout(100);
  assert.equal(await page.evaluate(() => document.activeElement.closest('button.who')?.querySelector('.name').textContent), next);
  assert.deepEqual(errors, []);
  await close();
});

test('The first Tab stop skips the masthead, on every page of the main window and not in the popover', async () => {
  const { page, errors, close } = await open('/containers');
  await page.locator('.line').first().waitFor();
  const skip = page.getByRole('link', { name: 'Skip to main content' });
  // Out of sight until the keyboard comes to it, then a button's size at the top of the window.
  const seen = () => skip.evaluate((el) => { const r = el.getBoundingClientRect(); return r.width > 20 && r.height > 20 && r.top >= 0 && r.left >= 0 && getComputedStyle(el).opacity !== '0'; });
  const skips = async (url) => {
    assert.equal(await seen(), false, 'out of sight');
    await page.keyboard.press(TAB);
    assert.equal(await focused(page), 'Skip to main content');
    assert.equal(await seen(), true, 'in sight with the focus');
    await page.keyboard.press('Enter');
    assert.ok(await page.evaluate(() => document.activeElement.matches('main')), 'focus is on the main content');
    assert.equal(new URL(page.url()).pathname + new URL(page.url()).hash, url, 'the address is as it was');
    await page.keyboard.press(TAB);
    assert.ok(await page.evaluate(() => document.activeElement !== document.body && !!document.activeElement.closest('main')), 'Tab goes on in it');
  };
  await skips('/containers');
  // Gone to by a link in the app, a page starts from the top again.
  await page.getByRole('link', { name: 'Images', exact: true }).focus();
  await page.keyboard.press('Enter');
  await page.waitForURL('**/images');
  await page.locator('.line').first().waitFor();
  await skips('/images');
  // A click in the page puts the focus where it always did, not on the whole of it.
  await page.getByRole('heading', { level: 1 }).click();
  assert.equal(await page.evaluate(() => document.activeElement.tagName), 'BODY');
  await page.goto(`${base}/menubar?tab=mem`);
  await page.getByRole('tab', { name: 'Memory' }).waitFor();
  assert.equal(await skip.count(), 0);
  assert.deepEqual(errors, []);
  await close();
});

test("Walking a list backwards with the keyboard never leaves the focus under its VM's heading, pinned at the top", async () => {
  for (const [path, init] of [['/containers'], ['/images'], ['/volumes'], ['/containers', UNSAVED]]) {
    // Narrow enough for a heading's sentence to take two lines.
    const { page, errors, close } = await open(path, { width: 960, height: 600, init });
    await page.locator('.line').first().waitFor();
    if (path !== '/containers') await page.getByRole('button', { name: 'Measure again' }).waitFor();
    // With a detail open, as its controls pass under the heading too.
    await page.locator('.line').nth(2).locator('button.who').click();
    await page.locator('section.detail').waitFor();
    await still(page);
    await page.locator('.line button').last().focus();
    let stops = 0;
    const under = [];
    const look = () => page.evaluate(() => {
      const el = document.activeElement;
      const head = el.closest('.lines section')?.querySelector('.vm-head, .group-head');
      if (!head) return null;
      const [e, h] = [el, head].map((x) => x.getBoundingClientRect());
      // One taller than what's left of the window can't be all in view.
      const fits = e.height < innerHeight - h.height;
      return { name: el.getAttribute('aria-label') ?? el.textContent.trim().slice(0, 40), under: !head.contains(el) && fits && e.top < h.bottom && e.bottom > h.top };
    });
    for (;;) {
      let at = await look();
      // WebKit moves the focus, then scrolls to it a moment later: under the heading is only where
      // it's left if it's still there after that.
      for (const until = Date.now() + 1000; at?.under && Date.now() < until; ) at = await look();
      if (!at) break;
      stops++;
      if (at.under) under.push(at.name);
      await page.keyboard.press(SHIFT_TAB);
    }
    assert.ok(stops > 20, `${path}: walked ${stops} stops`);
    assert.deepEqual(under, [], path);
    assert.deepEqual(errors, []);
    await close();
  }
});

const UNSAVED = `window.__fakeUnsaved = { since: ${NOW.getTime() - 25 * 60_000}, why: 'diskFull', dropped: false, closed: false };`;

test("While the history can't be saved, every page says so across its top, wherever it's scrolled to, until it can", async () => {
  for (const dark of [false, true]) {
    const { page, errors, close } = await open('/containers', { dark, height: 700, init: UNSAVED });
    const bar = page.getByRole('alert');
    await bar.getByText(/^The disk is full, so readings since \d\d:\d\d aren't being saved\.$/).waitFor();
    await page.locator('.line').first().waitFor();
    await still(page);
    await page.screenshot({ path: join(shots, `history-unsaved${dark ? '-dark' : ''}.png`), animations: 'disabled' });
    // Scrolled, it's still at the very top, with the VM's pinned heading under it, not behind it.
    await page.evaluate(() => window.scrollTo(0, 1000));
    await page.waitForFunction(() => window.scrollY > 900);
    const at = await page.evaluate(() => {
      const box = (el) => el.getBoundingClientRect();
      const bar = box(document.querySelector('[role="alert"]'));
      // The VM whose lines are passing under it.
      const passing = [...document.querySelectorAll('.lines section')].find((s) => box(s).top < 0 && box(s).bottom > 300);
      return { top: bar.top, left: bar.left, right: innerWidth - bar.right, gap: box(passing.querySelector('.vm-head')).top - bar.bottom };
    });
    assert.equal(at.top, 0);
    assert.equal(at.left, 0);
    assert.ok(at.right < 20, 'the whole width, but for the scrollbar');
    assert.ok(Math.abs(at.gap) < 1, `the pinned heading is ${at.gap} px under it`);
    await page.screenshot({ path: join(shots, `history-unsaved-scrolled${dark ? '-dark' : ''}.png`), animations: 'disabled' });
    // Nothing on it to put it away with, and it's on the pages with no history too.
    assert.equal(await bar.getByRole('button').count(), 0);
    for (const name of ['Images', 'Settings', 'VMs']) {
      await page.getByRole('link', { name, exact: true }).click();
      await page.waitForFunction((n) => document.querySelector('nav [aria-current="page"]')?.textContent === n, name);
      assert.equal(await bar.count(), 1, name);
    }
    await page.evaluate(() => (window.__fakeUnsaved = null));
    await bar.waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--notice')), '');
    assert.deepEqual(errors, []);
    await close();
  }
});

test("A log's full window, which covers the page, says too that the history can't be saved", async () => {
  const { page, errors, close } = await open('/containers', { init: UNSAVED });
  await openLog(page, /^frontend/);
  await page.getByRole('button', { name: 'Full window' }).click();
  const win = page.getByRole('dialog', { name: /frontend-1's log$/ });
  const bar = win.getByText(/^The disk is full, so readings since/);
  await bar.waitFor();
  const box = await win.locator('.unsaved').boundingBox();
  assert.deepEqual([box.x, box.y, box.width], [0, 0, 1320]);
  await page.screenshot({ path: join(shots, 'history-unsaved-log.png'), animations: 'disabled' });
  await page.keyboard.press('Escape');
  await win.waitFor({ state: 'hidden' });
  assert.equal(await page.locator('.unsaved').count(), 1);
  assert.deepEqual(errors, []);
  await close();
});

test("The popover says too that the history can't be saved, above everything, and gets the room for it", async () => {
  for (const dark of [false, true]) {
    const { page, errors, close } = await open('/menubar?tab=mem', { dark, width: 396, height: 700 });
    await page.locator('.legend .row[data-vm]').first().waitFor();
    const height = () => page.evaluate(() => document.querySelector('.popover').getBoundingClientRect().height);
    const was = await height();
    assert.equal(await page.getByRole('alert').count(), 0);
    await page.evaluate(UNSAVED);
    const bar = page.getByRole('alert');
    await bar.waitFor();
    assert.ok((await height()) > was + 20);
    assert.ok(await page.evaluate(() => document.querySelector('[role="alert"]').getBoundingClientRect().bottom <= document.querySelector('[role="tablist"]').getBoundingClientRect().top));
    await page.screenshot({ path: join(shots, `history-unsaved-popover${dark ? '-dark' : ''}.png`), animations: 'disabled' });
    assert.deepEqual(errors, []);
    await close();
  }
});

test('A history found damaged and started again is said on every page until put away, and another time again', async () => {
  const kept = '/Users/ada/Library/Application Support/dev.lima-desktop/metrics-damaged-2026-11-10.db';
  const { page, errors, close } = await open('/', {
    init: `window.__fakeStartedAgain = { at: ${NOW.getTime() - 25 * 60_000}, kept: ${JSON.stringify(kept)} };`,
  });
  const line = page.getByRole('status').filter({ hasText: 'The history file was damaged' });
  await line.waitFor();
  assert.equal(
    (await line.locator('p').innerText()).replace(/\s+/g, ' '),
    `The history file was damaged, so a new one was started at 14:05. The old one is kept as ${kept}`,
  );
  await page.screenshot({ path: join(shots, 'history-started-again.png'), animations: 'disabled' });
  await page.getByRole('link', { name: 'Volumes' }).click();
  await page.getByRole('heading', { level: 1, name: /volume/i }).waitFor();
  assert.equal(await line.count(), 1);
  // A long path breaks rather than widening the page.
  await page.setViewportSize({ width: 420, height: 800 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await line.getByRole('button', { name: 'Dismiss' }).click();
  await line.waitFor({ state: 'detached' });
  await page.reload();
  await page.getByRole('heading', { level: 1, name: /volume/i }).waitFor();
  assert.equal(await line.count(), 0);
  await page.evaluate((at) => (window.__fakeStartedAgain = { ...window.__fakeStartedAgain, at }), NOW.getTime());
  await line.waitFor();
  assert.deepEqual(errors, []);
  await close();
});

/** Contrast (WCAG 2) of each colour with the page's own, `--bg`, as the browser paints them. */
const onPage = (page, colours) => page.evaluate((list) => {
  const ctx = Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext('2d', { willReadFrequently: true });
  const light = (c) => {
    ctx.fillStyle = c;
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b] = [...ctx.getImageData(0, 0, 1, 1).data].map((v) => ((v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b + 0.05;
  };
  const bg = light(getComputedStyle(document.body).backgroundColor);
  return list.map((c) => Math.max(light(c), bg) / Math.min(light(c), bg));
}, colours);

for (const dark of [false, true]) {
  for (const warm of [false, true]) {
    test(`The popover's VMs stand out from the page and from the next in line${warm ? ', warning' : ''}${dark ? ', dark' : ''}`, async () => {
      // Seven of them, so that the shades come round again.
      const { page, errors, close } = await open('/menubar?tab=mem', {
        dark, width: 396, height: 1100, init: `${warm ? 'window.__fakeSettings.menuBar.warn.memoryPct = 5;' : ''}
          window.__fakeAnswer = (cmd, args, answer) => {
            const more = (vms, named) => { const last = vms.find((v) => named(v) === 'ember'); return [...vms, ...['fern', 'grove'].map((n) => [last, n])]; };
            if (cmd === 'snapshot') return { ...answer, vms: more(answer.vms, (v) => v.instance.name).map((v) => Array.isArray(v) ? { ...v[0], instance: { ...v[0].instance, name: v[1] } } : v) };
            if (cmd === 'host_stack') return Promise.resolve(answer).then((a) => ({ ...a, vms: more(a.vms, (v) => v.name).map((v) => Array.isArray(v) ? { ...v[0], name: v[1] } : v) }));
            return answer;
          };`,
      });
      await page.locator('svg path.band.vm').nth(6).waitFor();
      if (warm) await page.locator('.popover.warm').waitFor();
      const shades = await page.locator('.row[data-vm] .sw').evaluateAll((els) => els.map((e) => getComputedStyle(e).backgroundColor));
      assert.equal(shades.length, 7);
      assert.deepEqual(await page.locator('svg path.band.vm').evaluateAll((els) => els.map((e) => getComputedStyle(e).fill)), shades, 'the key is the bands\' own');
      const ratios = await onPage(page, shades);
      assert.ok(Math.min(...ratios) >= 3, `on the page: ${ratios.map((r) => r.toFixed(2))}`);
      const next = ratios.slice(1).map((r, i) => Math.max(r, ratios[i]) / Math.min(r, ratios[i]));
      assert.ok(Math.min(...next) >= 1.7, `each against the one before: ${next.map((r) => r.toFixed(2))}`);
      assert.deepEqual(errors, []);
      await close();
    });
  }
}

test("A chart's lines are told apart without their colours, and its legend says the highest each average is of", async () => {
  const { page, errors, close } = await open('/vm/atlas');
  const lines = (n) => page.locator('.chart').nth(n).locator('.u-series').filter({ visible: true }).evaluateAll((els) =>
    els.map((e) => [e.querySelector('.u-label').textContent, getComputedStyle(e.querySelector('.u-marker') ?? e).borderTopStyle]));
  await page.locator('.chart').nth(2).locator('.u-legend').waitFor();
  assert.deepEqual((await lines(0)).slice(1), [['used in the guest', 'solid'], ['RAM on your computer', 'dashed']]);
  assert.deepEqual((await lines(2)).slice(1), [['cpu', 'solid'], ['memory, some', 'dashed'], ['memory, all', 'dotted']]);
  const used = page.locator('.chart').first().locator('.u-series').nth(3).locator('.u-value');
  await page.waitForFunction((el) => /^[\d.]+ GiB, up to [\d.]+ GiB$/.test(el.textContent), await used.elementHandle());
  assert.deepEqual(errors, []);
  await close();
});

test('Past three quarters, a notch parts a VM\'s containers from its other processes on its memory bar', async () => {
  const { page, errors, close } = await open('/');
  const bar = page.locator('article', { hasText: 'atlas' }).first().locator('.bar.hot').first();
  await bar.waitFor();
  await still(page);
  const [inside, cut] = await Promise.all(['.inside', '.notch.cut'].map((s) => bar.locator(s).boundingBox()));
  assert.ok(Math.abs(cut.x + cut.width / 2 - (inside.x + inside.width)) < 1);
  assert.deepEqual(errors, []);
  await close();
});

test('What a line only says on hover is in the detail it opens, for the keyboard and a screen reader', async () => {
  const long = `/bin/sh -c ${Array.from({ length: 60 }, (_, i) => `echo step-${i} >> /tmp/setup.log`).join(' && ')}`;
  const { page, errors, close } = await open('/volumes', {
    init: `window.__fakeAnswer = (cmd, args, answer) => cmd !== 'image_history' ? answer
      : Promise.resolve(answer).then((steps) => steps.map((s, i) => i === steps.findIndex((x) => x.size > 0) ? { ...s, createdBy: ${JSON.stringify(long)} } : s));`,
  });
  // Waited for, as a detail still unfolding has no text to give (`still`).
  const says = (detail, text) => detail.filter({ hasText: text }).waitFor();
  const opened = async (name) => {
    const who = page.locator('.line', { hasText: name }).first().locator('button.who');
    await who.focus();
    await page.keyboard.press('Enter');
    const detail = page.locator('section.detail').first();
    await detail.waitFor();
    await still(page);
    return detail;
  };
  await volumesMeasured(page);
  const volume = await opened('atlas_pgdata');
  await says(volume, /In the VM at \/var\/lib\/containers\/storage\/volumes\/atlas_pgdata\/_data · created 1 Nov 2026(,| at) 14:30/);

  await page.getByRole('link', { name: 'Images' }).click();
  await volume.waitFor({ state: 'detached' });
  await page.getByRole('button', { name: 'Measure again' }).waitFor();
  const image = await opened('warehouse-emulator:0.6.6');
  await says(image, /Built 5 Oct 2026(,| at) 14:30 · used by warehouse\s*Removing it frees 254\.0 MiB\. The other 1\.4 GiB is in layers it shares/);
  // A step's command is cut short after four lines, until its layer is open.
  const step = image.locator('.step', { hasText: 'step-0' });
  const cut = () => step.locator('code').evaluate((el) => el.scrollHeight > el.clientHeight + 1);
  await step.waitFor();
  await still(page);
  assert.equal(await cut(), true);
  await step.focus();
  await page.keyboard.press('Enter');
  await image.locator('.files .entries').waitFor();
  assert.equal(await cut(), false);

  await page.getByRole('link', { name: 'Containers' }).click();
  await image.waitFor({ state: 'detached' });
  const container = await opened('warehouse');
  await says(container, /atlas-warehouse-1\s*ghcr\.io\/example\/warehouse-emulator:0\.6\.6\s*· started 10 Nov 2026(,| at) 14:27/);
  assert.deepEqual(errors, []);
  await close();
});

test('The full-window log gives focus back to its Full window button as it closes, by Escape or its own button', async () => {
  const { page, errors, close } = await open('/containers');
  const line = page.locator('.line', { has: page.locator('.name', { hasText: /^frontend/ }) }).first();
  await line.locator('button.who').focus();
  await page.keyboard.press('Enter');
  const detail = page.locator('section.detail');
  await detail.getByRole('tab', { name: 'logs' }).focus();
  await page.keyboard.press('Enter');
  await detail.locator('.ln').first().waitFor();
  const win = page.getByRole('dialog', { name: /frontend-1's log$/ });
  for (const how of ['Escape', 'its button']) {
    await detail.getByRole('button', { name: 'Full window' }).focus();
    await page.keyboard.press('Enter');
    await win.waitFor();
    assert.equal(await focused(page), 'Search the log');
    if (how === 'Escape') await page.keyboard.press('Escape');
    else {
      await win.getByRole('button', { name: 'Close the full window' }).focus();
      await page.keyboard.press('Enter');
    }
    await win.waitFor({ state: 'hidden' });
    await focusComesTo(page, 'Full window');
  }
  assert.deepEqual(errors, []);
  await close();
});

test("Each step through a folder's files puts focus on what it opened: the first entry, else what the view says", async () => {
  const { page, errors, close } = await open('/volumes');
  const line = page.locator('.line', { has: page.locator('.name', { hasText: /^atlas_pgdata$/ }) }).first();
  await line.locator('button.who').focus();
  await page.keyboard.press('Enter');
  const files = page.locator('section.detail');
  await files.getByRole('button', { name: 'base/' }).waitFor();
  // Opening leaves focus on the line's button.
  assert.ok(await line.locator('button.who').evaluate((el) => el === document.activeElement), "focus stays on the line's button as it opens");
  const step = async (button) => {
    await button.focus();
    await page.keyboard.press('Enter');
  };
  // Into a folder: its first entry, and Tab goes on down the list.
  await step(files.getByRole('button', { name: 'base/' }));
  await focusComesTo(page, '1/');
  await page.keyboard.press(TAB);
  assert.equal(await focused(page), '16384/');
  // A file that isn't text: what it is, said.
  await step(files.getByRole('button', { name: 'pg_filenode.map' }));
  await focusComesTo(page, 'A binary file of 524 B. It isn\'t text, so there\'s nothing to show here.');
  // Back to the folder: its first entry again.
  await step(files.getByRole('button', { name: 'Back to the folder' }));
  await focusComesTo(page, '1/');
  // An empty one says so.
  await step(files.getByRole('button', { name: '16384/' }));
  await focusComesTo(page, 'Empty.');
  // Up by the path; then a text file: its text, to read and scroll.
  await step(files.locator('nav.path').getByRole('button', { name: 'atlas_pgdata' }));
  await focusComesTo(page, 'base/');
  await step(files.getByRole('button', { name: 'postgresql.conf' }));
  await page.waitForFunction(() => document.activeElement?.tagName === 'PRE');
  assert.equal(await focused(page), 'postgresql.conf');
  // A link to a folder lists it.
  await step(files.getByRole('button', { name: 'Back to the folder' }));
  await step(files.getByRole('button', { name: /^current/ }));
  await focusComesTo(page, '1/');
  assert.match(await files.locator('nav.path').innerText(), /atlas_pgdata\s*\/\s*current/);
  assert.deepEqual(errors, []);
  await close();
});

test("A container's log and a volume's file are named regions the keyboard reaches and scrolls", async () => {
  const { page, errors, close } = await open('/containers', { height: 900 });
  await page.locator('.line', { has: page.locator('.name', { hasText: /^frontend/ }) }).first().click();
  const detail = page.locator('section.detail');
  await detail.getByRole('tab', { name: 'logs' }).click();
  const log = detail.getByRole('region', { name: 'Log' });
  await log.waitFor();
  assert.equal(await log.getAttribute('tabindex'), '0');
  // It opens at its newest line; Home takes it to the top.
  await page.waitForFunction(() => document.querySelector('section.detail .log').scrollTop > 0);
  await log.focus();
  await page.keyboard.press('Home');
  await page.waitForFunction(() => document.querySelector('section.detail .log').scrollTop === 0);
  assert.deepEqual(errors, []);
  await close();

  const vol = await open('/volumes');
  await volumesMeasured(vol.page);
  await vol.page.locator('.line', { has: vol.page.locator('.name', { hasText: /^atlas_pgdata$/ }) }).first().click();
  const files = vol.page.locator('section.detail');
  await (await unfolded(vol.page, files.getByRole('button', { name: 'postgresql.conf' }))).click();
  const file = files.getByRole('region', { name: 'postgresql.conf' });
  await file.waitFor();
  assert.equal(await file.getAttribute('tabindex'), '0');
  assert.deepEqual(vol.errors, []);
  await vol.close();
});

test("A list's order held under the keyboard lets go once the focus has gone, even with what had it taken away", async () => {
  const { page, errors, close } = await open('/');
  await page.getByRole('group', { name: 'Order the VMs by' }).getByRole('button', { name: /memory/i }).click();
  const order = () => page.locator('.fleet article.row.vm a.name').allInnerTexts();
  await page.getByRole('button', { name: 'Stop harbor', exact: true }).focus();
  await page.keyboard.press('Enter');
  // harbor stops: its buttons go to the stopped list, and the focus with them (handOver).
  await changeSnapshot(page, 'harbor', 'stop');
  await focusComesTo(page, 'Start harbor');
  const before = await order();
  const last = before.at(-1);
  // Now the last running VM uses nearly all its memory: it belongs first, focus or not, as the
  // keyboard has left the running list.
  await page.evaluate((last) => {
    const was = window.__fakeAnswer;
    window.__fakeAnswer = (cmd, args, answer) => {
      const a = was(cmd, args, answer);
      if (cmd !== 'snapshot') return a;
      return { ...a, vms: a.vms.map((v) => (v.instance.name !== last ? v : { ...v, latest: { ...v.latest, mem_used: (v.latest.mem_total ?? v.instance.memory) * 0.99 } })) };
    };
  }, last);
  await page.waitForFunction((last) => document.querySelector('.fleet article.row.vm a.name')?.textContent === last, last, { timeout: 5000 });
  assert.deepEqual(errors, []);
  await close();
});

test("A list's order is held as Tab and Shift+Tab go through its lines, with a re-sort waiting, until the keyboard or a click leaves it", async () => {
  for (const [path, list, row, name] of [['/containers', '.lines', '.line', '.name'], ['/', '.fleet', 'article.row.vm', 'a.name']]) {
    const { page, errors, close } = await open(path, {
      height: 1400,
      init: () => {
        localStorage.setItem('order:vms', 'memory');
        // Once turned, what used the most memory uses the least.
        const turned = (o, metric) => (o.latest[metric] ? { ...o, latest: { ...o.latest, [metric]: 1e17 / o.latest[metric] } } : o);
        window.__fakeAnswer = (cmd, args, answer) => {
          if (cmd !== 'snapshot') return answer;
          window.__polls = (window.__polls ?? 0) + 1;
          return !window.__turned ? answer : { ...answer, vms: answer.vms.map((v) => ({ ...turned(v, 'mem_used'), containers: v.containers.map((c) => turned(c, 'mem')) })) };
        };
      },
    });
    await page.locator(`${list} ${row}`).first().waitFor();
    const order = () => page.locator(`${list} ${row} ${name}`).allInnerTexts();
    const comesTo = (names, what) => page.waitForFunction(([sel, names]) => [...document.querySelectorAll(sel)].map((n) => n.innerText).join() === names.join(), [`${list} ${row} ${name}`, names], { timeout: 3000 })
      .catch(() => assert.fail(`${path}: ${what}`));
    const turn = async (to) => {
      await page.evaluate((to) => { window.__turned = to; window.__polls = 0; }, to);
      // The second one asked for since: the first has been drawn.
      await page.waitForFunction(() => window.__polls >= 2);
    };
    const first = await order();
    // Every control in the list, in the order Tab should come to them: from the first line's first to the third line's.
    const stops = await page.evaluateHandle(([list, row]) => {
      const all = [...document.querySelectorAll(`${list} :is(button, a[href], [tabindex="0"])`)];
      const lines = [...document.querySelectorAll(`${list} ${row}`)];
      return all.slice(all.findIndex((c) => lines[0].contains(c)), all.findIndex((c) => lines[2].contains(c)) + 1);
    }, [list, row]);
    const count = await stops.evaluate((s) => s.length);
    assert.ok(count > 4, `${path}: ${count} controls`);
    const on = (i, how) => stops.evaluate((s, i) => s[i] === document.activeElement, i).then((is) => assert.ok(is, `${path}: ${how} comes to control ${i}`));
    await stops.evaluate((s) => s[0].focus());
    await turn(true);
    assert.deepEqual(await order(), first, `${path}: held`);
    for (let i = 1; i < count; i++) {
      await page.keyboard.press(TAB);
      assert.deepEqual(await order(), first, `${path}: held as Tab leaves control ${i - 1}`);
      await on(i, 'Tab');
    }
    for (let i = count - 2; i >= 0; i--) {
      await page.keyboard.press(SHIFT_TAB);
      assert.deepEqual(await order(), first, `${path}: held as Shift+Tab leaves control ${i + 1}`);
      await on(i, 'Shift+Tab');
    }
    // Out of the lines at the top: on the overview, to a column's head, in the same section.
    while (await page.evaluate((list) => !!document.activeElement.closest(`${list} :is(section, article)`), list)) await page.keyboard.press(SHIFT_TAB);
    await page.waitForFunction(([sel, was]) => [...document.querySelectorAll(sel)].map((n) => n.innerText).join() !== was, [`${list} ${row} ${name}`, first.join()], { timeout: 3000 })
      .catch(() => assert.fail(`${path}: it didn't re-sort as Shift+Tab left it`));
    const second = await order();
    // And by a click on the page.
    await page.locator(`${list} ${row} button`).first().focus();
    await turn(false);
    assert.deepEqual(await order(), second, `${path}: held again`);
    await page.getByRole('heading', { level: 1 }).click();
    await comesTo(first, "it didn't re-sort as a click left it");
    assert.deepEqual(errors, [], path);
    await close();
  }
});

test("A step through a folder's files overtaken by another leaves the focus where the keyboard is", async () => {
  const { page, errors, close } = await open('/volumes');
  await volumesMeasured(page);
  await page.locator('.line', { has: page.locator('.name', { hasText: /^atlas_pgdata$/ }) }).first().click();
  const detail = page.locator('section.detail');
  await detail.getByRole('button', { name: 'pg_wal/' }).waitFor();
  // base/ answers in a moment, pg_wal/ a good while later: base/'s answer comes after pg_wal/ was asked for.
  await page.evaluate(() => {
    const slow = { base: 300, pg_wal: 1500 };
    window.__fakeAnswer = (cmd, args, answer) => {
      const ms = cmd === 'guest_files' ? slow[args.path?.replace(/\/$/, '')] : undefined;
      return ms ? new Promise((r) => setTimeout(() => r(answer), ms)) : answer;
    };
  });
  await detail.getByRole('button', { name: 'base/' }).focus();
  await page.keyboard.press('Enter');
  await page.keyboard.press(TAB);
  assert.equal(await focused(page), 'pg_wal/');
  await page.keyboard.press('Enter');
  // base/'s answer, overtaken, isn't shown, and doesn't move the focus either.
  await page.waitForTimeout(700);
  assert.equal(await focused(page), 'pg_wal/');
  assert.deepEqual(errors, []);
  await close();
});

// ---- Rows as disclosures (#28) ----

test("A line opens from a button that is its whole left side, named by what's there, its actions beside it, not in it", async () => {
  const { page, errors, close } = await open('/containers', { height: 1400 });
  const line = page.locator('.line', { has: page.locator('.name', { hasText: /^frontend/ }) }).first();
  const opener = line.getByRole('button', { name: /^frontend .*atlas_frontend/ });
  assert.equal(await opener.getAttribute('aria-expanded'), 'false');
  // The line is no button of its own, and no Tab stop: the name and image are.
  assert.equal(await line.getAttribute('role'), null);
  assert.equal(await line.getAttribute('tabindex'), null);
  assert.equal(await opener.locator('button').count(), 0, 'no button inside it');
  // As wide as the column of names, and as tall as the name and image in it.
  const [o, n, s] = await Promise.all([opener.boundingBox(), line.locator('.name').boundingBox(), line.locator('.second').boundingBox()]);
  assert.ok(o.y <= n.y && o.y + o.height >= s.y + s.height, 'it holds the name and the image');
  const reaches = await opener.evaluate((el) => {
    const gap = parseFloat(getComputedStyle(el.parentElement).columnGap);
    return Math.abs(el.getBoundingClientRect().right + gap - el.nextElementSibling.getBoundingClientRect().left);
  });
  assert.ok(o.x <= n.x && reaches < 1, `it fills the column of names, up to the next column (${reaches}px short)`);
  await opener.focus();
  await page.keyboard.press('Enter');
  await page.locator('section.detail').waitFor();
  assert.equal(await opener.getAttribute('aria-expanded'), 'true');
  assert.equal(await opener.getAttribute('aria-controls'), await page.locator('section.detail').getAttribute('id'));
  await page.keyboard.press('Space');
  await page.waitForFunction((el) => el.getAttribute('aria-expanded') === 'false', await opener.elementHandle());
  // A click anywhere on the line still opens it, as before.
  await line.locator('.said').first().click();
  await page.locator('section.detail').waitFor();
  // An image's line likewise, its name and what it is the button.
  await page.goto(`${base}/images`);
  const image = page.locator('.line', { has: page.locator('.name', { hasText: 'atlas_frontend' }) }).first();
  const imageOpener = image.locator('button[aria-expanded]');
  await imageOpener.first().waitFor();
  assert.equal(await imageOpener.count(), 1);
  assert.equal(await image.getAttribute('role'), null);
  assert.ok((await imageOpener.innerText()).includes((await image.locator('.second').innerText()).trim()));
  assert.deepEqual(errors, []);
  await close();
});

test("On a narrow window an image's opener still spans its line, as a line that doesn't open does", async () => {
  const { page, errors, close } = await open('/images', { width: 700 });
  const image = page.locator('.line', { has: page.locator('button.who') }).first();
  const [line, opener] = await Promise.all([image.boundingBox(), image.locator('button.who').boundingBox()]);
  assert.ok(Math.abs(line.width - opener.width) < 1, `the opener is ${opener.width}px of the line's ${line.width}px`);
  assert.deepEqual(errors, []);
  await close();
});

test("On a VM's page a container's opener is named by its name alone; what it's doing now, which changes each sample, describes it", async () => {
  const { page, errors, close } = await open('/vm/harbor', { height: 1400 });
  const line = page.locator('.line', { has: page.locator('.second', { hasText: 'pids' }) }).first();
  await line.waitFor();
  const opener = line.locator('button.who');
  const [name, second] = await Promise.all([line.locator('.name'), line.locator('.second')].map((l) => l.evaluate((el) => el.id)));
  assert.ok(name && second, 'the name and the activity have ids');
  assert.equal(await opener.getAttribute('aria-labelledby'), name);
  assert.equal(await opener.getAttribute('aria-describedby'), second);
  const said = (await line.locator('.name').innerText()).replace(/\s+/g, ' ').trim();
  assert.equal(await line.getByRole('button', { name: said, exact: true }).count(), 1, `its button is named "${said}", without its activity`);
  // A stopped one's second line is its image, and so is what hovering it says.
  await page.goto(`${base}/vm/quill`);
  const stopped = page.locator('.line.off', { has: page.locator('.name', { hasText: 'wasm-build' }) });
  await stopped.waitFor();
  const image = (await stopped.locator('.second').innerText()).trim();
  assert.equal(await stopped.locator('.second').getAttribute('title'), image);
  // On the containers page the image is part of the name, as it doesn't change.
  await page.goto(`${base}/containers`);
  const listed = page.locator('.line', { has: page.locator('.name', { hasText: /^frontend/ }) }).first().locator('button.who');
  assert.equal(await listed.getAttribute('aria-labelledby'), null);
  assert.equal(await listed.getAttribute('aria-describedby'), null);
  assert.deepEqual(errors, []);
  await close();
});

/** Puts the focus on `control` as the Tab key does, from the control before it. */
async function tabTo(page, control) {
  await control.focus();
  await page.keyboard.press(SHIFT_TAB);
  await page.keyboard.press(TAB);
  assert.ok(await control.evaluate((el) => el === document.activeElement), 'Tab comes to it');
}

test('A tooltip shows for what Tab comes to, beside it, until Escape or the focus moves on', async () => {
  const { page, errors, close } = await open('/images', { height: 600 });
  const tip = page.locator('[role=tooltip]');
  const measure = page.getByRole('button', { name: 'Measure again' });
  await measure.waitFor();
  // Focus the app or a click puts somewhere says nothing: only the keyboard asks.
  await measure.focus();
  await page.waitForTimeout(400);
  assert.equal(await tip.count(), 0);
  // Nor where the last key was Tab, but it's the app that moves the focus on from there.
  await tabTo(page, page.getByRole('button', { name: 'Refresh', exact: true }));
  await measure.focus();
  await page.waitForTimeout(400);
  assert.equal(await tip.count(), 0, 'only for where Tab itself comes to');
  await tabTo(page, measure);
  await tip.waitFor({ timeout: 1000 });
  assert.match(await tip.textContent(), /^What removing each image would free/);
  const [b, t] = await Promise.all([measure.boundingBox(), tip.boundingBox()]);
  assert.ok(t.y >= b.y + b.height && t.y < b.y + b.height + 20, `under its button (${t.y} under ${b.y + b.height})`);
  // It stays as the pointer moves over nothing, and as the page scrolls goes with its button.
  await page.mouse.move(2, 300);
  await page.mouse.move(3, 301);
  await page.evaluate(() => window.scrollBy(0, 60));
  await page.waitForFunction((y) => document.querySelector('[role=tooltip]')?.getBoundingClientRect().y < y - 50, t.y, { timeout: 1000 });
  // Escape puts it away and leaves the focus where it is.
  await page.keyboard.press('Escape');
  await tip.waitFor({ state: 'detached', timeout: 1000 });
  await page.waitForTimeout(400);
  assert.equal(await tip.count(), 0, 'and it stays away');
  assert.equal(await focused(page), 'Measure again');
  // Moving on puts it away too.
  await tabTo(page, measure);
  await tip.waitFor({ timeout: 1000 });
  await page.evaluate(() => document.activeElement.blur());
  await tip.waitFor({ state: 'detached', timeout: 1000 });
  // One far down the page is scrolled to, and its tooltip still shows.
  await tabTo(page, page.locator('.acts button').last());
  await tip.waitFor({ timeout: 1000 });
  assert.ok(await page.evaluate(() => window.scrollY > 200), 'it was off the page');
  assert.deepEqual(errors, []);
  await close();
});

test("In the log's full window tooltips show over it, and Escape puts one away before it closes the window", async () => {
  const { page, errors, close } = await open('/containers');
  await page.locator('.line', { has: page.locator('.name', { hasText: /^frontend/ }) }).first().locator('button.who').click();
  const detail = page.locator('section.detail');
  await detail.getByRole('tab', { name: 'logs' }).click();
  await detail.locator('.ln').first().waitFor();
  await detail.getByRole('button', { name: 'Full window' }).click();
  const win = page.locator('dialog.window');
  await win.waitFor();
  const tip = page.locator('[role=tooltip]');
  await tabTo(page, win.getByRole('searchbox'));
  await tip.waitFor({ timeout: 1000 });
  assert.match(await tip.textContent(), /^Every word must be in a line/);
  // A modal dialog is drawn over everything but what comes to the top layer after it.
  assert.ok(await tip.evaluate((el) => el.matches(':popover-open')), 'it is in the top layer');
  await page.keyboard.press('Escape');
  await tip.waitFor({ state: 'detached', timeout: 1000 });
  assert.ok(await win.isVisible(), 'the window stays');
  await page.keyboard.press('Escape');
  await win.waitFor({ state: 'hidden' });
  assert.deepEqual(errors, []);
  await close();
});

/** Tab comes to `control`, which can't be used: it says `why`, in its tooltip and its description, and Enter does nothing. */
async function saysWhyNot(page, control, why) {
  await control.waitFor();
  assert.equal(await control.getAttribute('aria-disabled'), 'true');
  const tip = page.locator('[role=tooltip]');
  await tabTo(page, control);
  await tip.waitFor({ timeout: 1000 });
  assert.equal(await tip.textContent(), why);
  assert.equal(await control.getAttribute('aria-description'), why);
  const acts = () => page.evaluate(() => window.__fakeCalls.filter((c) => /^(vm|images?|volumes?|container)_/.test(c.cmd) || (c.cmd === 'system_df' && c.args.vm === 'foundry')).length);
  const before = await acts();
  // Pressed, it goes on saying why, and does nothing.
  await page.keyboard.press('Enter');
  await page.waitForTimeout(100);
  assert.equal(await tip.textContent(), why);
  assert.equal(await acts(), before, 'it does nothing');
}

test("A button that can't be used says why where Tab comes to it, and to screen readers", async () => {
  const { page, errors, close } = await open('/');
  // A question it asked would be an act: none is.
  const asked = [];
  page.on('dialog', (d) => (asked.push(d.message()), d.dismiss()));
  const button = (name) => page.getByRole('button', { name, exact: true });
  await saysWhyNot(page, button('Delete harbor'), 'Stop it first');
  await saysWhyNot(page, button('Start mirror'), 'Managed by foldyard — Use `fy` to start it.');
  await saysWhyNot(page, button('Start relic'), 'Lima says its status is Broken: only a stopped VM can be started');
  await page.goto(`${base}/vm/harbor`);
  await saysWhyNot(page, page.locator('.verdict button').first(), 'Stop the VM to resize it');
  await saysWhyNot(page, button('Resize'), 'Stop the VM to resize it');
  await page.goto(`${base}/vm/foundry`);
  await saysWhyNot(page, button('Disk usage'), 'Start the VM to see its disk usage');
  for (const path of ['/images', '/volumes']) {
    await page.goto(base + path);
    await saysWhyNot(page, page.locator('.line .acts button[aria-disabled=true]').first(), 'In use — remove its containers first');
  }
  await saysWhyNot(page, page.locator('.acts button[aria-disabled=true]', { hasText: 'Remove unused' }).first(), 'Nothing to remove: no volume here is unused');
  assert.deepEqual(asked, []);
  assert.deepEqual(errors, []);
  await close();
});

test("A stopped VM's Resize says there's nothing to change until a figure is, by Enter in a figure too", async () => {
  const { page, errors, close } = await open('/vm/foundry');
  const resize = page.getByRole('button', { name: 'Resize', exact: true });
  await saysWhyNot(page, resize, "It's this size already: change a figure first");
  await page.getByRole('spinbutton', { name: 'CPUs' }).press('Enter');
  const resizes = () => page.evaluate(() => window.__fakeCalls.filter((c) => c.cmd === 'vm_resize').length);
  assert.equal(await resizes(), 0);
  await page.getByRole('spinbutton', { name: 'CPUs' }).fill('6');
  assert.equal(await resize.getAttribute('aria-disabled'), null);
  assert.equal(await resize.getAttribute('aria-description'), null);
  await resize.focus();
  await page.keyboard.press('Enter');
  await page.getByText(/^Resized/).waitFor();
  assert.equal(await resizes(), 1);
  assert.equal(await focused(page), 'Resize');
  assert.deepEqual(errors, []);
  await close();
});

test('A reason goes once it no longer holds, from an open tooltip too', async () => {
  const { page, errors, close } = await open('/vm/lantern');
  const remove = page.getByRole('button', { name: 'Delete lantern', exact: true });
  await tabTo(page, remove);
  const tip = page.locator('[role=tooltip]');
  await tip.waitFor({ timeout: 1000 });
  assert.equal(await tip.textContent(), 'Stop it first');
  await changeSnapshot(page, 'lantern', 'stop');
  await page.getByRole('button', { name: 'Start lantern', exact: true }).waitFor();
  await tip.waitFor({ state: 'detached', timeout: 1000 });
  assert.equal(await remove.getAttribute('aria-disabled'), null);
  assert.equal(await remove.getAttribute('aria-description'), null);
  assert.equal(await focused(page), 'Delete lantern');
  // One the pointer opened too, though it rests where it was.
  const usage = page.getByRole('button', { name: 'Disk usage' });
  await usage.scrollIntoViewIfNeeded();
  await page.waitForTimeout(100); // scrolling hides a tooltip: let it settle
  await usage.hover();
  await tip.waitFor({ timeout: 1000 });
  assert.equal(await tip.textContent(), 'Start the VM to see its disk usage');
  await page.evaluate(() => (window.__fakeAnswer = undefined));
  await page.getByRole('button', { name: 'Stop lantern', exact: true }).waitFor();
  await tip.waitFor({ state: 'detached', timeout: 1000 });
  assert.deepEqual(errors, []);
  await close();
});

test('A name cut short is said whole where Tab comes to its line; one there is room for is not said again', async () => {
  const { page, errors, close } = await open('/images');
  const tip = page.locator('[role=tooltip]');
  const cut = (width) => page.addStyleTag({ content: `.name { max-width: ${width}; }` });
  for (const [path, control, whole] of [
    ['/images', page.locator('.line', { hasText: 'atlas_frontend' }).first().locator('button.who'), /^localhost\/atlas_frontend\S*$/],
    ['/containers', page.locator('.line', { has: page.locator('.name', { hasText: /^harbor-devbox/ }) }).first().locator('button.who'), /^harbor-devbox$/],
    ['/', page.locator('a.name', { hasText: /^harbor$/ }), /^harbor$/],
  ]) {
    if (path !== '/images') await page.goto(base + path);
    await control.waitFor();
    await tabTo(page, control);
    await page.waitForTimeout(400);
    assert.equal(await tip.count(), 0, `${path}: it can be read as it is`);
    await cut('3rem');
    await tabTo(page, control);
    await tip.waitFor({ timeout: 1000 });
    assert.match(await tip.textContent(), whole);
    // Given the room again, there's nothing more to say.
    await cut('none');
    await tip.waitFor({ state: 'detached', timeout: 1000 });
  }
  assert.deepEqual(errors, []);
  await close();
});
