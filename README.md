# Codex 上下文压缩

Windows 和 macOS 的 Magpie 桌面插件，支持按聊天查看折叠次数和估算节省。打开插件页可切换 Codex 的代理线路、查看共享 billion-context 的健康状态和 token 节省，并调整折叠提醒阈值。

## 安装

在 Magpie 的插件发现页搜索 `magpie-codex-bili` 进行安装。也可以通过 Magpie CLI 按 npm 包名安装。Magpie 会一并安装插件声明的依赖。

```sh
magpie plugin add npm:codex-bili-magpie-route
```

1. 使用官方 Magpie 0.1.5538 时，在侧栏打开 **Codex 上下文压缩**，点击 **接入固定入口**。插件先核对本机 Magpie、插件监听器和两处已识别的 Codex 地址，再备份原配置并一次写入下表的固定入口。已有旧版网关控制接口的安装也可继续使用原线路。
2. 如需从本地文件夹安装，在 Magpie 的插件设置中选中包含 `package.json` 的项目根目录，也可以运行 `magpie plugin add "<插件目录的绝对路径>"`。在 Windows 上，登记本地目录前先进入该目录运行 `bun install --ignore-scripts`，将固定版本的 `billion-context` 安装到插件自己的 `node_modules`。
3. 首次接入后重新打开 Codex 进程或重新载入桌面会话。发送一条消息后，从面板查看当前模式和实际转发记录。已打开的旧连接继续使用加载时的地址。后续切换可直接在同一个聊天进行。

Windows 安装后，桌面面板服务就绪时会立即登记并运行当前用户的登录任务。任务用 Magpie 的 Bun 启动插件依赖的 `billion-context@0.1.218`，保留该用户已有的代理配置、账本和日志目录。端口 `127.0.0.1:8787` 由其他服务监听时，任务等端口释放后再启动代理。代理意外退出后，任务会重试。首次启动期间，打开的面板会继续刷新连接状态。

在 Magpie 桌面设置中启用开机启动，让 Magpie 网关随 Windows 用户登录恢复。任务计划程序里可查看 `CodexBiliMagpieRoute-8787-<当前用户 SID>`。恢复任务的运行记录在 `%LOCALAPPDATA%\CodexBiliMagpieRoute\proxy-recovery\proxy-recovery.log`。macOS 继续使用已有的共享代理。

Magpie 更新时通常会保留本地插件的目录登记。保持原路径及 Magpie 用户配置即可继续使用。如果移动了目录，移除旧登记后选择新目录。

Magpie 在原生沙盒中打开随包提供的静态页面。即使 3488 服务长时间停止，已打开的页面也会保留草稿和上次成功读取的数据，并继续等候新实例。冷打开时会显示离线状态，服务就绪后自动读取线路、统计和阈值。恢复过程只读取状态。

点击 **启用上下文压缩** 会检查共享代理和完整转发。点击 **切到 Magpie 直连** 会核对可用的 Bili 导出、Codex 会话记录和检查点。新一轮使用所选模式，正在输出或处理工具结果的轮次沿用原线路。面板分别显示已保存模式和本代实际转发；首次接入、切换或重启后，发送新轮次即可取得新的转发记录。

已提交直连的会话可以在 8787 离线时使用本机保存的资料。Codex 原生压缩仍从当前会话发起，生成的原生检查点由 Codex 自己保存。

独立服务使用 `127.0.0.1:3488` 提供面板控制，使用 `127.0.0.1:3489` 承接 Codex 流量。直连接入官方 Magpie 的 3425，压缩经 8787 到同一个 3425。Windows 的 `CodexBiliMagpieRoute-3489-<当前用户 SID>` 任务以当前用户身份运行，首次打开按需启动，确认接入后增加登录触发。macOS 接入后在用户的 `~/Library/LaunchAgents` 登记 `org.magpie.codex-bili-route`。Magpie 更新内置 Bun 后，登录启动器会读取同一 Bun 目录的当前版本。

## 地址与备份

| 配置位置 | 插件固定入口 | 原 Magpie 地址 |
| --- | --- | --- |
| 顶层 `openai_base_url` | `http://127.0.0.1:3489/magpie/backend-api/codex` | `http://127.0.0.1:3425/backend-api/codex` |
| `[model_providers.magpie]` 下的 `base_url` | `http://127.0.0.1:3489/magpie/v1` | `http://127.0.0.1:3425/v1` |

旧版以 `http://127.0.0.1:8787/bili/` 加上原 Magpie 地址的两处配置也可迁移。首次从这两处旧代理地址接入时，插件核对压缩链并保留已启用的压缩模式。遇到未知地址、缺少必要字段或端口被其他程序占用，面板会保留原配置。若在 Magpie 选项中明确配置其他面板端口，该端口共享同一服务的控制状态，3488 和 3489 仍须可用。

插件优先使用 `CODEX_HOME` 指定的目录内的 `config.toml`，未设置时使用当前用户主目录下的 `.codex/config.toml`。

| 平台 | 备份及面板签名密钥目录 |
| --- | --- |
| Windows | `%LOCALAPPDATA%\CodexBiliMagpieRoute`，未设置时使用 `%USERPROFILE%\AppData\Local\CodexBiliMagpieRoute` |
| macOS | `~/Library/Application Support/CodexBiliMagpieRoute` |

接入时，插件将原配置的完整字节保存到 `backups`，将写入前后的 SHA-256 与备份文件名保存到 `backups/fixed-entry.json`。面板签名密钥存放在同一应用目录。持久化模式、按轮选择和续聊检查点保存在 `gateway` 子目录。隔离验证时可设置 `MAGPIE_CODEX_BILI_DIR` 指向单独的状态目录，此时签名密钥保存在其父目录。

旧聊天需要从账本恢复时，面板以只读方式打开会话目录下的 `index.db`。它优先使用与 Bili 共享的 `BILI_SESSIONS_DIR`，其次使用当前 Bili 实例的 `sessions.dir`。面板会核对实例返回的配置与本机配置文件，该文件须位于 `$XDG_CONFIG_HOME/billion-context`（默认 `~/.config/billion-context`）或由 `BILI_CONFIG_FILE` 明确指定。均未指定会话目录时使用 `$XDG_DATA_HOME/billion-context/sessions`（默认 `~/.local/share/billion-context/sessions`）。自定义会话目录须使用本机绝对路径。配置无法核对时，面板继续使用已有的可验证导出或缓存检查点。

## Token 统计与阈值

短时断线或统计请求失败时，面板保留上次读取的聊天明细和统计。读取恢复后，列表按最近经代理的请求时间重新排序。

「汇总」显示计入的聊天数和明细总数，并合计折叠次数、已折叠历史、多轮净节省估算和按 API 单价折算的金额。只有聊天明细里归属已核实且完整的原始账本才计入，包括累计折叠次数为零的账本。历史量和金额分别累加已知值，并显示各自的覆盖数。`—` 表示没有可用数值，`0` 表示已记录的零值。展开「估算明细与覆盖范围」可查阅多轮估算的分项与代理覆盖。订阅账单另算。

「聊天明细」每个原始聊天 ID 显示一行，包含本机标题、最近经代理的请求、折叠次数、已折叠历史、多轮净节省、API 折算及计入状态。最近时间取归属已核实的代理记录中最新的 `lastSeen`。归属已核实、符合下文索引规则的聊天，账本尚不完整时也会出现在列表中。累计次数缺失时，面板显示当前保留的折叠块供参考。

10 条以内直接显示全部。聊天较多时，可翻页或按标题、ID 搜索。刷新会保留搜索条件和仍有效的页码。标题重复时附短 ID。汇总覆盖全部明细页，始终使用同一份数据。

标题来自 `CODEX_HOME` 指定目录或 `~/.codex` 中的 `session_index.jsonl`。插件读取索引末尾最多 4 MiB，以纯文本展示标题，保留 200 个 Unicode 码点。只有 HTTP 转发记录或旧日志已轮换时，本机索引与桌面代理账本的 ID 完全一致且账本记录了本机 Magpie 的 Responses 请求，该聊天仍会显示一行。「同 ID 账本最近请求」反映这份账本的活动时间，归属待核实的数值不计入汇总。索引不可读时，已核实的聊天以短 ID 显示。索引可读时，未匹配的聊天只在代理覆盖范围中计数。

聊天归属核对使用当前代理日志及最近两份可读归档，每份最多读取末尾 12 MiB。归档支持 `<日志>.archive/<版本段>` 文件和 `<日志>.archive/<版本段>/<日志名>`。面板显示聊天 ID、索引标题、数值和来源状态。

继承记录可提供最近请求时间。同 ID 账本有已完成且有用量的同 ID 请求时，归属核对会忽略已配对完成、输入和输出用量均为零的交叉转发。重新判定交叉转发时，必须在同一可读日志段内核对完整的连接打开记录、调试级握手、发送记录、发送诊断和完成诊断。聊天已确认但同 ID 账本存在归属冲突时，该行保留代理原值并标出「归属待核实，未计入汇总」。缺少完整账本的行也标出排除原因。代理覆盖范围另显示无法核实归属的代理记录数量。CLI 账本排除在桌面聊天汇总范围之外。直连 Magpie 的请求由 Magpie 处理。

折叠提醒阈值保存到共享代理的 `compress.nudgeGrowthTokens`。默认 50,000 tokens，页面优先显示本机配置。达到阈值时，代理会提醒模型考虑折叠。单独配置的分层阈值及高压规则仍适用。保存操作经 billion-context 的配置接口立即读回，可能影响使用同一默认值的其他客户端。

## 恢复和移除

1. 在插件页点击 **切到 Magpie 直连**，读回模式后展开 **查看线路地址**，点击 **恢复接入前的地址**。插件核对当前配置和备份摘要后原子恢复，并解除固定入口的登录启动。若接入后另外编辑过配置，请先对照备份核对两处地址。
2. 重新打开 Codex 并确认原地址可用，在 Magpie 的插件设置中移除插件，或执行 `magpie plugin rm codex-bili-magpie-route`。本地安装的标识可用 `magpie plugin list` 查看。
3. Windows 上若要关闭插件登记的代理恢复任务，在当前用户的 PowerShell 中执行以下命令。

```powershell
$runner = Join-Path $env:LOCALAPPDATA 'CodexBiliMagpieRoute\proxy-recovery\proxy-windows.ps1'
powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $runner -Mode Remove
```

从旧版地址回退时，先核对当前配置仍是本次迁移写入的版本，再按备份恢复两处配置。即将移除压缩代理时，先读回网关模式并确认直连已生效。

## 隔离验证

在插件项目目录运行 `bun test`。测试覆盖明细和汇总共用计入口径、原始 ID 去重、主账本归属冲突、零值与可选字段覆盖、CLI 与未列出账本排除、有界索引与归档，以及统计恢复、线路、鉴权、阈值和 Windows 代理恢复行为。

运行 `npm pack --pack-destination <临时目录>`，解包后将 `MAGPIE_PROBE_PACKAGE_DIR` 指向其中的 `package` 目录。`Desktop compatibility` 工作流在 Windows 上使用 Edge 沙盒，在 macOS 上使用 AppKit 承载的原生 WKWebView。两边复用 `checks/desktop-probe.mjs`，使用模拟代理、临时 Codex 配置及代理日志归档，验证两条聊天逐项对账、已核实的零用量交叉转发、冲突排除、纯文本标题、排序、统计和服务恢复，以及零 POST 和 Codex 配置字节核对。

Windows 探针使用隔离端口 `MAGPIE_PROBE_PORT=0`，可用 `MAGPIE_PLAYWRIGHT_MODULE` 指定 Playwright Core 的 `index.mjs`。macOS 探针把 `checks/wkwebview.swift` 编译为原生探针，然后将可执行文件路径传给 `bun checks/desktop-probe.mjs`。

Windows 探针还使用 35 条聊天验证各页及搜索结果共用同一汇总、同名标题、索引缺失回退、缺值覆盖和窄窗口布局。

## 许可证

[MIT](LICENSE)
