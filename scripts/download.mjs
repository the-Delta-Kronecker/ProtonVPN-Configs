#!/usr/bin/env node
/**
 * Downloads the aggregate ZIP archives produced by https://proton-generation.github.io/
 * for every client variant (AmneziaWG, WireSock, Clash, Xray):
 *   - ProtonVPN_All.zip       (every server)
 *   - ProtonVPN_Countries.zip (lowest-load server per country)
 *
 * The page is driven in a real headless browser, so the archives are exactly what the
 * site's buttons hand out. Output layout:
 *   zips/<client>/ProtonVPN_All.zip
 *   zips/<client>/ProtonVPN_Countries.zip
 *   zips/manifest.json
 */
import { chromium } from 'playwright';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SITE = process.env.SITE_URL || 'https://proton-generation.github.io/';
const OUT_DIR = path.resolve(ROOT, process.env.OUT_DIR || 'zips');

const CLIENTS = [
  { id: 'amneziawg', radio: 'awg', label: 'AmneziaWG' },
  { id: 'wiresock', radio: 'wiresock', label: 'WireSock' },
  { id: 'clash', radio: 'clash', label: 'Clash' },
  { id: 'xray', radio: 'xray', label: 'Xray' },
];

const DOWNLOADS = [
  { key: 'all', button: 'btnDwnlAll', label: 'all servers' },
  { key: 'countries', button: 'btnDwnlCountry', label: 'per country' },
];

const log = (...args) => console.log(new Date().toISOString(), ...args);

/** Count entries in a ZIP by reading the End Of Central Directory record. */
async function zipEntryCount(file) {
  const buf = await fs.readFile(file);
  if (buf.length < 22 || buf[0] !== 0x50 || buf[1] !== 0x4b) {
    throw new Error(`${file} is not a ZIP archive (bad magic)`);
  }
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      return buf.readUInt16LE(i + 10);
    }
  }
  throw new Error(`${file} has no end-of-central-directory record`);
}

async function main() {
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined;
  const browser = await chromium.launch({ headless: true, executablePath });
  const context = await browser.newContext({ acceptDownloads: true });
  const page = await context.newPage();

  page.on('console', (msg) => {
    if (msg.type() === 'error') log('[browser error]', msg.text());
  });
  page.on('pageerror', (err) => log('[pageerror]', err.message));

  // The flag-emoji polyfill is purely cosmetic and its CDN can be slow.
  await page.route(/skypack\.dev/, (route) => route.abort());

  const alertText = () =>
    page.evaluate(() => {
      const box = document.getElementById('alertBox');
      return box ? box.textContent.trim() : '';
    });

  log('Opening', SITE);
  await page.goto(SITE, { waitUntil: 'domcontentloaded', timeout: 90000 });
  await page.waitForFunction(
    () =>
      typeof connectProxy === 'function' &&
      typeof generateConfig === 'function' &&
      typeof JSZip !== 'undefined' &&
      typeof nacl !== 'undefined',
    null,
    { timeout: 90000 },
  );

  log('Creating temporary ProtonVPN session...');
  await page.evaluate(() => document.getElementById('btnConnect').click());
  await page.waitForFunction(
    () => {
      const step2 = document.getElementById('step2');
      return step2 && !step2.classList.contains('hidden') &&
        document.querySelectorAll('#serverSelect option').length > 0;
    },
    null,
    { timeout: 180000 },
  );
  const serverCount = await page.evaluate(
    () => document.querySelectorAll('#serverSelect option').length,
  );
  const countryCount = await page.evaluate(
    () => document.querySelectorAll('#filterContainer .filter-option').length - 1,
  );
  log(`Servers loaded: ${serverCount} across ${countryCount} countries`);

  // Generate one config to create the WireGuard key/certificate and reveal step 3.
  await page.evaluate(() => document.getElementById('btnGenerate').click());
  await page.waitForFunction(
    () => {
      const ta = document.getElementById('wgConfigText');
      const btn = document.getElementById('btnGenerate');
      return ta && ta.value.length > 50 && btn && !btn.disabled;
    },
    null,
    { timeout: 120000 },
  );

  await fs.rm(OUT_DIR, { recursive: true, force: true });
  await fs.mkdir(OUT_DIR, { recursive: true });

  const manifest = {
    generatedAt: new Date().toISOString(),
    source: SITE,
    serverCount,
    countryCount,
    clients: {},
  };

  for (const client of CLIENTS) {
    log(`--- ${client.label} ---`);
    await page.evaluate((radioId) => {
      const radio = document.getElementById(radioId);
      if (!radio) throw new Error('radio not found: ' + radioId);
      radio.checked = true;
      radio.dispatchEvent(new Event('change', { bubbles: true }));
    }, client.radio);
    // Radio change triggers an async generateConfig(); wait for it to settle.
    await page.waitForTimeout(400);
    await page.waitForFunction(
      () => {
        const btn = document.getElementById('btnGenerate');
        return btn && !btn.disabled && btn.textContent === 'Сгенерировать конфиг';
      },
      null,
      { timeout: 120000 },
    );
    const radioChecked = await page.evaluate(
      (id) => document.getElementById(id).checked,
      client.radio,
    );
    if (!radioChecked) throw new Error(`failed to select client ${client.id}`);

    const dir = path.join(OUT_DIR, client.id);
    await fs.mkdir(dir, { recursive: true });
    manifest.clients[client.id] = { label: client.label };

    for (const dl of DOWNLOADS) {
      await page.waitForFunction(
        (id) => {
          const btn = document.getElementById(id);
          return btn && !btn.disabled;
        },
        dl.button,
        { timeout: 120000 },
      );
      log(`Downloading ${client.label} / ${dl.label}...`);
      let download;
      try {
        [download] = await Promise.all([
          page.waitForEvent('download', { timeout: 240000 }),
          page.evaluate((id) => document.getElementById(id).click(), dl.button),
        ]);
      } catch (err) {
        throw new Error(
          `Download failed for ${client.label}/${dl.label}: ${err.message} | alert: ${await alertText()}`,
        );
      }
      const suggested = download.suggestedFilename() || 'ProtonVPN.zip';
      const dest = path.join(dir, suggested);
      await download.saveAs(dest);
      const size = (await fs.stat(dest)).size;
      const entries = await zipEntryCount(dest);
      if (entries === 0) throw new Error(`Downloaded archive is empty: ${dest}`);
      log(`  saved ${path.relative(ROOT, dest)} (${entries} entries, ${size} bytes)`);
      manifest.clients[client.id][dl.key] = {
        file: path.posix.join('zips', client.id, suggested),
        entries,
        bytes: size,
      };
    }
  }

  await fs.writeFile(
    path.join(OUT_DIR, 'manifest.json'),
    JSON.stringify(manifest, null, 2) + '\n',
    'utf8',
  );
  log('Done. Manifest written.');
  await browser.close();
}

main().catch((err) => {
  console.error('FATAL:', err);
  process.exit(1);
});
