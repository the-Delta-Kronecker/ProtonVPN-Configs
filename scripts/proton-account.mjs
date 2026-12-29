#!/usr/bin/env node
/**
 * Logs into a Proton VPN account and downloads the configs available on the
 * Downloads page into flat archives inside zips/:
 *
 *   zips/ProtonVPN_OVPN_TCP.zip  - all Free-server OpenVPN configs over TCP,
 *                                  inline username/password embedded
 *   zips/ProtonVPN_OVPN_UDP.zip  - same over UDP
 *   zips/ProtonVPN_WireGuard.zip - WireGuard configs for all Free servers
 *
 * OpenVPN credentials are read from the account page (OpenVPN username/password).
 * Existing WireGuard configs are reused from zips/ProtonVPN_WireGuard.zip; only
 * servers that are new (or all servers when WIREGUARD_REFRESH=true) are created
 * through the WireGuard "Create" form, because Proton does not store private
 * keys and only shows/serves them once at creation time.
 *
 * Environment variables:
 *   PROTON_EMAIL / PROTON_PASSWORD  Proton Account credentials (required)
 *   OUT_DIR                         zip output directory (default: zips)
 *   WIREGUARD_REFRESH               "true"/"1" to recreate every WireGuard config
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
const EMAIL = process.env.PROTON_EMAIL;
const PASSWORD = process.env.PROTON_PASSWORD;
const REFRESH_WG = /^(1|true|yes)$/i.test(process.env.WIREGUARD_REFRESH || '');
const WG_ZIP_NAME = 'ProtonVPN_WireGuard.zip';
const OVPN_ZIP = { tcp: 'ProtonVPN_OVPN_TCP.zip', udp: 'ProtonVPN_OVPN_UDP.zip' };
const OVPN_RADIO = { tcp: 'protocol-radio_1', udp: 'protocol-radio_0' };
const WG_DEVICE_NAME = 'proton-daily';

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

/** Download every Free-server .ovpn config for one protocol (tcp/udp). */
async function downloadOvpnProtocol(page, tmpDir, protocol) {
  log(`--- OpenVPN ${protocol.toUpperCase()} ---`);
  await page.goto('https://account.protonvpn.com/downloads', { waitUntil: 'domcontentloaded', timeout: 90000 });
  const section = page.locator('#section-openvpn-configuration-files');
  await section.waitFor({ state: 'visible', timeout: 60000 });
  await section.scrollIntoViewIfNeeded();

  const radioId = OVPN_RADIO[protocol];
  await section.locator(`label[for="${radioId}"]`).click();
  await page.waitForFunction(
    (id) => document.getElementById(id)?.checked === true,
    radioId,
    { timeout: 15000 },
  );

  // Category: Free server configs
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
  log(`Found ${count} Free server configs (${protocol.toUpperCase()}); downloading...`);
  if (count === 0) throw new Error('No OpenVPN download buttons found on the page');

  const files = [];
  for (let i = 0; i < count; i++) {
    const btn = buttons.nth(i);
    await btn.waitFor({ state: 'visible', timeout: 30000 });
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
      throw new Error(`Download failed for ${serverName} (${protocol}): ${err.message}`);
    }
    const suggested = download.suggestedFilename();
    const dest = path.join(tmpDir, `${protocol}-${suggested}`);
    await download.saveAs(dest);
    files.push({ serverName, suggested, dest });
    if ((i + 1) % 20 === 0 || i + 1 === count) log(`  downloaded ${i + 1}/${count} (${protocol})`);
  }
  return files;
}

/** Read existing WireGuard configs from the previous archive, keyed by server name. */
async function loadExistingWireGuard(zipPath) {
  const map = new Map();
  let buf;
  try {
    buf = await fs.readFile(zipPath);
  } catch {
    return map;
  }
  const z = await JSZip.loadAsync(buf);
  for (const name of Object.keys(z.files)) {
    if (z.files[name].dir) continue;
    const text = await z.file(name).async('string');
    const pk = (text.match(/^PrivateKey\s*=\s*(.*)$/m) || [])[1] || '';
    if (!pk.trim() || pk.includes('*')) continue; // unusable config, create a fresh one
    const m = text.match(/^#\s*([A-Z]{2}-FREE#\d+)\s*$/m);
    const server = m ? m[1] : name.replace(/\.conf$/i, '').toUpperCase().replace(/-/g, '');
    map.set(server, text);
    log(`  reusing existing WireGuard config for ${server}`);
  }
  return map;
}

/** Collect WireGuard configs for all Free servers on the Downloads page. */
async function collectWireGuard(page, tmpDir) {
  log('--- WireGuard ---');
  const section = page.locator('#section-wireguard-configuration');
  await section.waitFor({ state: 'visible', timeout: 60000 });
  await section.scrollIntoViewIfNeeded();

  // Free server configs category
  const freeChecked = await page.evaluate(() => document.getElementById('category-list-radio_1')?.checked);
  if (!freeChecked) {
    await section.locator('label[for="category-list-radio_1"]').click();
    await page.waitForTimeout(1500);
  }
  await page.waitForFunction(
    () => document.querySelectorAll('#section-wireguard-configuration table tbody tr').length > 0,
    null,
    { timeout: 60000 },
  );

  const servers = await page.evaluate(() => {
    const names = [];
    for (const tr of document.querySelectorAll('#section-wireguard-configuration table tbody tr')) {
      const t = tr.querySelector('td')?.innerText.trim() || '';
      if (/^[A-Z]{2}-FREE#\d+$/.test(t)) names.push(t);
    }
    return [...new Set(names)];
  });
  log(`Free servers listed for WireGuard: ${servers.length}`);

  const zipPath = path.join(OUT_DIR, WG_ZIP_NAME);
  const existing = REFRESH_WG ? new Map() : await loadExistingWireGuard(zipPath);
  if (REFRESH_WG) log('WIREGUARD_REFRESH set: recreating all configs');

  const configs = new Map();
  for (const s of servers) {
    if (existing.has(s)) configs.set(s, existing.get(s));
  }
  const toCreate = servers.filter((s) => !configs.has(s));
  log(`WireGuard: ${configs.size} reused, ${toCreate.length} to create`);

  const writeZip = async (serverList) => {
    const zip = new JSZip();
    const list = [];
    for (const server of [...serverList].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))) {
      const text = configs.get(server);
      if (!text) throw new Error(`Missing WireGuard config for ${server}`);
      const file = `${server.toLowerCase().replace('#', '-')}.conf`;
      zip.file(file, text, { createFolders: false });
      list.push({ server, file });
    }
    await fs.mkdir(OUT_DIR, { recursive: true });
    const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    await fs.writeFile(zipPath, buf);
    return { list, buf };
  };

  let createdCount = 0;
  const failed = [];
  if (toCreate.length) {
    const dialog = page.locator('dialog.modal-two-dialog').first();

    const prepare = async () => {
      await page.locator('#section-wireguard-configuration').scrollIntoViewIfNeeded();
      const freeOk = await page.evaluate(() => document.getElementById('category-list-radio_1')?.checked);
      if (!freeOk) {
        await page.locator('#section-wireguard-configuration label[for="category-list-radio_1"]').click();
        await page.waitForTimeout(1000);
      }
      await page.waitForFunction(
        () => document.querySelectorAll('#section-wireguard-configuration table tbody tr').length > 0,
        null,
        { timeout: 60000 },
      );
      await page.fill('#certificate-device-name', WG_DEVICE_NAME);
    };

    const createOne = async (server) => {
      await prepare();
      // Click that server's Create button in the Free server configs table.
      await page.evaluate((srv) => {
        const rows = [...document.querySelectorAll('#section-wireguard-configuration table tbody tr')];
        const tr = rows.find((r) => (r.querySelector('td')?.textContent || '').trim() === srv);
        if (!tr) throw new Error('row not found for ' + srv);
        const btn = [...tr.querySelectorAll('button')].find((b) => /create/i.test(b.innerText));
        if (!btn) throw new Error('Create button not found for ' + srv);
        btn.click();
      }, server);

      await dialog.waitFor({ state: 'visible', timeout: 30000 });
      await page.waitForFunction(
        () => {
          const ta = document.querySelector('dialog.modal-two-dialog textarea');
          return ta && /^PrivateKey\s*=\s*\S{20,}\s*$/m.test(ta.value) && !ta.value.includes('*****');
        },
        null,
        { timeout: 30000 },
      );
      let download;
      [download] = await Promise.all([
        page.waitForEvent('download', { timeout: 30000 }),
        dialog.locator('button', { hasText: 'Download' }).click(),
      ]);
      const dest = path.join(tmpDir, `wg-${server.replace(/[#]/g, '_')}.conf`);
      await download.saveAs(dest);
      const text = (await fs.readFile(dest, 'utf8')).replace(/\r\n/g, '\n');
      const pk = (text.match(/^PrivateKey\s*=\s*(.*)$/m) || [])[1] || '';
      if (!pk.trim() || pk.includes('*')) {
        throw new Error(`WireGuard config for ${server} has no usable private key`);
      }
      const m = text.match(/^#\s*([A-Z]{2}-FREE#\d+)\s*$/m);
      if (!m || m[1] !== server) {
        throw new Error(`WireGuard config server mismatch: expected ${server}, got ${m ? m[1] : 'none'}`);
      }
      return text;
    };

    const reloadDownloads = async () => {
      try {
        await page.keyboard.press('Escape').catch(() => {});
        await page.goto('https://account.protonvpn.com/downloads', { waitUntil: 'domcontentloaded', timeout: 90000 });
        await page.waitForTimeout(6000);
        await page.locator('#section-wireguard-configuration').scrollIntoViewIfNeeded();
      } catch {}
    };

    let consecutiveFailures = 0;
    for (let i = 0; i < toCreate.length; i++) {
      const server = toCreate[i];
      let ok = false;
      let lastErr = '';
      for (let attempt = 1; attempt <= 2 && !ok; attempt++) {
        try {
          const text = await createOne(server);
          configs.set(server, text);
          // Persist after each creation so a later failure never loses generated keys.
          await writeZip([...configs.keys()]);
          ok = true;
        } catch (err) {
          lastErr = err.message.split('\n')[0];
          log(`  create failed for ${server} (attempt ${attempt}): ${lastErr}`);
          await page.waitForTimeout(attempt * 3000);
          await reloadDownloads();
        }
      }
      if (ok) {
        consecutiveFailures = 0;
        createdCount++;
        log(`  created WireGuard config for ${server} (${createdCount}/${toCreate.length})`);
        // The dialog normally closes itself after the download; make sure it is gone.
        try {
          if (await dialog.isVisible({ timeout: 500 })) {
            await page.keyboard.press('Escape');
            await dialog.waitFor({ state: 'hidden', timeout: 5000 });
          }
        } catch {}
        await page.waitForTimeout(1200);
      } else {
        failed.push(server);
        consecutiveFailures++;
        log(`  skipped ${server}: ${lastErr}`);
        if (consecutiveFailures >= 3) {
          log('  too many consecutive failures; stopping WireGuard creation for this run (remaining servers will be created on later runs)');
          for (let j = i + 1; j < toCreate.length; j++) failed.push(toCreate[j]);
          break;
        }
      }
    }
  }

  // Final flat archive with every server we have a usable config for.
  const available = servers.filter((s) => configs.has(s));
  const { list, buf } = await writeZip(available);
  log(`Wrote zips/${WG_ZIP_NAME} (${list.length}/${servers.length} configs, ${buf.length} bytes; created ${createdCount}, failed ${failed.length})`);
  if (failed.length) log(`WireGuard servers not created this run: ${failed.join(', ')}`);
  return {
    generatedAt: new Date().toISOString(),
    archive: path.posix.join('zips', WG_ZIP_NAME),
    entries: list.length,
    bytes: buf.length,
    created: createdCount,
    reused: list.length - createdCount,
    missing: failed,
    configs: list,
  };
}

async function main() {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'proton-account-'));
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
    await fs.mkdir(OUT_DIR, { recursive: true });

    const ovpnManifest = {
      generatedAt: new Date().toISOString(),
      account: EMAIL.replace(/^(.).*(@.*)$/, '$1***$2'),
      tcp: null,
      udp: null,
    };

    for (const protocol of ['tcp', 'udp']) {
      const files = await downloadOvpnProtocol(page, tmpDir, protocol);
      const zip = new JSZip();
      const configs = [];
      for (const f of files) {
        let text = await fs.readFile(f.dest, 'utf8');
        if (!new RegExp(`^proto\\s+${protocol}\\b`, 'm').test(text)) {
          throw new Error(`${f.suggested} is not a ${protocol} config`);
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
        zip.file(outName, text, { createFolders: false });
        configs.push({ server: f.serverName, file: outName });
      }
      configs.sort((a, b) => a.server.localeCompare(b.server, 'en', { numeric: true }));
      const zipPath = path.join(OUT_DIR, OVPN_ZIP[protocol]);
      const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
      await fs.writeFile(zipPath, buf);
      const entries = Object.keys(zip.files).filter((n) => !zip.files[n].dir).length;
      log(`Wrote zips/${OVPN_ZIP[protocol]} (${entries} configs, ${buf.length} bytes)`);
      ovpnManifest[protocol] = {
        archive: path.posix.join('zips', OVPN_ZIP[protocol]),
        entries,
        bytes: buf.length,
        configs,
      };
    }

    const wireguardManifest = await collectWireGuard(page, tmpDir);

    // Merge into the root manifest.json (written first by download.mjs).
    const manifestPath = path.join(ROOT, 'manifest.json');
    let manifest = {};
    try {
      manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
    } catch {}
    manifest.ovpn = ovpnManifest;
    manifest.wireguard = wireguardManifest;
    await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    log('Done. Manifest updated.');
  } finally {
    await browser.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('FATAL:', err.message || err);
  process.exit(1);
});
