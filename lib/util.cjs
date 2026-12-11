'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');

function loadContext() {
  const file = process.env.OFFCKB_PLUGIN_CONTEXT;
  if (!file) throw new Error('OFFCKB_PLUGIN_CONTEXT is missing; run via: offckb qr-lock …');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function fail(message, code = 1) {
  console.error(message);
  process.exit(code);
}

function assertPureDevnet(context) {
  if (context.devnet && context.devnet.diagnostic && context.devnet.diagnostic.code === 'LIST_HASHES_FAILED') {
    fail(
      'Local chain metadata is unavailable. Run offckb node under the same HOME to initialize the pure devnet, then retry.\n' +
        (context.devnet.diagnostic.message || ''),
    );
  }
  const kind = context.devnet && context.devnet.kind;
  if (kind !== 'pure-devnet') {
    fail(
      'This plugin only supports the local pure-devnet. Current kind=' +
        (kind || 'unknown') +
        '. If this is testnet / mainnet / fork, do not use this plugin; start a fresh local chain with offckb 0.5.1 or later.',
    );
  }
  if (context.devnet.addressPrefix && context.devnet.addressPrefix !== 'ckt') {
    fail('Unexpected address prefix (' + context.devnet.addressPrefix + '); this plugin only accepts the local ckt prefix.');
  }
}

function readSystemScripts(context) {
  if (!context.devnet.systemScriptsFile) {
    fail('No systemScripts snapshot. Start the local pure-devnet with offckb node first, then retry.');
  }
  const snap = JSON.parse(fs.readFileSync(context.devnet.systemScriptsFile, 'utf8'));
  const scripts = snap.devnet || snap;
  const entry = scripts.quantum_resistant_lock;
  if (!entry || !entry.script || !entry.script.codeHash) {
    fail(
      'The local system-scripts do not include quantum_resistant_lock.' +
        ' Make sure you are using offckb 0.5.1 or later, which includes the quantum-resistant script, run a full offckb clean (not just -d) on an old chain, and start it again.',
    );
  }
  return entry.script;
}

// Prebuilt qr-helper binaries, keyed by process.platform + '/' + process.arch.
const HELPER_BINARIES = {
  'linux/x64': 'qr-helper',
  'darwin/arm64': 'qr-helper-darwin-arm64',
};

function currentPlatform() {
  return process.platform + '/' + process.arch;
}

function helperPath() {
  const platform = currentPlatform();
  const name = HELPER_BINARIES[platform];
  if (!name) {
    fail(
      'No prebuilt qr-helper is available for the current platform ' + platform + '. ' +
        'The qr-helper bundled with this plugin only supports linux/x64 and darwin/arm64 (Apple silicon Mac).',
    );
  }
  return path.join(__dirname, '..', 'bin', name);
}

function runHelper(args) {
  const bin = helperPath();
  if (!fs.existsSync(bin)) fail('Missing qr-helper binary: ' + bin);
  const r = spawnSync(bin, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.error) {
    if (r.error.code === 'ENOEXEC' || r.error.code === 'EACCES') {
      fail(
        'Failed to run qr-helper (' + r.error.code + '): ' + bin +
          '\nThis file is not an executable for the current platform ' + currentPlatform() + ', or it lacks execute permission. ' +
          'Make sure the plugin is fully installed, or rebuild it for the current platform from helper-src/.',
      );
    }
    fail('Failed to run qr-helper: ' + r.error.message);
  }
  if (r.status !== 0) {
    fail(('qr-helper exited with code ' + r.status + '\n' + (r.stderr || r.stdout || '')).trim());
  }
  return { stdout: r.stdout || '', stderr: r.stderr || '' };
}

function defaultSkPath(context) {
  return path.join(context.plugin.dataPath, 'keys', 'sphincs-sha2-128s.sk');
}

function resolveSkPath(context, argv) {
  const i = argv.indexOf('--sk');
  if (i >= 0) {
    const p = argv[i + 1];
    if (!p) fail('--sk requires a file path');
    return path.resolve(context.cwd || process.cwd(), p);
  }
  return defaultSkPath(context);
}

function skMeta(skPath) {
  const st = fs.statSync(skPath);
  const mode = (st.mode & 0o777).toString(8).padStart(3, '0');
  return { path: skPath, mode: mode, bytes: st.size };
}

function parseHelperInfo(stdout) {
  const out = {};
  for (const line of stdout.split(/\r?\n/)) {
    const m = line.match(/^([^:]+):\s*(.*)$/);
    if (m) out[m[1].trim()] = m[2].trim();
  }
  return out;
}

function camelToSnakeTx(value) {
  if (Array.isArray(value)) return value.map(camelToSnakeTx);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      const snake = k.replace(/[A-Z]/g, function (c) { return '_' + c.toLowerCase(); });
      out[snake] = camelToSnakeTx(v);
    }
    return out;
  }
  return value;
}

async function jsonRpc(url, method, params) {
  const body = JSON.stringify({ id: Date.now(), jsonrpc: '2.0', method: method, params: params });
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: body,
  });
  const data = await res.json();
  if (data.error) throw new Error(method + ': ' + JSON.stringify(data.error));
  return data.result;
}

function settingsCandidates(home) {
  return [
    path.join(home, '.config', 'offckb-nodejs', 'settings.json'),
    path.join(home, 'Library', 'Preferences', 'offckb-nodejs', 'settings.json'),
    path.join(home, 'AppData', 'Roaming', 'offckb-nodejs', 'Config', 'settings.json'),
  ];
}

function readSettingsRpc(settingsFile) {
  if (!settingsFile || !fs.existsSync(settingsFile)) return null;
  let data;
  try {
    data = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  } catch (e) {
    return null;
  }
  const url = data && data.devnet && data.devnet.rpcUrl;
  return typeof url === 'string' && url ? url : null;
}

function rpcFromHome(home) {
  if (!home) return null;
  for (const file of settingsCandidates(home)) {
    const url = readSettingsRpc(file);
    if (url) return url;
  }
  return null;
}

function rpcFromPluginDataPath(dataPath) {
  if (!dataPath) return null;
  let dir = path.resolve(dataPath);
  for (let i = 0; i < 8; i++) {
    const url = rpcFromHome(dir);
    if (url) return url;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function resolveWriteRpc(argv, context) {
  const i = argv.indexOf('--rpc');
  if (i >= 0) {
    const u = argv[i + 1];
    if (!u) fail('--rpc requires a URL, for example http://127.0.0.1:8114');
    return u;
  }
  const homeFlag = argv.indexOf('--home');
  if (homeFlag >= 0) {
    const home = argv[homeFlag + 1];
    if (!home) fail('--home requires a directory path');
    const url = rpcFromHome(path.resolve(home));
    if (url) return url;
  }
  const fromPlugin = rpcFromPluginDataPath(context && context.plugin && context.plugin.dataPath);
  if (fromPlugin) return fromPlugin;
  // Plugin child env strips HOME. os.homedir() still sees the login home.
  const fromLoginHome = rpcFromHome(process.env.HOME || os.homedir());
  if (fromLoginHome) return fromLoginHome;
  return 'http://127.0.0.1:8114';
}

function resolveHome(argv) {
  const i = argv.indexOf('--home');
  if (i >= 0) {
    const p = argv[i + 1];
    if (!p) fail('--home requires a directory path');
    return path.resolve(p);
  }
  return process.env.HOME || os.homedir();
}

function isTrusted(context) {
  return context.sandbox && context.sandbox.backend === 'none';
}

function requireTrusted(context, action) {
  if (!isTrusted(context)) {
    fail(
      action +
        ' requires trusted mode (the sandbox devnet-read gateway cannot send transactions).\n' +
        'Reinstall with:\n' +
        '  offckb plugin install github:humble-little-bear/offckb-qr-devnet-plugin --trust --allow devnet-read',
    );
  }
}

module.exports = {
  loadContext: loadContext,
  fail: fail,
  assertPureDevnet: assertPureDevnet,
  readSystemScripts: readSystemScripts,
  runHelper: runHelper,
  helperPath: helperPath,
  defaultSkPath: defaultSkPath,
  resolveSkPath: resolveSkPath,
  skMeta: skMeta,
  parseHelperInfo: parseHelperInfo,
  camelToSnakeTx: camelToSnakeTx,
  jsonRpc: jsonRpc,
  resolveWriteRpc: resolveWriteRpc,
  resolveHome: resolveHome,
  isTrusted: isTrusted,
  requireTrusted: requireTrusted,
};
