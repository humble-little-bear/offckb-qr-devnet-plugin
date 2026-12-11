# offckb-qr-devnet-plugin

这是一个 **仅限本地 pure-devnet** 的 offckb JavaScript 插件，用来让开发者用 offckb **尝鲜** SPHINCS+ 抗量子 lock：生成测试密钥、算 args、得到本地地址、转入、再花出。

仓库托管在 **humble-little-bear** 名下，方便对外分享。它不是 `ckb-devrel/offckb` 的一部分，也不会改 offckb 核心或 changeset。

## 它是什么 / 不是什么

- **是**：本地尝鲜工具；依赖已发布的 offckb canary（genesis 里带 `quantum_resistant_lock`）。
- **不是**：主网/测试网钱包；不是生产密钥管理；**不会打印私钥**。
- 本地 `code_hash` 是 type id，和主网/测试网不同——本插件只编码本地参数。

## 前置条件

1. Node ≥ 22
2. 已安装带抗量子脚本的 offckb canary，例如 `@offckb/cli@0.5.0-canary-6826735`
3. 本地 pure-devnet 已用该 canary 初始化并在跑（旧链需全量 `offckb clean`，不要只用 `-d`）
4. 预编译 `qr-helper` 支持 **Linux x86_64**（`bin/qr-helper`）和 **macOS arm64 / Apple 芯片**（`bin/qr-helper-darwin-arm64`），插件会按当前平台自动选择；其他平台会直接提示不支持，可按 `helper-src/` 自行编译

## 安装

不用 clone，也不用 `plugin link`。直接从 GitHub 仓库安装：

```bash
# fund / spend 必须 trusted：沙箱的 devnet-read 网关不能 send_transaction
offckb plugin install github:humble-little-bear/offckb-qr-devnet-plugin --trust --allow devnet-read
offckb plugin list
```

如果本机已经用 `plugin link` 挂过同名命令 `qr-lock`，先卸掉再装：

```bash
offckb plugin remove qr-lock
```

`plugin remove` 会保留插件数据，所以以前生成的测试密钥还在。再跑 `keygen` 不会覆盖它，会提示已有密钥。直接 `offckb qr-lock show` 就能看原来的地址。

若用隔离 HOME 跑 canary（推荐），所有 offckb 命令都带同一个 HOME：

```bash
export HOME=/path/to/isolated-home
export PATH=/path/to/canary/prefix/node_modules/.bin:$PATH
```

## 尝鲜步骤

```bash
# 1) 生成 SPHINCS+ 测试密钥（私钥文件 mode 600，永不打印内容）
offckb qr-lock keygen

# 2) 查看 lock args 与本地 QR 地址
offckb qr-lock show

# 3) 转入（走 offckb deposit）。QR lock 单 cell 占用约 73 CKB；
#    若还要找零回 QR，请一次多打一些（例如 200），否则找零会低于占用下限。
#    插件进程里 HOME 会被清掉，隔离环境务必传 --home。
offckb qr-lock fund 200 --home "$HOME"

# 4) 花出（SPHINCS+ 签 CKB_TX_MESSAGE_ALL，再 send_transaction）
#    转到普通 secp 地址时，若金额低于 ~61 CKB 占用下限，会自动抬到下限。
#    不写 --rpc 时，spend 读取这个 HOME 里 offckb 配置的 devnet RPC，
#    和 fund 用的是同一条本地链。隔离 HOME 时两边都传 --home。
offckb qr-lock spend --amount 10 --home "$HOME"
```

可选：`--sk <file>`、`--to <addr>`、`--fee 0.001`、`--no-change`。

## 权限说明

| 步骤 | 沙箱 + devnet-read | trusted + devnet-read |
| --- | --- | --- |
| keygen / show | 插件本身允许；但 offckb 沙箱若缺 socat，命令在进入插件前就会失败 | 可以 |
| fund / spend | **不行**（只读 RPC 网关禁止发交易） | 需要。spend 默认读 offckb 配置里的 devnet RPC，可用 `--rpc` 覆盖 |

## 参数集

固定 `sphincs-sha2-128s`。args = blake2b(personal=`ckb-sphincs+-sct`, 前缀 `8001010162` ‖ 公钥)。签名消息个人化 `ckb-sphincs+-msg`（CKB_TX_MESSAGE_ALL）。密码学由 `bin/qr-helper` 完成（fips205 + ckb-fips205-utils）。

## 许可

MIT。
