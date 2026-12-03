# Codex 上下文压缩

Windows 和 macOS 的 Magpie 桌面插件，支持按聊天查看折叠次数和估算节省。打开插件页可切换 Codex 的代理线路、查看共享 billion-context 的健康状态和 token 节省，并调整折叠提醒阈值。

## 安装

Windows 和 macOS 可通过 Magpie CLI 按 npm 包名安装。Magpie 安装时会一并安装插件声明的依赖。

```sh
magpie plugin add npm:codex-bili-magpie-route
```

1. 确认 Codex 已配置 Magpie 的登录和自定义供应商。两处地址应为下表的直连形式，或已经通过 billion-context 接入。Magpie 监听 `127.0.0.1:3425`，共享代理监听 `127.0.0.1:8787`。
2. 如需从本地文件夹安装，在 Magpie 的插件设置中选中包含 `package.json` 的项目根目录，也可以运行 `magpie plugin add "<插件目录的绝对路径>"`。在 Windows 上，登记本地目录前先进入该目录运行 `bun install --ignore-scripts`，将固定版本的 `billion-context` 安装到插件自己的 `node_modules`。
3. 在 Magpie 侧栏打开 **Codex 上下文压缩**。面板服务监听 `127.0.0.1:3488`，插件目录需要可写，以便服务把端口启动结果传给页面。插件使用 Magpie 提供的 Bun。macOS 原生 WKWebView 和 Windows Edge 沙盒的验收记录见 GitHub Actions 的 `Desktop compatibility` 工作流。

Windows 安装后，桌面面板服务就绪时会立即登记并运行当前用户的登录任务。任务用 Magpie 的 Bun 启动插件依赖的 `billion-context@0.1.218`，保留该用户已有的代理配置、账本和日志目录。端口 `127.0.0.1:8787` 由其他服务监听时，任务等端口释放后再启动代理。代理意外退出后，任务会重试。首次启动期间，打开的面板会继续刷新连接状态。

在 Magpie 桌面设置中启用开机启动，让 Magpie 网关随 Windows 用户登录恢复。任务计划程序里可查看 `CodexBiliMagpieRoute-8787-<当前用户 SID>`。恢复任务的运行记录在 `%LOCALAPPDATA%\CodexBiliMagpieRoute\proxy-recovery\proxy-recovery.log`。macOS 继续使用已有的共享代理。

Magpie 更新时通常会保留本地插件的目录登记。保持原路径及 Magpie 用户配置即可继续使用。如果移动了目录，移除旧登记后选择新目录。

启动页会等待当前桌面服务发出新的就绪信号。若宿主正在重载，启动页会继续等待并在超时后提供 **重试**。从旧版本升级时，如果 Magpie 仍保留浏览器的「拒绝连接」页面，可在 **插件 → 已安装** 中停用再启用本插件，然后从侧栏重新打开。

打开或刷新面板时，先读取线路与健康状态，再读取统计与阈值。面板打开时会定期检查线路，转发探测失败后加快复查。点击 **接入上下文压缩** 时检查端到端转发，再更新 Codex 登录和 Magpie 供应商的两个配置地址。每个请求只走当前所用的入口。

**恢复 Magpie 直连** 会先弹出确认框。切换前可以在原聊天尝试 `/compact`。billion-context 可能接管压缩，即使显示压缩完成，旧聊天直连仍可能超出上下文窗口。遇到超限，重新接入 billion-context 并重开 Codex，再回到原聊天。如果必须直连，请新开聊天。

直连操作在代理离线时也可用。配置更新后，退出并重新打开 Codex。页面显示 2 / 2 条线路已接入时，两处地址已经写好。使用其他自定义供应商或独立配置的 Codex 实例会采用自己的路由。

桌面面板使用 3488 端口，Magpie 为不提供页面的命令行宿主分配独立端口。面板打开后会自动检查服务是否恢复。短时断线时保留数据和阈值草稿，恢复后自动刷新。持续断线时会重新进入 Magpie 启动页等待。切换回执丢失时，面板会先读回配置来确认结果。

## 地址与备份

| 配置位置 | 直连 Magpie | 经 billion-context |
| --- | --- | --- |
| 顶层 `openai_base_url` | `http://127.0.0.1:3425/backend-api/codex` | `http://127.0.0.1:8787/bili/http://127.0.0.1:3425/backend-api/codex` |
| `[model_providers.magpie]` 下的 `base_url` | `http://127.0.0.1:3425/v1` | `http://127.0.0.1:8787/bili/http://127.0.0.1:3425/v1` |

插件优先使用 `CODEX_HOME` 指定的目录内的 `config.toml`，未设置时使用当前用户主目录下的 `.codex/config.toml`。

| 平台 | 备份及面板签名密钥目录 |
| --- | --- |
| Windows | `%LOCALAPPDATA%\CodexBiliMagpieRoute`，未设置时使用 `%USERPROFILE%\AppData\Local\CodexBiliMagpieRoute` |
| macOS | `~/Library/Application Support/CodexBiliMagpieRoute` |

插件在修改前将原配置以原始字节保存到上表目录的 `backups` 子目录，面板签名密钥存放在同一应用目录。遇到缺失、冲突或无法安全定位的字段，切换会停止。两处地址必须分别以可直接编辑的单行字符串保存在顶层和 Magpie 供应商表中。

## Token 统计与阈值

短时断线或统计请求失败时，面板保留上次读取的聊天明细和统计。读取恢复后，列表按最近经代理的请求时间重新排序。

「汇总」显示计入的聊天数和明细总数，并合计折叠次数、已折叠历史、多轮净节省估算和按 API 单价折算的金额。只有聊天明细里归属已核实且完整的原始账本才计入，包括累计折叠次数为零的账本。历史量和金额分别累加已知值，并显示各自的覆盖数。`—` 表示没有可用数值，`0` 表示已记录的零值。展开「估算明细与覆盖范围」可查阅多轮估算的分项与代理覆盖。订阅账单另算。

「聊天明细」每个原始聊天 ID 显示一行，包含本机标题、最近经代理的请求、折叠次数、已折叠历史、多轮净节省、API 折算及计入状态。最近时间取归属已核实的代理记录中最新的 `lastSeen`。归属已核实、符合下文索引规则的聊天，账本尚不完整时也会出现在列表中。累计次数缺失时，面板显示当前保留的折叠块供参考。

10 条以内直接显示全部。聊天较多时，可翻页或按标题、ID 搜索。刷新会保留搜索条件和仍有效的页码。标题重复时附短 ID。汇总覆盖全部明细页，始终使用同一份数据。

标题来自 `CODEX_HOME` 指定目录或 `~/.codex` 中的 `session_index.jsonl`。插件在索引末尾最多读取 4 MiB，只展示已核实路由归属的原始 ID 对应的标题，标题以纯文本显示，保留 200 个 Unicode 码点。单个标题缺失或索引不可用时，已核实的聊天以短 ID 显示，符合账本条件的行照常计入。索引可读时，未匹配的聊天只在代理覆盖范围中计数。

聊天归属核对使用当前代理日志及最近两份可读归档，每份最多读取末尾 12 MiB。归档支持 `<日志>.archive/<版本段>` 文件和 `<日志>.archive/<版本段>/<日志名>`。页面只接收已核实的聊天 ID、索引标题、数值和来源状态。

继承记录可提供最近请求时间。同 ID 账本有已完成且有用量的同 ID 请求时，归属核对会忽略已配对完成、输入和输出用量均为零的交叉转发。重新判定交叉转发时，必须在同一可读日志段内核对完整的连接打开记录、调试级握手、发送记录、发送诊断和完成诊断。聊天已确认但同 ID 账本存在归属冲突时，该行保留代理原值并标出「归属待核实，未计入汇总」。缺少完整账本的行也标出排除原因。代理覆盖范围另显示无法核实归属的代理记录数量。CLI 账本排除在桌面聊天汇总范围之外。直连 Magpie 的请求由 Magpie 处理。

折叠提醒阈值保存到共享代理的 `compress.nudgeGrowthTokens`。默认 50,000 tokens，页面优先显示本机配置。达到阈值时，代理会提醒模型考虑折叠。单独配置的分层阈值及高压规则仍适用。保存操作经 billion-context 的配置接口立即读回，可能影响使用同一默认值的其他客户端。

## 恢复和移除

1. 在插件页点击 **恢复 Magpie 直连**，阅读提示后确认切换。刷新后展开 **查看线路地址**，确认两条地址都直接指向 Magpie。
2. 退出并重新打开 Codex。然后在 Magpie 的插件设置中移除该插件，或执行 `magpie plugin rm codex-bili-magpie-route`。若用本地路径安装后 CLI 显示的标识不同，使用 `magpie plugin list` 找到对应条目。
3. Windows 上若要关闭插件登记的代理恢复任务，在当前用户的 PowerShell 中执行以下命令。

```powershell
$runner = Join-Path $env:LOCALAPPDATA 'CodexBiliMagpieRoute\proxy-recovery\proxy-windows.ps1'
powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $runner -Mode Remove
```

页面无法打开时，可以手动把表中两处地址改成直连值。仅在需要恢复整份旧配置时使用对应备份，以免覆盖备份之后的其他设置。Codex 会继续使用最后保存的线路。

## 隔离验证

在插件项目目录运行 `bun test`。测试覆盖明细和汇总共用计入口径、原始 ID 去重、主账本归属冲突、零值与可选字段覆盖、CLI 与未列出账本排除、有界索引与归档，以及统计恢复、线路、鉴权、阈值和 Windows 代理恢复行为。

运行 `npm pack --pack-destination <临时目录>`，解包后将 `MAGPIE_PROBE_PACKAGE_DIR` 指向其中的 `package` 目录。`Desktop compatibility` 工作流在 Windows 上使用 Edge 沙盒，在 macOS 上使用 AppKit 承载的原生 WKWebView。两边复用 `checks/desktop-probe.mjs`，使用模拟代理、临时 Codex 配置及代理日志归档，验证两条聊天逐项对账、已核实的零用量交叉转发、冲突排除、纯文本标题、排序、统计和服务恢复，以及零 POST 和 Codex 配置字节核对。

Windows 探针使用隔离端口 `MAGPIE_PROBE_PORT=0`，可用 `MAGPIE_PLAYWRIGHT_MODULE` 指定 Playwright Core 的 `index.mjs`。macOS 探针把 `checks/wkwebview.swift` 编译为原生探针，然后将可执行文件路径传给 `bun checks/desktop-probe.mjs`。

Windows 探针还使用 35 条聊天验证各页及搜索结果共用同一汇总、同名标题、索引缺失回退、缺值覆盖和窄窗口布局。

## 许可证

[MIT](LICENSE)
