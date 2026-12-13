# offckb-qr-devnet-plugin

This is an offckb JavaScript plugin for the **local pure-devnet only**. It lets developers use offckb to **try out** the SPHINCS+ quantum-resistant lock: generate a test key, compute the args, get the local address, fund it, and spend from it.

The repository is hosted under **humble-little-bear** so it is easy to share publicly. It is not part of `ckb-devrel/offckb` and does not change the offckb core or changesets.

## What it is / is not

- **It is**: a tool for trying things out locally; it depends on offckb 0.5.1 or later (whose devnet genesis includes `quantum_resistant_lock`).
- **It is not**: a mainnet/testnet wallet; not production key management; it **never prints the private key**.
- The local `code_hash` differs from mainnet/testnet — this plugin only encodes the local parameters. With offckb 0.5.1 that local `code_hash` is a type id. If a later offckb describes the same local genesis cell by its data hash with `hash_type` `data2`, `show` prints the new address and the earlier type id address, and `spend` can still use cells funded on the earlier type id address.

## Prerequisites

1. Node ≥ 22
2. offckb 0.5.1 or later, which includes the quantum-resistant script: `npm install -g @offckb/cli@0.5.1`
3. A local pure-devnet initialized and running with offckb 0.5.1 or later (for an old chain, run a full `offckb clean`, not just `-d`)
4. The prebuilt `qr-helper` supports **Linux x86_64** (`bin/qr-helper`) and **macOS arm64 / Apple silicon** (`bin/qr-helper-darwin-arm64`); the plugin picks one automatically for the current platform. Other platforms get an "unsupported" message and can build it themselves from `helper-src/`

## Install

No clone and no `plugin link` needed. Install directly from the GitHub repository:

```bash
# fund / spend require trusted: the sandbox devnet-read gateway cannot send_transaction
offckb plugin install github:humble-little-bear/offckb-qr-devnet-plugin --trust --allow devnet-read
offckb plugin list
```

If this machine already has the `qr-lock` command registered through `plugin link`, remove it first and then install:

```bash
offckb plugin remove qr-lock
```

`plugin remove` keeps the plugin data, so a previously generated test key is still there. Running `keygen` again will not overwrite it; it reports that a key already exists. Just run `offckb qr-lock show` to see the original address.

If you run offckb with an isolated HOME (recommended), pass the same HOME to every offckb command:

```bash
export HOME=/path/to/isolated-home
export PATH=/path/to/offckb/prefix/node_modules/.bin:$PATH
```

## Try it out

```bash
# 1) Generate a SPHINCS+ test key (secret key file mode 600; contents are never printed)
offckb qr-lock keygen

# 2) Show the lock args and the local QR address
offckb qr-lock show

# 3) Fund it (via offckb deposit). A QR lock cell occupies about 73 CKB;
#    if you also want change to go back to the QR lock, send more at once (for example 200),
#    otherwise the change would be below the occupied minimum.
#    The plugin process has HOME stripped, so with an isolated environment be sure to pass --home.
offckb qr-lock fund 200 --home "$HOME"

# 4) Spend (SPHINCS+ signs CKB_TX_MESSAGE_ALL, then send_transaction)
#    When sending to a normal secp address, if the amount is below the ~61 CKB occupied minimum,
#    it is automatically raised to that minimum.
#    Without --rpc, spend reads the devnet RPC from the offckb config in this HOME,
#    which is the same local chain that fund uses. With an isolated HOME, pass --home to both.
offckb qr-lock spend --amount 10 --home "$HOME"
```

Optional: `--sk <file>`, `--to <addr>`, `--fee 0.001`, `--no-change`.

## Permissions

| Step | sandbox + devnet-read | trusted + devnet-read |
| --- | --- | --- |
| keygen / show | Allowed by the plugin itself; but if the offckb sandbox lacks socat, the command fails before it reaches the plugin | Works |
| fund / spend | **Does not work** (the read-only RPC gateway forbids sending transactions) | Required. spend reads the devnet RPC from the offckb config by default; override with `--rpc` |

## Parameter set

Fixed to `sphincs-sha2-128s`. args = blake2b(personal=`ckb-sphincs+-sct`, prefix `8001010162` ‖ public key). The signing message is personalized with `ckb-sphincs+-msg` (CKB_TX_MESSAGE_ALL). The cryptography is done by `bin/qr-helper` (fips205 + ckb-fips205-utils).

## License

MIT.
