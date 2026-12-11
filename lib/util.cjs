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
      '本地链元数据不可用。请先在同一 HOME 下运行 offckb node 初始化 pure devnet，再重试。\n' +
        (context.devnet.diagnostic.message || ''),
    );
  }
  const kind = context.devnet && context.devnet.kind;
  if (kind !== 'pure-devnet') {
    fail(
      '本插件只支持本地 pure-devnet。当前 kind=' +
        (kind || 'unknown') +
        '。若是 testnet / mainnet / fork，请拒绝使用；请用 canary 起一条全新本地链。',
    );
  }
  if (context.devnet.addressPrefix && context.devnet.addressPrefix !== 'ckt') {
    fail('地址前缀异常（' + context.devnet.addressPrefix + '），本插件只接受本地 ckt。');
  }
}

function readSystemScripts(context) {
  if (!context.devnet.systemScriptsFile) {
    fail('没有 systemScripts 快照。请先 offckb node 起本地 pure-devnet，再重试。');
  }
  const snap = JSON.parse(fs.readFileSync(context.devnet.systemScriptsFile, 'utf8'));
  const scripts = snap.devnet || snap;
  const entry = scripts.quantum_resistant_lock;
  if (!entry || !entry.script || !entry.script.codeHash) {
    fail(
      '本地 system-scripts 里没有 quantum_resistant_lock。' +
        ' 请确认用的是带抗量子脚本的 canary，并对旧链执行全量 offckb clean（不要只用 -d）后重起。',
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
      '当前平台 ' + platform + ' 没有可用的预编译 qr-helper。' +
        '本插件自带的 qr-helper 只支持 linux/x64 和 darwin/arm64（Apple 芯片 Mac）。',
    );
  }
  return path.join(__dirname, '..', 'bin', name);
}

function runHelper(args) {
  const bin = helperPath();
  if (!fs.existsSync(bin)) fail('缺少 qr-helper 二进制: ' + bin);
  const r = spawnSync(bin, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.error) {
    if (r.error.code === 'ENOEXEC' || r.error.code === 'EACCES') {
      fail(
        '运行 qr-helper 失败（' + r.error.code + '）: ' + bin +
          '\n这个文件不是当前平台 ' + currentPlatform() + ' 能执行的程序，或没有执行权限。' +
          '请确认插件安装完整，或按 helper-src/ 为当前平台重新编译。',
      );
    }
    fail('运行 qr-helper 失败: ' + r.error.message);
  }
  if (r.status !== 0) {
    fail(('qr-helper 退出码 ' + r.status + '\n' + (r.stderr || r.stdout || '')).trim());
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
    if (!p) fail('--sk 需要一个文件路径');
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
    if (!u) fail('--rpc 需要 URL，例如 http://127.0.0.1:8114');
    return u;
  }
  const homeFlag = argv.indexOf('--home');
  if (homeFlag >= 0) {
    const home = argv[homeFlag + 1];
    if (!home) fail('--home 需要目录路径');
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
    if (!p) fail('--home 需要目录路径');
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
        ' 需要 trusted 模式（沙箱的 devnet-read 网关不能发交易）。\n' +
        '请重新安装：\n' +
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
