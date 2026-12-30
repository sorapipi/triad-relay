# Triad Relay

[English](README.md) | **简体中文**

[![CI](https://github.com/sorapipi/triad-relay/actions/workflows/ci.yml/badge.svg)](https://github.com/sorapipi/triad-relay/actions/workflows/ci.yml)
[![Zero Dependencies · Node >= 18](https://img.shields.io/badge/Zero_Dependencies-Node_%3E%3D_18-43853d)](package.json)
![Localhost Only · 127.0.0.1](https://img.shields.io/badge/Localhost_Only-127.0.0.1-2563eb)
[![Official Companion of Triad Protocol](https://img.shields.io/badge/Official_Companion_of-Triad_Protocol-7c3aed)](https://github.com/sorapipi/triad-protocol)
[![MIT License](https://img.shields.io/badge/License-MIT-0f766e)](LICENSE)

**面向多项目、多 AI 并行协作的本地任务看板。**

当几个 Agent 在不同窗口陆续交付时，哪份报告对应哪项任务？还有哪些结论没贴回规划窗口？Triad Relay 只读监听各项目的 Markdown 报告盒，将完整报告匹配到运行中的任务，并把待贴回结果集中显示，直到你标记闭环。

[Triad Protocol](https://github.com/sorapipi/triad-protocol) 规定规划、实施、独立审查与批准的职责边界。Triad Relay 帮你在这些角色之间转交指令和结果。你决定粘贴什么、贴到哪里。看板不会自动发送聊天消息、授予权限或批准审查。

---

## 一次交接如何闭环

```mermaid
stateDiagram-v2
    [*] --> QUEUED
    QUEUED --> RUNNING: 复制指令并派发
    RUNNING --> READY_TO_RELAY: 匹配完整报告或手动完成
    READY_TO_RELAY --> RELAYED: 复制回传内容或确认已手动贴回
    RELAYED --> READY_TO_RELAY: 二次确认后重开
```

也可以一键建单并派发。三列看板分别显示待派发、运行中和已完成但未贴回的任务。展开底部历史区，可以查看闭环时间和累计贴回次数。

**复制成功后，仍须亲自粘贴到目标窗口。** 两种复制模式会在复制后将任务标记为 `RELAYED`。如果粘贴中断，先到目标讨论串核对。重复回传会返回 `409 ALREADY_RELAYED`，只有明确确认重开后才能补贴，原贴回次数会保留并显示警告。

## 三步上手

需要 Node.js 18 或更高版本，无须安装依赖包。

### 1. 克隆仓库

```sh
git clone https://github.com/sorapipi/triad-relay.git
cd triad-relay
```

### 2. 设置报告盒

首次使用时复制 [config.example.json](config.example.json)。已有本地配置时请保留原文件。

```powershell
# Windows
copy config.example.json config.json
```

```sh
# macOS / Linux
cp config.example.json config.json
```

编辑 `config.json`，至少保留一个项目。将各项目的 `reportsDir` 指向已有报告盒，移除不用的示例。相对路径以配置文件所在目录为基准。`stateFile` 必须放在所有监听目录之外。某个目录缺失时，该项目显示 `MISSING_DIR`，其他项目继续运行。建好目录后点击「重载配置」，也可直接修正并保存配置路径。

点击项目栏的 **+ 新增项目** 或未登记项目提示旁的 **+ 添加项目**，可在参考项目的报告盒旁自动新建 `<id>-reports-box`、复用共享报告盒，或指定自定义路径并选择是否自动建目录。核对会话预览后保存，看板会立即监听并选中新项目，保留建单草稿。

多个项目可以共用 `reportsDir`。同一目录只监听一次，每份报告只匹配组内得分最高的一项任务。未匹配报告只进入托盘一次，筛选组内任一项目都能看到。

### 3. 启动看板

Windows 用户可双击 [scripts/start-windows.bat](scripts/start-windows.bat)。脚本先校验配置，复用已有的健康实例，或启动服务并等待就绪，最长约 10 秒。优先用 Edge、其次用 Chrome 打开独立窗口，两者都找不到时使用默认浏览器。

所有平台也可以在项目根目录运行以下命令。

```sh
npm start
```

打开终端打印的地址，默认为 [http://127.0.0.1:4173](http://127.0.0.1:4173)。运行期间保留终端，按 `Ctrl+C` 停止服务。需要重复启动时建议使用固定端口，同一份状态文件只供一个服务实例使用。

### Windows 固定到任务栏（专属图标 & 无黑框独立窗口）

1. 如有旧版服务运行，先停止一次，以便快捷方式启动新版。使用固定的 `server.port`（默认 `4173`），在项目根目录运行 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-windows-shortcut.ps1`，桌面和开始菜单会出现 **Triad Relay**。如需登录时仅静默启动服务，在命令末尾加上 `--startup`。
2. 右键桌面或开始菜单里的 **Triad Relay**，选择「固定到任务栏」（可能在「显示更多选项」里）。固定这个快捷方式，重启后点击就能拉起后台。若要固定浏览器安装的应用，请启用 `--startup` 并先运行一次快捷方式，再用 Edge 或 Chrome 打开看板地址，选择「安装为应用」并固定该应用。

关闭窗口后服务仍在运行。要取消登录自启，按 `Win+R` 打开 `shell:startup`，移除其中的 **Triad Relay**。若系统禁用了 Windows Script Host 或缺少 VBScript，可用上面的批处理脚本启动。

---

## 试用路由卡

把三至四行路由卡粘贴到建单区。字段支持中英文，用空行隔开指令正文。请将示例项目改成配置中的项目名称或 ID。

焦点在表单控件外时，按 **Ctrl+V** 可直接粘贴路由卡，无须授予网页读取剪贴板的权限。若 Edge `--app` 独立窗口的粘贴按钮未响应，500 毫秒后看板会选中路由卡输入框，此时直接按 **Ctrl+V** 即可。

项目可选配 `threads`（`codex`、`claude`、`antigravity`、`orchestratorHub`）自动带出线程名。回传目标优先使用 `antigravity`，其次使用 `orchestratorHub`。切换项目或 Agent 时会保留手动修改的内容。

**发前防错串守卫**会核对项目、报告盒目录和 Codex、Claude Code 或 Antigravity 的专属会话。项目未登记、会话缺失或名称不一致时，快速派发和待派发卡片都会在复制前要求确认。取消后，剪贴板和任务状态保持不变。

粘贴路由卡或建单时，看板会实时检查同一项目中待派发、运行中、未贴回和已贴回四种状态的重复任务，点击「定位原卡片」即可跳到原任务。

请先在目标应用建好项目和会话，输入线程名后点击 **已建好 · 登记此会话**。名称冲突时可选「改用已登记会话」，轮换新串后也可选「更新登记为此会话」。登记只更新 `config.json` 中对应的会话标签，并同步到已打开的看板。绿灯仅表示名称匹配，粘贴前仍请核对实际窗口。

```text
发往：Runner / demo-run
项目：demo-solver
预期报告：*_runner_check.md
回传目标：Planner

运行示例检查，将 Markdown 报告写入约定的报告盒。
```

核对自动填入的字段，选择回传模式，然后建单或直接派发。把复制的指令粘贴到指定 Agent 线程。看板按项目、文件名和派发时间匹配报告。精确文件名优先于 `*` 和 `?` 通配模式，匹配 Agent 或会话的任务获得加分，同分时按派发先后排序。

| 回传模式 | 贴回内容与操作 |
| --- | --- |
| Ack Only | 一行完成确认，含任务、报告路径和会话健康状态或审查结论。 |
| Summary + Path | 四行摘要，含会话、健康状态、核心结论和报告路径。留意轮换新线程的提示。 |
| Full Paste | 纯聊天任务可填写 `预期报告：无`。手动标完成，将源窗口的原文贴回目标窗口，再到看板确认闭环。 |

## 报告监听与通知

- **多项目只读监听。** 合并 Windows 连续写入事件，等待两次检查的文件大小和修改时间一致，再检查报告尾部。即使丢失最后一次事件，也会在有限时间内轮询补检。超过 512 KiB 的报告会被拒绝。
- **双格式与盲审兼容。** 当前格式如 `2026-04-12_01_runner_check.md` 使用 `## Session Health` 区块。时间戳格式如 `20260412-120000_demo_runner_pass.md` 使用 `Session Health: OK` 或 `SUGGEST_ROTATE`。Tier 2 严格盲审报告可凭 `Blind Isolation Declaration` 与明确的 Verdict 判定完整，无须健康状态尾注。
- **离线补漏。** 启动时补收与运行中任务匹配的报告，静默记录其他既有完整报告。新到的未匹配报告进入托盘，可绑定到共享该报告盒的任一运行中任务、复制路径或忽略。
- **桌面提醒。** 自动匹配成功后，Windows 优先使用原生 Toast，失败时尝试托盘气球通知。macOS 使用 `osascript`，Linux 使用 `notify-send`。手动标完成不会触发桌面通知。系统工具不可用时，看板仍通过 SSE 实时更新。

在 `notifications` 中，`enabled` 控制自动桌面提醒，`sound` 控制 Windows 和 macOS 的声音请求，`browserAudio` 设置浏览器提示音的初始偏好。Linux 声音遵循桌面通知服务设置。首次与页面交互后，浏览器才能播放提示音。关闭自动提醒后仍可点击「测试通知」。共享屏幕时请留意通知预览可能显示项目名和任务名。

## 安全与隐私

| 边界 | 实现 |
| --- | --- |
| 网络 | 服务仅绑定 `127.0.0.1`。看板只加载本地资源并发起同源请求，运行时零外网请求、无遥测。 |
| 浏览器请求 | 所有请求按实际端口校验 `Host`。写请求若携带 `Origin` 或 `Sec-Fetch-Site`，必须通过对应校验。JSON 请求体上限 256 KiB。 |
| 页面渲染 | 严格 CSP、静态资源白名单和 DOM 文本节点。零 `innerHTML`，无内联脚本。 |
| 通知防注入 | `execFile` 固定 `shell: false`。静态 PowerShell 脚本从环境变量读取文本并转义 XML。macOS 和 Linux 将文本作为 `--` 后的独立参数传递。 |
| 文件存储 | 新增项目可创建目录，监听过程不会修改报告文件。看板预览仅显示文件名，点击复制时才获取完整路径。本地状态可能包含指令、路径及摘要。配置、状态、备份和日志不得纳入版本控制。 |

请在可信设备上使用。回环地址无法验证本机其他进程的身份。严格隔离盲审材料，分享报告路径或摘要前核对接收方。

## 测试与隐私扫描

```sh
node --test
node bin/triad-relay.mjs --check-config --config config.example.json
node scripts/privacy-scan.mjs --root .
```

扫描器检查 Git 已追踪的运行期文件，并在不超过 2 MiB 的文本中识别用户目录、邮箱和常见密钥。告警只显示文件、行号和规则名，不回显命中的敏感内容。发布前仍需人工核对变更。

## 许可证

[MIT](LICENSE) © 2026 sorapipi
