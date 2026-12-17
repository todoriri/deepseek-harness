---
description: "面向 Linux、macOS 或 Windows 上选择、配置或排查进程隔离的用户与维护者的本地各平台沙箱后端。"
kind: "package-reference"
---

# @deepseek-ai/dsh-sandbox-local

[English](README.md) | 中文

## 概述

`dsh-sandbox-local` 在共享宿主内核和文件系统的同时，限制 Linux、macOS 与 Windows 上的命令及其派生进程。它自动选择受支持的平台 runner；没有可用 runner 时以 `SANDBOX_UNAVAILABLE` 失败，因此命令绝不会静默无限制运行。每次执行都会报告 `full` 或 `partial` 强制执行，以及拒绝和 runner 失败签名，让调用方能区分不可用或损坏的沙箱与策略拒绝。宿主本地 bash 或 pwsh 执行适合选择它；进程需要隔离环境时应改用容器或远程执行器。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

在 `ctx.sandbox` 后挂载此提供方并配一个受限执行器，执行器 spawn 的每条命令都会在你解析的策略下受限运行。随附的[基础组合包](../../bundle/base/cordis.patch.yml)拥有默认策略与执行器接线。

### 何时选择

当命令必须在宿主机上受限运行时选择它：它是挂载 `ctx.sandbox` 的 Linux、macOS 与 Windows 组合的默认后端。当进程必须在隔离环境中运行时请另选机制——容器或远程执行器会替换整个能力，而此提供方与宿主共享内核和文件系统。

### 最小配置

加载沙箱服务并挂载提供方；以下默认值即选择策略。

```yaml
- id: sandbox
  name: '@deepseek-ai/dsh-sandbox-local'
```

| 字段 | 默认值 | 含义 |
|---|---|---|
| `runnerCommand` | `[]` | 自定义 runner argv；会追加 bwrap 兼容的 profile 参数，断言完全强制执行，并跳过内置选择与探测 |
| `runnerFailureSignatures` | `[]` | 识别自定义 runner 自身失败方言的不区分大小写 stderr 子串；与 `runnerCommand` 搭配必需 |
| `probeTimeoutMs` | `5,000` | 每次竞争 runner 候选功能探测的超时时间 |
| `network` | `inherit` | 每条受限命令的网络可达范围；`none` 为每条命令提供只含自身回环的全新网络命名空间（仅 bwrap） |
| `hidePaths` | `[]` | 每条受限命令都看作空只读目录的绝对宿主目录，操作方的 `$HOME` 是预期条目（仅 bwrap） |
| `exposeReadOnly` | `[]` | 以只读方式绑定回去的 `hidePaths` 条目之下的绝对路径，例如被遮蔽主目录下的 node 前缀；需要 `hidePaths` |

生成的[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-sandbox-local)是每个受支持字段及其 JSDoc 的穷尽式真源。

### 受限执行与强制执行

提供方的 `describe()` 方法报告选中的内置 runner 及其强制执行等级，不包装 argv，也不启动探测。单候选平台链立即可知；多候选链在受限执行请求选定档位之前保持未描述。运维方提供的 `runnerCommand` 没有内置 runner 身份，因此不报告描述。

挂载提供方后，命令在你逐调用解析的模式下运行。强制执行是报告的事实，而非承诺：`full` 表示后端管辖模式承诺的每个文件操作，`partial` 表示它只管辖子集——Windows ACL 档（硬链接、读取不受限与 AppContainer ACL 边界）与较旧的 Landlock ABI 是当前的部分强制执行情形，因此需要绝对边界的消费方可以拒绝或向上暴露它们。被拒绝的文件操作通过后端的拒绝方言呈现，执行命令前失败的 runner 会报告结构化的 runner 失败签名。

<a id="network-hardening"></a>
### 网络加固

`network: none` 让每条受限命令运行在只含自身回环的全新网络命名空间中：无宿主服务、无局域网、无互联网。模型传输运行在沙箱之外的 harness 进程中，因此提供方访问不受影响；在受限命令内部，它会阻止 `pnpm install`、`git fetch`、`curl` 以及到宿主服务的回环连接。当自主 agent 的 shell 必须被视为敌对时选择它：可读的凭据加上开放的网络正是外泄的组合。只有 bwrap runner 与 bwrap 兼容的 `runnerCommand` 会应用它。当选择落在 Landlock、Seatbelt 或 Windows ACL runner 上时，`confine()` 以 `SANDBOX_UNAVAILABLE` 拒绝执行并指明该 runner，而不会在网络开放的情况下运行。

```yaml
- id: sandbox
  name: '@deepseek-ai/dsh-sandbox-local'
  config:
    network: none
```

<a id="host-path-hardening"></a>
### 宿主路径加固

`--ro-bind / /` 会把操作方可读的每个文件交给受限命令：非特权用户命名空间不会改变文件所有权，因此 `~/.ssh`、`~/.config/gh` 与 harness 凭据文件默认可读。`hidePaths` 把列出的每个目录替换为空的只读目录；`exposeReadOnly` 把命令仍需要的工具链以只读方式绑定回其中。工作区根目录与 `/tmp` 在被遮蔽目录之下仍可写。哪些路径得以保留由操作方的列表决定，因为工具链位置因宿主而异：符号链接的目标也必须列出，每个路径在加载时必须存在，不在任何遮蔽之下的暴露条目会被当作配置错误拒绝。与 `network` 相同的仅限 bwrap 拒绝规则同样适用。

```yaml
- id: sandbox
  name: '@deepseek-ai/dsh-sandbox-local'
  config:
    network: none
    hidePaths: ['/home/operator']
    exposeReadOnly: ['/home/operator/.local/share/node', '/home/operator/.local/bin']
```

### 失败与恢复

不受支持的平台或不可用的 runner 会拒绝执行：`confine()` 以 `SANDBOX_UNAVAILABLE` 拒绝 并列出该平台的 runner 选项，消费方会呈现该错误，而不是让命令不受限制地运行。启动后拒绝自身 profile 的 runner 由其致命 stderr 签名与退出码识别，因此损坏的沙箱不会被误认为被拒绝的命令。`runnerCommand` 覆盖是操作方断言：它跳过功能探测，并假定配置的 runner 诚实实现与 bwrap 兼容的 profile。

Seatbelt、bwrap 和 Landlock 在 `workspace-write` 下包含策略显式指定的 `additionalWritableRoots`。只读模式忽略这些授权。不存在的路径、非目录、符号链接目录和其他检查失败会在命令启动前触发 `SANDBOX_INVALID_ROOT`。Windows ACL 后端不检查这些额外根目录，仅保留工作区与私有临时目录访问权限。其按 session 的准备阶段会在命令启动前以 `SandboxPreparationError` 拒绝：主机临时根目录位于工作区内时为 `SANDBOX_INVALID_TEMP_ROOT`；无法创建 SID、ACL 授权或私有临时目录时为 `SANDBOX_PREPARATION_FAILED`，以 `Win32Error` 或 Node 错误作为 `cause`，并回滚已创建的部分授权。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

本节解释 runner 选择、各平台 profile 与失败方言；可观察行为已在[使用本包](#use-this-package)中完整说明。

### runner 选择

选择按平台优先、探测其次：每个平台都有 runner 链（`linux`：`bwrap` 再 Landlock；`darwin`：Seatbelt；`win32`：ACL 受限令牌 runner）。唯一候选直接选择、不探测；竞争候选按链序各执行一次功能探测，首个可用结论在提供方生命周期内缓存。没有链的平台、或链上所有探测都失败时，平台不可用，`confine()` 会拒绝执行。

### 平台 profile

bwrap profile 组合只读宿主根目录、全新 `/dev` 与私有 PID 命名空间中的 `/proc`——命令可管理其后代，但看不到宿主进程，因此 procfs 魔法链接无法绕过挂载；`workspace-write` 另加临时的 `/tmp`、把 `TMPDIR` 重写为该挂载点（`--setenv TMPDIR /tmp`，因此宿主 `TMPDIR` 若指向沙箱看不到的目录，绝不会被子命令继承——review.16.10 F2，D134），以及工作区与每个显式额外根目录的可写绑定挂载。[历史私有 PID 笔记](../../../.agents/notes/archived/bug-fix/2026-08-06-bwrap-private-pid-namespace.md)记录该边界。`network: none` 在套接字加固之后追加 `--unshare-net`，且 bwrap 探测运行的就是加固后的 profile，因此 bwrap 拒绝该标志的宿主会被判定为不可用，而不是让每条命令失败。每个 `hidePaths` 条目先以可写 tmpfs 挂载，以便 bwrap 在其下创建挂载点（`exposeReadOnly` 绑定与工作区绑定），最后再重新挂载为只读；该重新挂载不递归，因此遮蔽之下的工作区仍可写。

`@deepseek-ai/node-addon-system/landlock-run` API 提供平台 launcher、功能探测与授权词汇；此提供方只做模式到授权的映射，把路径解析与探测解析保留在带版本的 binary 中。

Seatbelt profile 默认允许，带 `(deny file-write*)` 与来自共享 `writableRoots` 辅助函数的写入 allow-list，因此恰好管辖模式承诺的文件操作；每个根目录都经过规范化，因为 Seatbelt 匹配解析后的路径（`/tmp` 就是 `/private/tmp`）。

Windows 档为每个工作区保留一个确定性写入 SID 和常驻 ACE，同时为每个活跃的会话/工作区对分配一个随机私有临时目录，以及不同的 SID 和可撤销 ACE——共享工作区的会话共享其预期写权限，却不会继承彼此的临时目录权限。新的提供方总会选择新的临时路径和 SID，因此崩溃残留既无法阻止恢复的会话，也无法向其授权。该档报告 `partial` 强制执行，因为 NTFS 硬链接会把同一文件对象别名为多个路径、读取仍不受限，且被其他 AppContainer 工具以包 SID 标记过的目录树对 Low 完整性子进程不可读。

当内置 Windows runner 与技能注册表同时可用时，此提供方会注册 [ACL 诊断技能](../sandbox-windows-acl/README.zh.md#failures-and-recovery)。自定义 `runnerCommand` 不注册该技能；提供方释放时移除技能及其提取的资源。

构建后的 ACL runner 缺失时，源码启动将 `tsx/esm/api` 加载器和 TypeScript 路径映射固定到本安装目录。命令的工作目录和环境中的 `TSX_TSCONFIG_PATH` 无法选择 runner 的源码依赖。

### 拒绝与 runner 失败方言

每个 runner 的内核都有自己的拒绝方言，随每次包装以 `denialSignatures` 携带，`runnerFailureRules` 则给出每个 runner 的致命签名，因此消费方先分类 runner 拒绝，再检查拒绝签名。精确的字符串与退出码位于 [`src/index.ts`](src/index.ts)，bwrap 的值除外，它们归 `dsh-util-bwrap` 所有。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 插件入口：runner 链选择、功能探测、逐调用包装、ACL 授权生命周期 |
| [`src/profiles.ts`](src/profiles.ts) | Landlock 授权与 Seatbelt SBPL profile 构建器；bwrap profile 来自 `dsh-util-bwrap` |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

先从子系统参考文档了解共享词汇，再看 seam 约定、消费方以及 win32 与 bwrap 档。

- [进程沙箱子系统](../../../docs/subsystems/sandbox.zh.md)——模式、逐调用策略与分类方言。
- [沙箱 seam 包](../sandbox/README.zh.md)——本提供方实现的服务约定。
- [Bash 沙箱执行器](../../shell/bash-sandbox/README.zh.md)——受限的 bash 消费方。
- [Windows ACL 受限令牌档](../sandbox-windows-acl/README.zh.md)——本提供方挂载的 win32 后端。
- [Bubblewrap 参数](../../util/bwrap/README.zh.md)——Linux `bwrap` 档的 bwrap profile 与诊断。

-----

<a id="model-experience"></a>
## 模型体验

通过 [`dsh-bash-sandbox`](../../shell/bash-sandbox/README.zh.md) 和 [`dsh-tool-bash`](../../shell/tool-bash/README.zh.md) 间接影响；它们渲染此提供方的强制执行与拒绝事实，而 [`dsh-sandbox`](../sandbox/README.zh.md) seam 拥有 `SANDBOX_UNAVAILABLE` 文本、本提供方拥有 runner 选择，profile 不进入上下文。

#### KV Cache 影响

不会直接使 KV Cache 失效；请求前缀变更由上述消费方负责。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>


这些限制说明提供方何时不合适，或何时需要特别运维。它们是当前包约束，不是通用平台对比或任务积压。

- **Windows 额外根目录**——额外目录授权仅适用于 Harness 的 `write` 与 `edit` 工具。PowerShell、终端、PTC 及其他受沙箱限制的进程在 `workspace-write` 下保留工作区与私有临时目录访问权限。额外授权不修改其 ACL，也不阻塞其执行。
- **Windows ACL 只能实现部分强制执行**——NTFS 硬链接会使工作区路径与外部路径指向同一个文件对象，读取仍不受限，且被其他 AppContainer 工具以包 SID 标记过的目录树对 Low 完整性子进程不可读。提供方报告 `enforcement: 'partial'`，而不会把该边界夸大为完整强制执行。
- **Landlock 可能只实现部分强制执行**——较旧且受支持的内核 ABI 只能限制自身公开的访问类别，因此报告 `enforcement: 'partial'`，不会夸大为完整强制执行。
- **Seatbelt 依赖已弃用的 `sandbox-exec`**——macOS 仍会提供它，但若 Apple 移除该私有策略引擎，该提供方无法替换或探测。
- **runner 选择在提供方生命周期内缓存**——安装、移除或修复 runner 后，必须重载插件才能改变选择。
- **`runnerCommand` 是操作方断言**——配置的自定义 runner 会跳过功能探测，并假定它诚实实现与 bwrap 兼容的 profile；如果它本身是 Bash 脚本，其解释器启动发生在该脚本施加约束之前。
- **网络与宿主路径加固仅限 bwrap**——`network: none`、`hidePaths` 与 `exposeReadOnly` 没有 Landlock、Seatbelt 或 Windows ACL 实现；提供方在该配置下拒绝这些 runner 而不是丢弃配置，因此一旦设置，没有可用 bwrap 的宿主将完全无法限制命令。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

本开发备注是维护者的工作上下文：未决方向与开放问题。它明确不具权威性——已交付的行为、限制与既定理由以上文和包代码为准。

#### 未来：环境一致的能力组

环境一致的能力组示例（例如 bash 加 fs 针对同一个容器）仍未决定。

</details>
