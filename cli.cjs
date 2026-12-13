'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  loadContext,
  fail,
  assertPureDevnet,
  readSystemScripts,
  runHelper,
  resolveSkPath,
  defaultSkPath,
  skMeta,
  parseHelperInfo,
  camelToSnakeTx,
  jsonRpc,
  resolveWriteRpc,
  resolveHome,
  requireTrusted,
  isTrusted,
} = require('./lib/util.cjs');

const SIG_LEN = 7856;
const WITNESS_PREFIX = '8001010163';
const ALICE =
  'ckt1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsqvwg2cen8extgq8s5puft8vf40px3f599cytcyd8';

function printHelp() {
  console.log(
    [
      'Usage: offckb qr-lock <command> [options]',
      '',
      'Devnet-only helper for the SPHINCS+ quantum-resistant lock.',
      '',
      'Commands:',
      '  keygen                 Generate a test SPHINCS+ key (secret file mode 600; never printed)',
      '  show                   Show pubkey, lock args, local address (no secret)',
      '  fund <ckb>             Deposit CKB into the QR lock via offckb deposit (trusted)',
      '  spend --to <addr> --amount <ckb>',
      '                         Spend from the QR lock with SPHINCS+ (trusted)',
      '  help                   Show this help',
      '',
      'Options:',
      '  --sk <file>            Secret key path (default: plugin dataPath/keys/sphincs-sha2-128s.sk)',
      '  --home <dir>           offckb HOME (plugin env strips HOME; used by fund and spend)',
      '  --rpc <url>            Override local RPC for spend (default: offckb settings devnet.rpcUrl)',
      '  --fee <ckb>            Fee for spend (default 0.001)',
      '',
      'Install from GitHub (trusted required for fund/spend):',
      '  offckb plugin install github:humble-little-bear/offckb-qr-devnet-plugin --trust --allow devnet-read',
    ].join('\n'),
  );
}

function loadCcc() {
  try {
    return require('@ckb-ccc/core');
  } catch (e) {
    fail(
      'Missing dependency @ckb-ccc/core. Run in the plugin directory: npm install\n' +
        String(e && e.message ? e.message : e),
    );
  }
}

function encodeAddress(ccc, script, prefix) {
  const lock = ccc.Script.from({
    codeHash: script.codeHash,
    hashType: script.hashType,
    args: script.args,
  });
  // Offline bech32m encoding; Client is only needed for network calls.
  return ccc.Address.from({ prefix: prefix || 'ckt', script: lock }).toString();
}

function qrScriptFromArgs(systemScript, lockArgs) {
  return {
    codeHash: systemScript.codeHash,
    hashType: systemScript.hashType,
    args: lockArgs,
  };
}

// offckb 0.5.1 pure-devnet descriptor is the genesis type id.
// A later offckb descriptor for the same genesis cell uses the data hash with hash_type data2.
// The type id stays on cells funded before that descriptor change.
const LEGACY_LOCAL_TYPE_ID = '0x7602645ed1d3d20e423dd1654349910a1887a8bffec5147bab560548be551b62';
const LOCAL_DATA2_CODE_HASH = '0x49417a0ed39196e8d90d0088ca98bf6b881966ba1c2ea12160ca42141787565e';

function isLocalData2Descriptor(systemScript) {
  return (
    !!systemScript &&
    systemScript.hashType === 'data2' &&
    String(systemScript.codeHash || '').toLowerCase() === LOCAL_DATA2_CODE_HASH
  );
}

function legacyLocalTypeIdScript(lockArgs) {
  return {
    codeHash: LEGACY_LOCAL_TYPE_ID,
    hashType: 'type',
    args: lockArgs,
  };
}

function lockFromCell(cell) {
  const lock = cell.cellOutput.lock;
  return {
    codeHash: lock.codeHash,
    hashType: lock.hashType,
    args: lock.args,
  };
}

function cellDepFromSystem(systemScript) {
  const dep = systemScript.cellDeps && systemScript.cellDeps[0] && systemScript.cellDeps[0].cellDep;
  if (!dep || !dep.outPoint) fail('quantum_resistant_lock has no cellDeps');
  return {
    outPoint: { txHash: dep.outPoint.txHash, index: Number(dep.outPoint.index) },
    depType: dep.depType || 'code',
  };
}

function ensureKeygen(context, argv) {
  const skPath = resolveSkPath(context, argv);
  if (fs.existsSync(skPath)) {
    const meta = skMeta(skPath);
    console.log('A test key already exists; it was not overwritten.');
    console.log('secret_key_path: ' + meta.path);
    console.log('secret_key_mode: ' + meta.mode);
    console.log('Continue with: offckb qr-lock show');
    console.log('To generate another key, use --sk to point to a new file.');
    return;
  }
  fs.mkdirSync(path.dirname(skPath), { recursive: true, mode: 0o700 });
  const { stdout } = runHelper(['keygen', skPath]);
  fs.chmodSync(skPath, 0o600);
  const info = parseHelperInfo(stdout);
  const meta = skMeta(skPath);
  console.log('param_set: ' + (info.param_set || 'sphincs-sha2-128s'));
  console.log('pubkey: ' + info['pubkey(32 bytes)']);
  console.log('lock_args: ' + info.lock_args);
  console.log('secret_key_path: ' + meta.path);
  console.log('secret_key_mode: ' + meta.mode);
  console.log('secret_key_bytes: ' + meta.bytes);
  console.log('(secret key contents are never printed)');
  return { skPath: skPath, info: info };
}

function cmdShow(context, argv) {
  assertPureDevnet(context);
  const systemScript = readSystemScripts(context);
  const skPath = resolveSkPath(context, argv);
  if (!fs.existsSync(skPath)) {
    fail('Key file not found: ' + skPath + '. Run first: offckb qr-lock keygen');
  }
  const meta = skMeta(skPath);
  const { stdout } = runHelper(['info', skPath]);
  const info = parseHelperInfo(stdout);
  const lockArgs = info.lock_args;
  const ccc = loadCcc();
  const script = qrScriptFromArgs(systemScript, lockArgs);
  const address = encodeAddress(ccc, script, context.devnet.addressPrefix || 'ckt');
  console.log('param_set: sphincs-sha2-128s');
  console.log('pubkey: ' + info['pubkey(32 bytes)']);
  console.log('lock_args: ' + lockArgs);
  console.log('code_hash: ' + systemScript.codeHash);
  console.log('hash_type: ' + systemScript.hashType);
  console.log('address: ' + address);
  console.log('secret_key_path: ' + meta.path);
  console.log('secret_key_mode: ' + meta.mode);
  console.log('secret_key_bytes: ' + meta.bytes);
  if (systemScript.hashType === 'type') {
    console.log('note: local code_hash is a type id and differs from mainnet/testnet');
  } else if (isLocalData2Descriptor(systemScript)) {
    console.log('note: local code_hash is a data hash with hash_type data2 and differs from mainnet/testnet');
    const legacyAddress = encodeAddress(
      ccc,
      legacyLocalTypeIdScript(lockArgs),
      context.devnet.addressPrefix || 'ckt',
    );
    console.log('legacy_type_id_address: ' + legacyAddress);
    console.log('note: cells funded on the earlier type id address stay there; spend can still use them');
  } else {
    console.log('note: local code_hash differs from mainnet/testnet');
  }
}

async function cmdFund(context, argv) {
  assertPureDevnet(context);
  requireTrusted(context, 'fund');
  const amount = argv.find(function (a, i) {
    return i > 0 && !a.startsWith('-') && argv[i - 1] !== '--sk' && argv[i - 1] !== '--home' && argv[i - 1] !== '--rpc';
  });
  // amount is first positional after 'fund'
  const pos = argv.filter(function (a, i, arr) {
    if (a.startsWith('-')) return false;
    if (i > 0 && arr[i - 1].startsWith('--')) return false;
    return true;
  });
  // pos[0] is 'fund', pos[1] is amount
  const ckb = pos[1];
  if (!ckb || !/^\d+(\.\d+)?$/.test(ckb)) {
    fail('Usage: offckb qr-lock fund <ckb> [--sk file] [--home dir]');
  }
  const systemScript = readSystemScripts(context);
  const skPath = resolveSkPath(context, argv);
  if (!fs.existsSync(skPath)) fail('Key file not found: ' + skPath + '. Run keygen first.');
  const { stdout } = runHelper(['info', skPath]);
  const info = parseHelperInfo(stdout);
  const ccc = loadCcc();
  const script = qrScriptFromArgs(systemScript, info.lock_args);
  const address = encodeAddress(ccc, script, context.devnet.addressPrefix || 'ckt');
  if (!context.cli || !context.cli.entry) {
    fail('context.cli.entry is empty; cannot call offckb deposit');
  }
  const home = resolveHome(argv);
  console.log('funding address: ' + address);
  console.log('amount_ckb: ' + ckb);
  console.log('offckb_home: ' + home);
  console.log('mode: trusted=' + isTrusted(context));
  const env = Object.assign({}, process.env, { HOME: home });
  const r = spawnSync(context.cli.node, [context.cli.entry, 'deposit', address, ckb], {
    encoding: 'utf8',
    env: env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
  if (r.status !== 0) {
    fail(
      'offckb deposit failed (exit ' +
        r.status +
        '). If it reports Insufficient CKB, retry later; also make sure --home points to the running offckb 0.5.1 pure-devnet.',
    );
  }
}

function parseFlag(argv, name) {
  const i = argv.indexOf(name);
  if (i < 0) return undefined;
  const v = argv[i + 1];
  if (!v || v.startsWith('-')) fail(name + ' requires a value');
  return v;
}

async function cmdSpend(context, argv) {
  assertPureDevnet(context);
  requireTrusted(context, 'spend');
  const to = parseFlag(argv, '--to') || ALICE;
  const amount = parseFlag(argv, '--amount');
  const feeStr = parseFlag(argv, '--fee') || '0.001';
  if (!amount || !/^\d+(\.\d+)?$/.test(amount)) {
    fail('Usage: offckb qr-lock spend --to <addr> --amount <ckb> [--fee 0.001] [--sk file] [--rpc url]');
  }
  const systemScript = readSystemScripts(context);
  const skPath = resolveSkPath(context, argv);
  if (!fs.existsSync(skPath)) fail('Key file not found: ' + skPath);
  const { stdout } = runHelper(['info', skPath]);
  const info = parseHelperInfo(stdout);
  const pubkeyHex = (info['pubkey(32 bytes)'] || '').replace(/^0x/, '');
  if (pubkeyHex.length !== 64) fail('Unexpected pubkey length');
  const lockArgs = info.lock_args;
  const ccc = loadCcc();
  const qrLock = qrScriptFromArgs(systemScript, lockArgs);
  const qrDep = cellDepFromSystem(systemScript);
  const writeRpc = resolveWriteRpc(argv, context);
  console.log('rpc: ' + writeRpc);
  // Prefer direct local RPC in trusted mode (read gateway cannot send_transaction).
  const client = new ccc.ClientPublicTestnet({ url: writeRpc });
  const cells = [];
  for await (const cell of client.findCellsByLock(qrLock, null, true)) cells.push(cell);
  // After offckb switches the local descriptor to data2, previously funded cells
  // still use the type id lock. Look those up too, but only for this known local pair.
  if (isLocalData2Descriptor(systemScript)) {
    const legacyLock = legacyLocalTypeIdScript(lockArgs);
    for await (const cell of client.findCellsByLock(legacyLock, null, true)) cells.push(cell);
  }
  if (cells.length === 0) fail('The QR address has no live cell. Run fund first.');
  // Spend the largest cell for the demo.
  cells.sort(function (a, b) {
    return Number(b.cellOutput.capacity - a.cellOutput.capacity);
  });
  const inputCell = cells[0];
  // Keep change on the lock of the cell being spent, so a legacy type id cell
  // does not move its remainder onto the data2 address.
  const changeLock = lockFromCell(inputCell);
  if (
    isLocalData2Descriptor(systemScript) &&
    String(changeLock.codeHash).toLowerCase() === LEGACY_LOCAL_TYPE_ID &&
    changeLock.hashType === 'type'
  ) {
    console.log('note: spending a cell on the earlier local type id address');
  }
  const toLock = (await ccc.Address.fromString(to, client)).script;
  const amountFp = ccc.fixedPointFrom(amount);
  const feeFp = ccc.fixedPointFrom(feeStr);
  if (inputCell.cellOutput.capacity <= amountFp + feeFp) {
    fail(
      'Insufficient balance: have ' +
        ccc.fixedPointToString(inputCell.cellOutput.capacity) +
        ' need amount+fee ' +
        ccc.fixedPointToString(amountFp + feeFp),
    );
  }
  // CCC raises capacities to occupied minimum; a QR lock cell with 32-byte args
  // needs ~73 CKB. Build outputs carefully so sum(outputs)+fee == input.
  const placeholderLock = '0x' + WITNESS_PREFIX + pubkeyHex + '00'.repeat(SIG_LEN);
  const payment = ccc.CellOutput.from({ lock: toLock, capacity: amountFp });
  const changeOut = ccc.CellOutput.from({ lock: changeLock, capacity: 0n });
  // CKB occupied capacity (shannons) = occupied_bytes * 1e8
  const SHANNONS_PER_BYTE = 100000000n;
  let payCap = amountFp;
  const payMin = BigInt(payment.occupiedSize) * SHANNONS_PER_BYTE;
  if (payCap < payMin) payCap = payMin;
  const changeMin = BigInt(changeOut.occupiedSize) * SHANNONS_PER_BYTE;
  let changeCap = inputCell.cellOutput.capacity - payCap - feeFp;
  const noChange = argv.includes('--no-change');
  let outputs;
  let outputsData;
  if (noChange || changeCap < changeMin) {
    if (!noChange && changeCap > 0n && changeCap < changeMin) {
      // fold dust into fee by sending (input - fee) entirely to --to (may bump to payMin)
      console.log(
        'change ' +
          ccc.fixedPointToString(changeCap) +
          ' CKB < QR occupied min ~' +
          ccc.fixedPointToString(changeMin) +
          ' CKB; sending without change (rest to --to). Pass a larger fund or --no-change explicitly.',
      );
    }
    let allCap = inputCell.cellOutput.capacity - feeFp;
    if (allCap < payMin) {
      fail(
        'even full send minus fee is below recipient occupied min ' +
          ccc.fixedPointToString(payMin) +
          '; fund more or lower fee',
      );
    }
    // If user asked for amount less than allCap, still require amount match unless no-change forced by dust
    if (!noChange && amountFp !== allCap && changeCap < changeMin) {
      // keep going with full send to avoid stuck funds
    }
    outputs = [{ lock: toLock, capacity: allCap }];
    outputsData = ['0x'];
    changeCap = 0n;
  } else {
    outputs = [
      { lock: toLock, capacity: payCap },
      { lock: changeLock, capacity: changeCap },
    ];
    outputsData = ['0x', '0x'];
  }
  if (payCap > amountFp) {
    console.log(
      'note: raised payment to occupied minimum ' +
        ccc.fixedPointToString(payCap) +
        ' CKB (requested ' +
        amount +
        ')',
    );
  }
  const tx = ccc.Transaction.from({
    cellDeps: [qrDep],
    inputs: [{ previousOutput: inputCell.outPoint }],
    outputs: outputs,
    outputsData: outputsData,
  });
  // Force exact capacities (Transaction.from may rewrite).
  tx.outputs[0].capacity = outputs[0].capacity;
  if (tx.outputs[1]) tx.outputs[1].capacity = outputs[1].capacity;
  tx.witnesses.push(ccc.hexFrom(ccc.WitnessArgs.from({ lock: placeholderLock }).toBytes()));

  const workDir = path.join(context.plugin.cachePath, 'spend-' + Date.now());
  fs.mkdirSync(workDir, { recursive: true, mode: 0o700 });
  const camel = JSON.parse(
    JSON.stringify(tx, function (_k, v) {
      return typeof v === 'bigint' ? '0x' + v.toString(16) : v;
    }),
  );
  // Normalize outPoint index to hex for RPC / ckb-jsonrpc-types
  function normalize(obj) {
    if (Array.isArray(obj)) return obj.map(normalize);
    if (obj && typeof obj === 'object') {
      const o = {};
      for (const [k, v] of Object.entries(obj)) {
        if ((k === 'index' || k === 'since' || k === 'version') && typeof v === 'number') {
          o[k] = '0x' + v.toString(16);
        } else {
          o[k] = normalize(v);
        }
      }
      return o;
    }
    return obj;
  }
  const rpcTx = camelToSnakeTx(normalize(camel));
  const unsignedPath = path.join(workDir, 'unsigned-tx-rpc.json');
  const inputPath = path.join(workDir, 'input0.json');
  const signedPath = path.join(workDir, 'signed-tx.json');
  fs.writeFileSync(unsignedPath, JSON.stringify(rpcTx, null, 2), { mode: 0o600 });
  const in0 = {
    output: {
      capacity: '0x' + BigInt(inputCell.cellOutput.capacity).toString(16),
      lock: {
        code_hash: inputCell.cellOutput.lock.codeHash,
        hash_type: inputCell.cellOutput.lock.hashType,
        args: inputCell.cellOutput.lock.args,
      },
      type: null,
    },
    data: inputCell.outputData || '0x',
  };
  fs.writeFileSync(inputPath, JSON.stringify(in0, null, 2), { mode: 0o600 });

  const signed = runHelper(['sign-tx', skPath, unsignedPath, inputPath, signedPath]);
  const helperOut = String(signed.stdout || '')
    .split(/\r?\n/)
    .filter(function (line) { return !/^tx hash:/i.test(line); })
    .join('\n');
  if (helperOut) process.stdout.write(helperOut.endsWith('\n') ? helperOut : helperOut + '\n');
  if (signed.stderr) process.stderr.write(signed.stderr);
  const signedTx = JSON.parse(fs.readFileSync(signedPath, 'utf8'));

  console.log('dry-run via test_tx_pool_accept …');
  try {
    const accept = await jsonRpc(writeRpc, 'test_tx_pool_accept', [signedTx, 'passthrough']);
    console.log('dry-run ok: ' + JSON.stringify(accept));
  } catch (e) {
    // Some nodes use different param shapes; still try send.
    console.error('dry-run skipped/failed: ' + String(e && e.message ? e.message : e));
  }
  const txHash = await jsonRpc(writeRpc, 'send_transaction', [signedTx, 'passthrough']);
  console.log('tx_hash: ' + txHash);
  console.log('to: ' + to);
  console.log('amount_ckb: ' + amount);
  console.log('change_ckb: ' + ccc.fixedPointToString(changeCap));
  console.log('work_dir: ' + workDir + ' (unsigned/signed JSON; no secret key stored here)');
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv[0] === 'help' || argv[0] === '--help' || argv[0] === '-h') {
    printHelp();
    return;
  }
  const context = loadContext();
  const cmd = argv[0];
  if (cmd === 'keygen') {
    // keygen is local crypto; still refuse non-devnet so users do not mix networks later.
    if (context.devnet && context.devnet.kind && context.devnet.kind !== 'unknown') {
      assertPureDevnet(context);
    }
    ensureKeygen(context, argv);
    return;
  }
  if (cmd === 'show') {
    cmdShow(context, argv);
    return;
  }
  if (cmd === 'fund') {
    await cmdFund(context, argv);
    return;
  }
  if (cmd === 'spend') {
    await cmdSpend(context, argv);
    return;
  }
  fail('Unknown command: ' + cmd + '. Run offckb qr-lock --help');
}

main().catch(function (err) {
  fail(String(err && err.stack ? err.stack : err));
});
