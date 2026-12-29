#!/usr/bin/env node
/**
 * Logs into a Proton VPN account, reads the OpenVPN username/password from the
 * account settings, downloads every available Free-server OpenVPN configuration
 * over TCP, embeds the credentials inline into each .ovpn file, and packs all of
 * them (flat, no subfolder) into zips/ProtonVPN_OVPN_TCP.zip.
 *
 * Environment variables:
 *   PROTON_EMAIL / PROTON_PASSWORD  Proton Account credentials (required)
 *   OUT_DIR                         zip output directory (default: zips)
 *   PLAYWRIGHT_CHROMIUM_EXECUTABLE  optional local Chromium binary
 *   PROTON_HEADLESS                 "false" to watch the browser (default: true)
 */
import { chromium } from 'playwright';
import JSZip from 'jszip';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.resolve(ROOT, process.env.OUT_DIR || 'zips');
const ZIP_NAME = 'ProtonVPN_OVPN_TCP.zip';
const EMAIL = process.env.PROTON_EMAIL;
const PASSWORD = process.env.PROTON_PASSWORD;

if (!EMAIL || !PASSWORD) {
  console.error('FATAL: PROTON_EMAIL and PROTON_PASSWORD must be set.');
  process.exit(1);
}

const log = (...args) => console.log(new Date().toISOString(), ...args);

/** Replace `auth-user-pass` with an inline credentials block (OpenVPN 2.6+). */
function embedCredentials(text, username, password) {
  const clean = text.replace(/\r\n/g, '\n');
  const block = `<auth-user-pass>\n${username}\n${password}\n</auth-user-pass>`;
  if (/^auth-user-pass[ \t]*$/m.test(clean)) {
    return clean.replace(/^auth-user-pass[ \t]*$/m, block);
  }
  if (/<auth-user-pass>/.test(clean)) {
    return clean.replace(/<auth-user-pass>[\s\S]*?<\/auth-user-pass>/, block);
  }
  return clean + '\n' + block + '\n';
}

async function login(page) {
  log('Logging in to account.protonvpn.com...');
  await page.goto('https://account.protonvpn.com/login', { waitUntil: 'domcontentloaded', timeout: 90000 });
  await page.waitForSelector('#username', { timeout: 60000 });
  await page.fill('#username', EMAIL);
  await page.click('button[type=submit]');
  await page.waitForSelector('#password', { timeout: 60000 });
  await page.fill('#password', PASSWORD);
  await page.click('button[type=submit]');

  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    await page.waitForTimeout(2000);
    const url = new URL(page.url());
    if (!url.pathname.startsWith('/login')) {
      await page.waitForTimeout(3000);
      log('Logged in:', new URL(page.url()).pathname);
      return;
    }
    const body = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
    if (/captcha|human verification|verify you are human|security challenge/i.test(body) ||
        (await page.locator('iframe[title*="captcha" i], iframe[src*="captcha" i]').count()) > 0) {
      throw new Error('Login blocked by human verification / CAPTCHA: ' + body.slice(0, 300));
    }
  }
  throw new Error('Login did not complete, still at ' + page.url());
}

async function getOpenVpnCredentials(page) {
  log('Reading OpenVPN username/password from account settings...');
  await page.goto('https://account.protonvpn.com/account-password', { waitUntil: 'domcontentloaded', timeout: 90000 });
  const section = page.locator('#section-openvpn');
  await section.waitFor({ state: 'visible', timeout: 60000 });
  await section.scrollIntoViewIfNeeded();
  await page.waitForFunction(
    () => {
      const c = document.querySelectorAll('#section-openvpn code');
      return c.length >= 2 && c[0].textContent.trim().length > 0 && c[1].textContent.trim().length > 0;
    },
    null,
    { timeout: 60000 },
  );

  const codes = section.locator('code');
  const username = (await codes.nth(0).innerText()).trim();
  if (!username) throw new Error('OpenVPN username not found');

  // Click "Show" to reveal the OpenVPN password.
  const showBtn = section.locator('button[title="Show"]');
  await showBtn.click();
  await page.waitForFunction(
    () => {
      const codes = document.querySelectorAll('#section-openvpn code');
      return codes.length > 1 && !codes[1].innerText.includes('•');
    },
    null,
    { timeout: 15000 },
  );
  const password = (await codes.nth(1).innerText()).trim();
  if (!password) throw new Error('OpenVPN password not found');
  log(`OpenVPN username: ${username} (password length ${password.length})`);
  return { username, password };
}

async function downloadConfigs(page, tmpDir) {
  log('Opening OpenVPN configuration files page...');
  await page.goto('https://account.protonvpn.com/downloads', { waitUntil: 'domcontentloaded', timeout: 90000 });
  const section = page.locator('#section-openvpn-configuration-files');
  await section.waitFor({ state: 'visible', timeout: 60000 });
  await section.scrollIntoViewIfNeeded();

  // 2. Select protocol: TCP
  await section.locator('label[for="protocol-radio_1"]').click();
  await page.waitForFunction(
    () => document.getElementById('protocol-radio_1')?.checked === true,
    null,
    { timeout: 15000 },
  );

  // 3. Category: Free server configs
  const freeRadio = section.locator('label[for="category-radio_2"]');
  if (await freeRadio.count()) {
    const checked = await page.evaluate(() => document.getElementById('category-radio_2')?.checked);
    if (!checked) await freeRadio.click();
  }
  await page.waitForFunction(
    () => document.querySelectorAll('#section-openvpn-configuration-files table tbody tr').length > 0,
    null,
    { timeout: 60000 },
  );
  await page.waitForTimeout(1500);

  const buttons = section.locator('table button', { hasText: 'Download' });
  const count = await buttons.count();
  log(`Found ${count} Free server configs; downloading over TCP...`);
  if (count === 0) throw new Error('No OpenVPN download buttons found on the page');

  const files = [];
  for (let i = 0; i < count; i++) {
    const btn = buttons.nth(i);
    await btn.waitFor({ state: 'visible', timeout: 30000 });
    // Wait until button is not busy.
    await page.waitForFunction(
      (idx) => {
        const b = document.querySelectorAll('#section-openvpn-configuration-files table button');
        const dl = [...b].filter(x => /download/i.test(x.innerText));
        return dl[idx] && dl[idx].getAttribute('aria-busy') !== 'true' && !dl[idx].disabled;
      },
      i,
      { timeout: 30000 },
    );
    const serverName = (await btn.locator('xpath=ancestor::tr').locator('td').first().innerText()).trim();
    let download;
    try {
      [download] = await Promise.all([
        page.waitForEvent('download', { timeout: 60000 }),
        btn.click(),
      ]);
    } catch (err) {
      throw new Error(`Download failed for ${serverName}: ${err.message}`);
    }
    const suggested = download.suggestedFilename();
    const dest = path.join(tmpDir, suggested);
    await download.saveAs(dest);
    files.push({ serverName, suggested, dest });
    if ((i + 1) % 20 === 0 || i + 1 === count) log(`  downloaded ${i + 1}/${count}`);
  }
  return files;
}

async function main() {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'proton-ovpn-'));
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined;
  const headless = process.env.PROTON_HEADLESS !== 'false';
  const browser = await chromium.launch({ headless, executablePath });
  const context = await browser.newContext({
    acceptDownloads: true,
    locale: 'en-US',
    viewport: { width: 1366, height: 2000 },
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  });
  const page = await context.newPage();
  page.on('pageerror', (e) => log('[pageerror]', e.message.slice(0, 200)));

  try {
    await login(page);
    const { username, password } = await getOpenVpnCredentials(page);
    const files = await downloadConfigs(page, tmpDir);

    const zip = new JSZip();
    const configs = [];

    for (const f of files) {
      let text = await fs.readFile(f.dest, 'utf8');
      if (!/^proto\s+tcp\b/m.test(text)) {
        throw new Error(`${f.suggested} is not a TCP config`);
      }
      // Server-specific username suffix from the generated comments, e.g.
      // "Please use "USER+b:0" in order to enforce exiting through CA-FREE#7."
      const m = text.match(/Please use "([^"]+)" in order to enforce exiting through/);
      const user = m ? m[1] : username;
      text = embedCredentials(text, user, password);
      if (!/<auth-user-pass>\n[^\n]+\n[^\n]+\n<\/auth-user-pass>/.test(text)) {
        throw new Error(`Failed to embed credentials in ${f.suggested}`);
      }
      const outName = f.suggested.replace(/\.ovpn$/i, '') + '.ovpn';
      // Flat inside the archive: no subfolder.
      zip.file(outName, text, { createFolders: false });
      configs.push({ server: f.serverName, file: outName });
    }
    configs.sort((a, b) => a.server.localeCompare(b.server, 'en', { numeric: true }));

    await fs.mkdir(OUT_DIR, { recursive: true });
    const zipPath = path.join(OUT_DIR, ZIP_NAME);
    const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    await fs.writeFile(zipPath, buf);
    const entries = Object.keys(zip.files).filter((n) => !zip.files[n].dir).length;
    log(`Wrote zips/${ZIP_NAME} (${entries} configs, ${buf.length} bytes)`);

    // Merge into the root manifest.json (written first by download.mjs).
    const manifestPath = path.join(ROOT, 'manifest.json');
    let manifest = {};
    try {
      manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
    } catch {}
    manifest.ovpn = {
      generatedAt: new Date().toISOString(),
      protocol: 'tcp',
      account: EMAIL.replace(/^(.).*(@.*)$/, '$1***$2'),
      archive: path.posix.join('zips', ZIP_NAME),
      entries,
      bytes: buf.length,
      configs,
    };
    await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    log(`Done. Embedded credentials into ${configs.length} configs.`);
  } finally {
    await browser.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('FATAL:', err.message || err);
  process.exit(1);
});
