#!/usr/bin/env node
/**
 * Builds the single combined Clash YAML and single combined Xray JSON from the
 * per-server archives produced by download.mjs.
 *
 *   combined/ProtonVPN_Clash_All.yaml  - every server as one proxy in one Clash config
 *   combined/ProtonVPN_Xray_All.json   - every server as its own inbound/outbound pair
 *                                        in one Xray config
 *
 * Proxy-chained versions (everything chained through one local SOCKS port,
 * default 127.0.0.1:9050; override with SOCKS_HOST / SOCKS_PORT):
 *   chained/ProtonVPN_Clash_All.yaml   - every proxy gets dialer-proxy: TOR-SOCKS5
 *   chained/ProtonVPN_Xray_All.json    - wireguard -> noise-out -> socks outbound
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import JSZip from 'jszip';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const PROXY_GROUP = 'PROXY';
const AUTO_GROUP = 'Auto';
const LB_GROUP = 'Load Balance';
const GROUP_URL = 'https://www.gstatic.com/generate_204';

const SOCKS_HOST = process.env.SOCKS_HOST || '127.0.0.1';
const SOCKS_PORT = Number(process.env.SOCKS_PORT || 9050);
const TOR_NAME = 'TOR-SOCKS5';
const CHAIN_SOCKS_TAG = `socks-${SOCKS_PORT}`;

// Top-level section of the reference Clash/Mihomo structure (from the user's ProtonChane project).
const CLASH_HEADER = {
  name: 'Standard',
  'mixed-port': 7890,
  'socks-port': 7891,
  port: 7892,
  'allow-lan': true,
  'bind-address': '*',
  mode: 'global',
  'log-level': 'info',
  ipv6: false,
  'external-controller': '127.0.0.1:9090',
  'external-ui': 'ui',
  secret: '',
  'unified-delay': true,
  'tcp-concurrent': true,
  'global-client-fingerprint': 'chrome',
  'find-process-mode': 'strict',
  'keep-alive-interval': 15,
  fragment: { enable: true, size: '5-40', sleep: '1-2' },
  ttl: 5,
  profile: { 'store-selected': true, 'store-fake-ip': false },
  dns: {
    enable: true,
    ipv6: false,
    listen: '0.0.0.0:5353',
    'enhanced-mode': 'fake-ip',
    'fake-ip-range': '198.18.0.1/16',
    'fake-ip-filter': [
      '*.local', '*.lan', '*.localhost', '+.stun.*.*', '+.stun.*.*.*',
      'time.*', 'time.*.com', 'connectivitycheck.gstatic.com', 'detectportal.firefox.com',
      'captive.apple.com', 'www.msftncsi.com', 'cp.cloudflare.com',
    ],
    'default-nameserver': ['1.1.1.1', '8.8.8.8'],
    nameserver: ['1.1.1.1', '1.0.0.1', '8.8.8.8', '8.8.4.4', '9.9.9.9', '149.112.112.112', '208.67.222.222', '208.67.220.220'],
  },
};

const TEMPLATE_INBOUNDS = [
  {
    listen: '127.0.0.1', port: 0, protocol: 'socks',
    settings: { auth: 'noauth', udp: true },
    sniffing: { destOverride: ['http', 'tls'], enabled: true },
    tag: '',
  },
  {
    listen: '127.0.0.1', port: 0, protocol: 'http',
    settings: {},
    sniffing: { destOverride: ['http', 'tls'], enabled: true },
    tag: '',
  },
];

const NOISE_TAG = 'noise-out';
const SINGLE_WG_TAG = 'proton';

const naturalKey = (a, b) => {
  const ax = a.toLowerCase().match(/\d+|\D+/g) || [a];
  const bx = b.toLowerCase().match(/\d+|\D+/g) || [b];
  for (let i = 0; i < Math.max(ax.length, bx.length); i++) {
    if (ax[i] === undefined) return -1;
    if (bx[i] === undefined) return 1;
    const an = /^\d+$/.test(ax[i]) ? Number(ax[i]) : null;
    const bn = /^\d+$/.test(bx[i]) ? Number(bx[i]) : null;
    if (an !== null && bn !== null) {
      if (an !== bn) return an - bn;
    } else if (ax[i] !== bx[i]) {
      return ax[i] < bx[i] ? -1 : 1;
    }
  }
  return 0;
};

const clone = (x) => JSON.parse(JSON.stringify(x));

export async function buildCombined(outDir = path.join(ROOT, 'combined'), chainedDir = path.join(ROOT, 'chained')) {
  await fs.mkdir(outDir, { recursive: true });
  await fs.mkdir(chainedDir, { recursive: true });
  const zipsDir = path.join(ROOT, 'zips');

  // ---------- Clash: one YAML with all proxies ----------
  const clashZip = await JSZip.loadAsync(await fs.readFile(path.join(zipsDir, 'ProtonVPN_Clash_All.zip')));
  const clashFiles = Object.keys(clashZip.files).filter((n) => !clashZip.files[n].dir && /\.ya?ml$/i.test(n)).sort(naturalKey);
  const proxies = [];
  const seenNames = new Set();
  for (const name of clashFiles) {
    const text = await clashZip.file(name).async('string');
    const doc = parseYaml(text, { merge: true });
    const src = (doc.proxies || []).find((p) => p && p.type === 'wireguard');
    if (!src) throw new Error(`No wireguard proxy in Clash config ${name}`);
    const p = clone(src);
    let proxyName = p.name;
    if (seenNames.has(proxyName)) {
      let k = 2;
      while (seenNames.has(`${p.name} #${k}`)) k++;
      proxyName = `${p.name} #${k}`;
      p.name = proxyName;
    }
    seenNames.add(proxyName);
    proxies.push(p);
  }
  const names = proxies.map((p) => p.name);
  const clashDoc = {
    ...clone(CLASH_HEADER),
    proxies,
    'proxy-groups': [
      { name: PROXY_GROUP, type: 'select', proxies: [AUTO_GROUP, LB_GROUP] },
      { name: AUTO_GROUP, type: 'url-test', url: GROUP_URL, interval: 180, tolerance: 30, lazy: true, proxies: names },
      { name: LB_GROUP, type: 'load-balance', strategy: 'round-robin', url: GROUP_URL, interval: 300, proxies: names },
    ],
    rules: ['MATCH,PROXY'],
  };
  // Match the reference structure/style (same as Python yaml.dump):
  // unindented block sequences, single quotes only where needed.
  const YAML_STYLE = { lineWidth: 0, indentSeq: false, singleQuote: true };
  const clashPath = path.join(outDir, 'ProtonVPN_Clash_All.yaml');
  await fs.writeFile(clashPath, stringifyYaml(clashDoc, YAML_STYLE) + '\n', 'utf8');

  // Chained Clash: a SOCKS5 proxy on the local SOCKS port; every WireGuard proxy dials through it.
  const chainedClashProxies = [
    { name: TOR_NAME, type: 'socks5', server: SOCKS_HOST, port: SOCKS_PORT, udp: false },
    ...proxies.map((p) => ({ ...clone(p), 'dialer-proxy': TOR_NAME })),
  ];
  const chainedClashDoc = {
    ...clone(CLASH_HEADER),
    proxies: chainedClashProxies,
    'proxy-groups': clone(clashDoc['proxy-groups']),
    rules: clone(clashDoc.rules),
  };
  const chainedClashPath = path.join(chainedDir, 'ProtonVPN_Clash_All.yaml');
  await fs.writeFile(chainedClashPath, stringifyYaml(chainedClashDoc, YAML_STYLE) + '\n', 'utf8');

  // ---------- Xray: one JSON with every server ----------
  const xrayZip = await JSZip.loadAsync(await fs.readFile(path.join(zipsDir, 'ProtonVPN_Xray_All.zip')));
  const xrayFiles = Object.keys(xrayZip.files).filter((n) => !xrayZip.files[n].dir && /\.json$/i.test(n)).sort(naturalKey);
  const inbounds = [];
  const outbounds = [];
  const rules = [];
  const portMap = [];
  let sharedNoiseSettings = null;
  let sharedDns = null;
  for (let i = 0; i < xrayFiles.length; i++) {
    const fileName = xrayFiles[i];
    const src = JSON.parse(await xrayZip.file(fileName).async('string'));
    const wg = (src.outbounds || []).find((o) => o.protocol === 'wireguard');
    const noise = (src.outbounds || []).find((o) => o.protocol === 'freedom');
    if (!wg) throw new Error(`No wireguard outbound in Xray config ${fileName}`);
    if (!sharedNoiseSettings && noise) sharedNoiseSettings = clone(noise.settings || {});
    if (!sharedDns) sharedDns = clone(src.dns || { servers: ['10.2.0.1', '2a07:b944::2:1'] });
    const name = fileName.replace(/\.json$/i, '');
    const socksPort = 10808 + i;
    const httpPort = 11808 + i;
    const socks = clone(TEMPLATE_INBOUNDS[0]);
    socks.port = socksPort;
    socks.tag = `socks-${name}`;
    const http = clone(TEMPLATE_INBOUNDS[1]);
    http.port = httpPort;
    http.tag = `http-${name}`;
    inbounds.push(socks, http);
    outbounds.push({
      protocol: 'wireguard',
      settings: clone(wg.settings),
      streamSettings: { sockopt: { dialerProxy: NOISE_TAG } },
      tag: `wg-${name}`,
    });
    rules.push({ type: 'field', inboundTag: [`socks-${name}`, `http-${name}`], outboundTag: `wg-${name}` });
    portMap.push({ name, socksPort, httpPort, outboundTag: `wg-${name}`, endpoint: wg.settings?.peers?.[0]?.endpoint });
  }
  outbounds.push({ protocol: 'freedom', settings: sharedNoiseSettings || { domainStrategy: 'AsIs', noises: [] }, tag: NOISE_TAG });
  const xrayDoc = {
    log: { loglevel: 'warning' },
    dns: sharedDns,
    inbounds,
    outbounds,
    routing: { domainStrategy: 'AsIs', rules },
  };
  const xrayPath = path.join(outDir, 'ProtonVPN_Xray_All.json');
  await fs.writeFile(xrayPath, JSON.stringify(xrayDoc, null, 4) + '\n', 'utf8');

  // Chained Xray: wireguard -> noise-out -> local SOCKS outbound.
  const chainedXrayDoc = clone(xrayDoc);
  const chainedNoise = chainedXrayDoc.outbounds.find((o) => o.tag === NOISE_TAG);
  chainedNoise.streamSettings = { sockopt: { dialerProxy: CHAIN_SOCKS_TAG } };
  chainedXrayDoc.outbounds.push({
    protocol: 'socks',
    settings: { servers: [{ address: SOCKS_HOST, port: SOCKS_PORT }] },
    tag: CHAIN_SOCKS_TAG,
  });
  const chainedXrayPath = path.join(chainedDir, 'ProtonVPN_Xray_All.json');
  await fs.writeFile(chainedXrayPath, JSON.stringify(chainedXrayDoc, null, 4) + '\n', 'utf8');

  return {
    clash: { file: path.posix.join('combined', path.basename(clashPath)), proxies: proxies.length },
    xray: { file: path.posix.join('combined', path.basename(xrayPath)), servers: portMap.length, inbounds: inbounds.length, outbounds: outbounds.length, ports: portMap },
    chained: {
      socks: `${SOCKS_HOST}:${SOCKS_PORT}`,
      clash: { file: path.posix.join('chained', path.basename(chainedClashPath)), proxies: proxies.length },
      xray: { file: path.posix.join('chained', path.basename(chainedXrayPath)), servers: portMap.length, inbounds: inbounds.length, outbounds: chainedXrayDoc.outbounds.length },
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  buildCombined().then((r) => {
    console.log('Combined built:', JSON.stringify({ clash: r.clash, xray: { ...r.xray, ports: undefined }, chained: r.chained }));
  }).catch((e) => { console.error('FATAL:', e.message || e); process.exit(1); });
}
