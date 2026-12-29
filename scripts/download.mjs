#!/usr/bin/env node
/**
 * Downloads the aggregate ZIP archives produced by https://proton-generation.github.io/
 * with EVERY available obfuscation option enabled, using documented recommended values:
 *
 *   Endpoint port: 443, MTU: 1320
 *   AWG 1.0: custom Jc=8, Jmin=8, Jmax=80 (kernel module README recommended values)
 *   AWG 2.0: I1 generated from a QUIC ClientHello domain + I2..I5 CPS signature packets
 *   AWG 3.0: ContentPaddingAddition=0-64, MaxHandshakeAttempts=18-26,
 *            KeepaliveTimeout=8-12, RejectAfterTime=171-196,
 *            RekeyAfterTime=110-130, RekeyTimeout=6-9
 *   AWG 3.1: RandomTrailers=on, DisableCookies=on
 *   Exclude LAN: on (where the site allows it), PersistentKeepalive=25
 *
 * Variants (flat in zips/):
 *   ProtonVPN_AmneziaWG_All.zip
 *   ProtonVPN_WireSock_QUIC_All.zip   (WireSock Ip=quic, Ib=chrome)
 *   ProtonVPN_WireSock_DNS_All.zip    (WireSock Ip=dns,  Ib=chrome)
 *   ProtonVPN_Clash_All.zip           (per-server YAML, all options enabled)
 *   ProtonVPN_Xray_All.zip            (per-server JSON, all options enabled)
 *
 * Also builds combined/ProtonVPN_Clash_All.yaml (all proxies in one file) and
 * combined/ProtonVPN_Xray_All.json (all servers in one file).
 */
import { chromium } from 'playwright';
import JSZip from 'jszip';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { buildCombined } from './build-combined.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SITE = process.env.SITE_URL || 'https://proton-generation.github.io/';
const OUT_DIR = path.resolve(ROOT, process.env.OUT_DIR || 'zips');

const SETTINGS = {
  port: '443',
  mtu: '1320',
  i1Domain: 'www.cloudflare.com',
  awg1: { jc: '8', jmin: '8', jmax: '80' },
  awg2: {
    i2: '<b 0xf6ab3267fa><t><rc 20><r 80>',
    i3: '<r 200>',
    i4: '<t><rc 24><r 100>',
    i5: '<rd 24><r 120>',
  },
  wiresock: { id: 'apteka.ru', ib: 'chrome' },
  awg3: { cpa: '0-64', mha: '18-26', kt: '8-12', rat: '171-196', rkat: '110-130', rt: '6-9' },
  keepalive: '25',
};

const VARIANTS = [
  { id: 'amneziawg', radio: 'awg', label: 'AmneziaWG', file: 'ProtonVPN_AmneziaWG_All.zip', kind: 'conf' },
  { id: 'wiresock_quic', radio: 'wiresock', label: 'WireSock (Ip=quic, Ib=chrome)', ip: 'quic', file: 'ProtonVPN_WireSock_QUIC_All.zip', kind: 'wiresock' },
  { id: 'wiresock_dns', radio: 'wiresock', label: 'WireSock (Ip=dns, Ib=chrome)', ip: 'dns', file: 'ProtonVPN_WireSock_DNS_All.zip', kind: 'wiresock' },
  { id: 'clash', radio: 'clash', label: 'Clash', file: 'ProtonVPN_Clash_All.zip', kind: 'clash' },
  { id: 'xray', radio: 'xray', label: 'Xray', file: 'ProtonVPN_Xray_All.zip', kind: 'xray' },
];

const log = (...args) => console.log(new Date().toISOString(), ...args);

async function setCheckbox(page, id, value) {
  await page.evaluate(({ id, value }) => {
    const el = document.getElementById(id);
    if (!el || el.disabled) return;
    if (el.checked !== value) {
      el.checked = value;
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }, { id, value });
}

async function setInput(page, id, value) {
  await page.evaluate(({ id, value }) => {
    const el = document.getElementById(id);
    if (!el || el.disabled) return;
    el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }, { id, value });
}

async function setSelect(page, id, value) {
  await page.evaluate(({ id, value }) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }, { id, value });
}

async function applyProfile(page, variant, i1) {
  // 1. Client
  await page.evaluate((radioId) => {
    const el = document.getElementById(radioId);
    if (!el) throw new Error('client radio not found: ' + radioId);
    el.checked = true;
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }, variant.radio);
  await page.waitForTimeout(300);

  // Endpoint port + MTU
  await page.evaluate((port) => {
    const r = document.querySelector(`input[name="wgPort"][value="${port}"]`);
    if (!r) throw new Error('port radio not found: ' + port);
    r.checked = true;
    r.dispatchEvent(new Event('change', { bubbles: true }));
  }, SETTINGS.port);
  await setInput(page, 'mtu', SETTINGS.mtu);

  // AWG 1.0: custom recommended junk values
  await setCheckbox(page, 'switchOption1', true);
  await page.evaluate(() => {
    const r = document.getElementById('junk3');
    r.checked = true;
    r.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await setInput(page, 'jc1', SETTINGS.awg1.jc);
  await setInput(page, 'jmin1', SETTINGS.awg1.jmin);
  await setInput(page, 'jmax1', SETTINGS.awg1.jmax);

  // AWG 2.0
  await setCheckbox(page, 'switchOption2', true);
  if (variant.radio === 'wiresock') {
    await setInput(page, 'id', SETTINGS.wiresock.id);
    await setSelect(page, 'ip', variant.ip);
    await setSelect(page, 'ib', SETTINGS.wiresock.ib);
  } else {
    await setInput(page, 'i1', i1);
    await setInput(page, 'i2', SETTINGS.awg2.i2);
    await setInput(page, 'i3', SETTINGS.awg2.i3);
    await setInput(page, 'i4', SETTINGS.awg2.i4);
    await setInput(page, 'i5', SETTINGS.awg2.i5);
  }

  // AWG 3.0 (disabled by the site for Xray)
  const awg3Enabled = await page.evaluate(() => {
    const el = document.getElementById('switchOption3');
    return !!el && !el.disabled;
  });
  if (awg3Enabled) {
    await setCheckbox(page, 'switchOption3', true);
    await setInput(page, 'cpaInput', SETTINGS.awg3.cpa);
    await setInput(page, 'mhaInput', SETTINGS.awg3.mha);
    await setInput(page, 'ktInput', SETTINGS.awg3.kt);
    await setInput(page, 'ratInput', SETTINGS.awg3.rat);
    await setInput(page, 'rkatInput', SETTINGS.awg3.rkat);
    await setInput(page, 'rtInput', SETTINGS.awg3.rt);
  }

  // AWG 3.1 (disabled by the site for Xray)
  const awg31Enabled = await page.evaluate(() => {
    const el = document.getElementById('switchOption6');
    return !!el && !el.disabled;
  });
  if (awg31Enabled) {
    await setCheckbox(page, 'switchOption6', true);
    await setCheckbox(page, 'switchOption7', true);
    await setCheckbox(page, 'switchOption8', true);
  }

  // Exclude LAN (disabled by the site for Clash and Xray)
  const lanEnabled = await page.evaluate(() => {
    const el = document.getElementById('switchOption4');
    return !!el && !el.disabled;
  });
  await setCheckbox(page, 'switchOption4', lanEnabled);

  // PersistentKeepalive (disabled by the site for Clash)
  const kaEnabled = await page.evaluate(() => {
    const el = document.getElementById('switchOption5');
    return !!el && !el.disabled;
  });
  if (kaEnabled) {
    await setCheckbox(page, 'switchOption5', true);
    await setInput(page, 'keepaliveInput', SETTINGS.keepalive);
  }

  await page.waitForTimeout(250);
  await page.waitForFunction(
    () => {
      const b = document.getElementById('btnGenerate');
      return b && !b.disabled && b.textContent === 'Сгенерировать конфиг';
    },
    null,
    { timeout: 60000 },
  );
}

/** Validate every entry of a downloaded archive against the expected profile. */
async function validateZip(file, variant, i1, i1Hex) {
  const zip = await JSZip.loadAsync(await fs.readFile(file));
  const entries = Object.keys(zip.files).filter((n) => !zip.files[n].dir);
  if (entries.length === 0) throw new Error(`${variant.file}: empty archive`);
  const expect = (cond, msg) => { if (!cond) throw new Error(`${variant.file}: ${msg}`); };
  for (const name of entries) {
    const text = await zip.file(name).async('string');
    if (variant.kind === 'conf' || variant.kind === 'wiresock') {
      for (const line of [
        `Endpoint = `, `:${SETTINGS.port}`, `MTU = ${SETTINGS.mtu}`,
        `Jc = ${SETTINGS.awg1.jc}`, `Jmin = ${SETTINGS.awg1.jmin}`, `Jmax = ${SETTINGS.awg1.jmax}`,
        `ContentPaddingAddition = ${SETTINGS.awg3.cpa}`,
        `MaxHandshakeAttempts = ${SETTINGS.awg3.mha}`,
        `KeepaliveTimeout = ${SETTINGS.awg3.kt}`,
        `RejectAfterTime = ${SETTINGS.awg3.rat}`,
        `RekeyAfterTime = ${SETTINGS.awg3.rkat}`,
        `RekeyTimeout = ${SETTINGS.awg3.rt}`,
        `RandomTrailers = on`, `DisableCookies = on`, `PersistentKeepalive = ${SETTINGS.keepalive}`,
      ]) expect(text.includes(line), `${name} missing "${line}"`);
      const ep = text.match(/^Endpoint = (\S+):(\d+)\s*$/m);
      expect(ep && ep[2] === SETTINGS.port, `${name} endpoint port is not ${SETTINGS.port}`);
      // Exclude LAN: AllowedIPs must not be the default full tunnel
      const allowed = text.match(/^AllowedIPs = (.*)$/m);
      expect(allowed && !/^0\.0\.0\.0\/0, ::\/0\s*$/.test(allowed[1]), `${name} Exclude LAN not applied`);
      if (variant.kind === 'conf') {
        for (const line of [
          `I1 = <b 0x`, `I2 = ${SETTINGS.awg2.i2}`, `I3 = ${SETTINGS.awg2.i3}`,
          `I4 = ${SETTINGS.awg2.i4}`, `I5 = ${SETTINGS.awg2.i5}`,
        ]) expect(text.includes(line), `${name} missing "${line}"`);
        expect(text.includes(`I1 = ${i1}`), `${name} I1 not set to generated QUIC signature`);
      } else {
        for (const line of [
          `Id = ${SETTINGS.wiresock.id}`, `Ip = ${variant.ip}`, `Ib = ${SETTINGS.wiresock.ib}`,
        ]) expect(text.includes(line), `${name} missing "${line}"`);
      }
    } else if (variant.kind === 'clash') {
      const doc = parseYaml(text, { merge: true });
      const p = (doc.proxies || []).find((x) => x && x.type === 'wireguard');
      expect(p, `${name} has no wireguard proxy`);
      expect(String(p.port) === SETTINGS.port, `${name} port ${p.port}`);
      expect(String(p.mtu) === SETTINGS.mtu, `${name} mtu ${p.mtu}`);
      const o = p['amnezia-wg-option'] || {};
      expect(String(o.jc) === SETTINGS.awg1.jc && String(o.jmin) === SETTINGS.awg1.jmin && String(o.jmax) === SETTINGS.awg1.jmax, `${name} AWG1 junk mismatch`);
      expect(String(o.i1) === i1, `${name} I1 mismatch`);
      expect(String(o.i2) === SETTINGS.awg2.i2 && String(o.i3) === SETTINGS.awg2.i3 && String(o.i4) === SETTINGS.awg2.i4 && String(o.i5) === SETTINGS.awg2.i5, `${name} I2-I5 mismatch`);
      expect(String(o['content-padding-addition']) === SETTINGS.awg3.cpa, `${name} cpa mismatch`);
      expect(String(o['max-handshake-attempts']) === SETTINGS.awg3.mha, `${name} mha mismatch`);
      expect(String(o['keepalive-timeout']) === SETTINGS.awg3.kt, `${name} kt mismatch`);
      expect(String(o['reject-after-time']) === SETTINGS.awg3.rat, `${name} rat mismatch`);
      expect(String(o['rekey-after-time']) === SETTINGS.awg3.rkat, `${name} rkat mismatch`);
      expect(String(o['rekey-timeout']) === SETTINGS.awg3.rt, `${name} rt mismatch`);
      expect(o['random-trailers'] === true, `${name} random-trailers not enabled`);
      expect(o['disable-cookies'] === true, `${name} disable-cookies not enabled`);
    } else if (variant.kind === 'xray') {
      const doc = JSON.parse(text);
      const wg = (doc.outbounds || []).find((x) => x.protocol === 'wireguard');
      const noise = (doc.outbounds || []).find((x) => x.protocol === 'freedom');
      expect(wg, `${name} has no wireguard outbound`);
      const peer = wg.settings.peers[0];
      expect(String(peer.endpoint).endsWith(':' + SETTINGS.port), `${name} endpoint ${peer.endpoint}`);
      expect(String(wg.settings.mtu) === SETTINGS.mtu, `${name} mtu ${wg.settings.mtu}`);
      expect(String(peer.keepAlive) === SETTINGS.keepalive, `${name} keepAlive ${peer.keepAlive}`);
      const noises = noise?.settings?.noises || [];
      expect(noises.length === Number(SETTINGS.awg1.jc) + 1, `${name} noises length ${noises.length}`);
      expect(noises[0].type === 'hex' && noises[0].packet === i1Hex, `${name} I1 noise mismatch`);
      expect(noises[0].delay === '1-2', `${name} noise delay mismatch`);
      for (let i = 1; i < noises.length; i++) {
        expect(noises[i].type === 'rand' && noises[i].packet === `${SETTINGS.awg1.jmin}-${SETTINGS.awg1.jmax}`, `${name} noise[${i}] mismatch`);
      }
    }
  }
  return entries.length;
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
      typeof generateI1FromDomain === 'function' &&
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
  log(`Servers loaded: ${serverCount}`);

  // Generate a QUIC ClientHello signature from a real domain for I1.
  const i1 = await page.evaluate((d) => window.generateI1FromDomain(d), SETTINGS.i1Domain);
  if (!i1 || !/^<b 0x[0-9a-f]+>$/i.test(i1)) throw new Error('Failed to generate I1 from domain: ' + i1);
  const i1Hex = i1.match(/0x([0-9a-fA-F]+)/)[1];
  log(`Generated I1 from ${SETTINGS.i1Domain} (${i1Hex.length / 2} bytes)`);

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

  await fs.mkdir(OUT_DIR, { recursive: true });
  // Remove stale archives from earlier layouts (Countries zips, old WireSock zip).
  const produced = new Set(VARIANTS.map((v) => v.file));
  const accountOwned = /^ProtonVPN_(OVPN_.*|WireGuard)\.zip$/i;
  for (const name of await fs.readdir(OUT_DIR)) {
    if (/\.zip$/i.test(name) && !produced.has(name) && !accountOwned.test(name)) {
      await fs.rm(path.join(OUT_DIR, name), { force: true });
    }
  }

  const manifestPath = path.join(ROOT, 'manifest.json');
  let previousManifest = {};
  try {
    previousManifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  } catch {}
  const manifest = {
    ...previousManifest,
    generatedAt: new Date().toISOString(),
    source: SITE,
    serverCount,
    settings: SETTINGS,
    zips: {},
  };

  for (const variant of VARIANTS) {
    log(`--- ${variant.label} ---`);
    await applyProfile(page, variant, i1);
    await page.waitForFunction(
      () => {
        const btn = document.getElementById('btnDwnlAll');
        return btn && !btn.disabled;
      },
      null,
      { timeout: 120000 },
    );
    let download;
    try {
      [download] = await Promise.all([
        page.waitForEvent('download', { timeout: 240000 }),
        page.evaluate(() => document.getElementById('btnDwnlAll').click()),
      ]);
    } catch (err) {
      throw new Error(`Download failed for ${variant.label}: ${err.message} | alert: ${await alertText()}`);
    }
    const dest = path.join(OUT_DIR, variant.file);
    await download.saveAs(dest);
    const size = (await fs.stat(dest)).size;
    const entries = await validateZip(dest, variant, i1, i1Hex);
    if (entries !== serverCount) {
      log(`  note: archive has ${entries} entries, server list has ${serverCount}`);
    }
    log(`  saved ${path.relative(ROOT, dest)} (${entries} entries, ${size} bytes)`);
    manifest.zips[variant.id] = {
      label: variant.label,
      file: path.posix.join('zips', variant.file),
      entries,
      bytes: size,
    };
  }

  // Build combined Clash YAML and combined Xray JSON from the downloaded archives.
  const combined = await buildCombined();
  manifest.combined = {
    clash: { file: combined.clash.file, proxies: combined.clash.proxies },
    xray: { file: combined.xray.file, servers: combined.xray.servers, inbounds: combined.xray.inbounds, outbounds: combined.xray.outbounds },
    chained: combined.chained,
  };
  log(`Combined: ${combined.clash.file} (${combined.clash.proxies} proxies), ${combined.xray.file} (${combined.xray.servers} servers)`);
  log(`Chained via ${combined.chained.socks}: ${combined.chained.clash.file}, ${combined.chained.xray.file}`);

  await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  log('Done. Manifest written.');
  await browser.close();
}

main().catch((err) => {
  console.error('FATAL:', err);
  process.exit(1);
});
