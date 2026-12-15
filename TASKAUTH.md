# OpenCode 接入 TaskAuth PDP 和 PAP

插件默认使用 `taskauth` 后端。PDP 判断本次操作是否免审，PAP 管理规则、审批证据和学习进度。两者随同一个本机服务启动。OpenCode 只负责连接该服务。

## 启动

适用于 macOS 和 Linux 的同机单用户场景。需要已安装本版插件的 OpenCode 2.4.5、Node.js 22.13+（验证使用 24）、Python 3.11+ 和 TaskAuth 源码。TaskAuth 是外部依赖，可以使用原始 ZIP（验证版本 `f6bdab4`）或 [PolicyForge Studio 的 task-authorization 目录](POLICYFORGE.md)（验证版本 `40596ba`）。

### 终端一，启动服务

先进入已更新的插件根目录。首次使用时，在插件目录之外创建虚拟环境并安装依赖。

```sh
venv="${XDG_DATA_HOME:-$HOME/.local/share}/opencode-approval-venv"
python3 -m venv "$venv"
"$venv/bin/python" -m pip install 'cryptography>=42'
```

每次启动时按源码位置设置 `taskauth`，然后运行启动脚本。下例默认使用 ZIP。如果两个仓库在同一父目录下，取消注释 Studio 那一行即可。

```sh
venv="${XDG_DATA_HOME:-$HOME/.local/share}/opencode-approval-venv"
taskauth="$HOME/Downloads/openclaw_task_authorization-main.zip"
# taskauth="../PolicyForge-Studio/task-authorization"
PYTHON="$venv/bin/python" sh service/start.sh "$taskauth"
```

看到 `OpenCode TaskAuth listening on http://127.0.0.1:8788` 后，保持该终端运行。脚本接受原始 ZIP 或包含 `pdp/taskauth/server.py` 的目录。已将兼容的 `taskauth-pdp` 安装到所选 Python 环境时，可省略源码参数。启动授权服务无需 OpenClaw Gateway、Docker、Cedar 或模型密钥。

### 终端二，启动 OpenCode

进入要使用 OpenCode 的工作区，确保实际加载的插件目录已更新。若 Git 工作目录与已安装的插件是两份副本，请先同步插件文件并重启 OpenCode。

```sh
opencode --standalone
```

在 OpenCode 会话中依次输入下面两条命令。

```text
/approval status
/approval list
```

- 看到 **TaskAuth PDP/PAP 已连接** 表示已完成带签名的 PAP 请求，并从服务端读取到当前工作区和会话的规则统计。
- 看到 **本地 SQLite 已连接** 表示当前进程使用独立模式。请检查环境变量、插件选项和实际加载的插件版本。
- 连接失败时，检查服务是否运行，以及两个终端的用户、`XDG_CONFIG_HOME` 和端口是否一致。服务和客户端都用环境变量 `PERSONALIZED_APPROVAL_PORT` 覆盖默认端口 8788。Studio 默认映射到宿主机 `18787` 的 PDP 没有注册本插件的 `opencode` 场景和 PAP 路由。

### 可选的本地模式

只使用插件内的 SQLite 时，无需启动服务。在项目目录执行以下命令。

```sh
PERSONALIZED_APPROVAL_BACKEND=local opencode --standalone
```

后端选择顺序为环境变量 `PERSONALIZED_APPROVAL_BACKEND`、插件选项 `options.backend`、默认值 `taskauth`。升级后若仍配置了 `local`，请移除该覆盖并重启 OpenCode。服务不可用时不会自动切换到 `local`。

## 用五分钟验证

保持终端一的服务运行，按照 [README 的端到端示例](README.md#端到端示例) 准备测试文件和原生 `ask` 权限。

| 操作 | 期望结果 |
| --- | --- |
| 对两个已有 Markdown 文件的整体覆盖分别选择 Allow once，然后运行 `/approval learn` | PAP 记录两个单文件候选和一个 `docs/*.md` 候选 |
| 运行 `/approval list` 和 `/approval show ID` | 看到工作区规则和关联证据。候选尚不能免审 |
| 运行 `/approval activate ID`，启用通配候选，再用内置 `write` 和绝对路径覆盖第三个文件 | PDP 返回 `personalized_rule_matched`，本次免审 |
| 运行 `/approval revoke ID --here --selector "docs/faq.md"` | `faq.md` 恢复询问，其他匹配文件仍可免审 |
| 在终端一按 Ctrl+C，重新覆盖原本可免审的文件 | 恢复 OpenCode 原生询问。管理操作不能报告成功 |
| 重新启动服务并执行 `/approval status` 和 `/approval list` | 原规则及例外仍在，已有客户端可恢复连接 |

这里的 ID 使用实际通配规则 ID。对照服务端的 `taskauth-audit.jsonl` 可查看每次 PDP 判断的原因、决策 ID、策略版本以及命中或阻止免审的规则 ID。

## 决策和管理如何分工

```mermaid
flowchart TD
    A{"OpenCode 原生权限"} -->|deny| B["保留拒绝"]
    A -->|allow| C["保留放行"]
    A -->|ask| D{"本地会话和文件校验通过？"}
    D -->|否| E["保留询问"]
    D -->|是| F["TaskAuth PDP"]
    F --> G{"确认命中有效免审规则？"}
    G -->|否或异常| E
    G -->|是| H{"重新核对工具和文件"}
    H -->|一致| I["仅本次免审"]
    H -->|不一致| E
    J["用户命令、审批记录和学习结果"] --> K["TaskAuth PAP"]
    K --> L[("工作区 SQLite")]
    F --> L
```

**服务扩展**　`service/serve.py` 基于 TaskAuth 的 `Handler`、`RuntimePDP`、`RuntimeDecision` 和 `PolicyStore`，在独立监听端口只注册 `opencode` 场景。它复用原有授权请求解析、场景分发、决策响应和 JSONL 审计。PAP 补充了逐条管理规则的接口。原有 OpenClaw 静态策略、意图分类、TaskGrant 和其他 Agent 不参与本次免审。无需修改 TaskAuth 原仓库。

**服务端规则处理**　Python 服务自动启动一个私有 Node.js 子进程 `service/worker.js`，仅通过标准输入输出传递限定的操作。它复用本插件的选择器语义、SQLite 事务和数据库升级代码，不开放额外端口。PDP 和 PAP 均访问该服务端规则库。规则检查和 `baseline` 命中记录在一个事务里提交。策略版本取相同动作和作用域内参与判断的规则快照摘要。

**客户端边界**　OpenCode 插件保留工具调用关联、动作解析、路径与文件状态核验，以及显式选择的模型学习。服务收到工作区摘要、会话和调用标识、动作、相对路径、审批证据、用户消息指纹及结构化偏好。插件不向授权服务发送文件内容、完整用户消息或模型密钥。使用模型学习时，原有模型服务仍会接收选定的学习样本。模型建议只能产生候选，启用始终需要用户命令。

### 接口

以下均为 HTTP POST。管理接口使用 `workspace`、`session` 和 `data` 三个字段。服务不接受客户端提供的数据库文件名或 SQL。

| 路由 | 用途 |
| --- | --- |
| `/v1/authorize` | 复用 TaskAuth 契约，`action.id=tool:execute`，`resource.type=Tool`，实际工具名为 `write`、`edit` 或 `patch` |
| `/v1/approval/status` | 查看后端规则库状态与当前可见规则数量 |
| `/v1/approval/rules/{list,show,propose,activate,revoke}` | 查询、提议、启用和撤销规则，支持会话作用域与派生范围 |
| `/v1/approval/{evidence,prompt,learn,turn,prune}` | 采集审批证据、偏好、学习和清理会话 |
| `/v1/approval/reviews/{input,reserve,commit,release}` | 读取证据、预留自动学习批次、提交候选或释放预留 |

鉴权请求的 `context.scenario` 为 `opencode`，`purpose` 为 `approval:skip`，`operation` 和 `file` 是核实后的动作与相对路径。`arguments_sha256` 是这两个字段组成的 JSON 数组的摘要。仅有带正确签名、用途、工具、决策 ID、规则 ID 和策略版本的明确匹配才可免审。此场景的 `deny` 表示保留原生询问。服务不会将原生拒绝改为放行。

## 数据、故障和部署范围

- **持久化**　服务默认使用 `${XDG_STATE_HOME:-$HOME/.local/state}/opencode-personalized-approval/`。工作区文件名由项目 ID 和实际启动目录等信息生成。与旧版使用同一用户和状态目录时，直接沿用现有 SQLite 数据，包括候选、撤销、历史证据和学习进度。切换前可先备份。使用不同的服务端状态目录即为独立规则库。插件的服务模式不会同时打开本地规则库。
- **故障**　超时、服务离线、签名错误和未命中均保留原生询问。管理接口失败会报错，审批事件不会在本地另建队列补传。如果写操作超时，结果可能尚未确认，恢复后应通过 `/approval list` 或 `/approval show ID` 核对，尤其是撤销。未确认的撤销不能视为已经生效。
- **凭据与身份**　服务只监听 `127.0.0.1`，首次启动在 `${XDG_CONFIG_HOME:-$HOME/.config}/opencode-personalized-approval/taskauth.key` 创建个人密钥。请求和响应使用 HMAC-SHA256 验证，包含随机请求标识。服务校验时间窗口并在进程内拒绝重复标识。不要把密钥放到仓库、项目配置或提示词中。
- **信任边界**　此版本面向同一台机器上的单个可信系统用户。能读取密钥或修改规则库的同用户进程具有管理能力。不要开放公网端口或让多个不互信用户共享该目录。决策审计含相对路径和会话标识，按本机用户数据保护。没有引入多租户身份管理或脚本运行时沙箱。

## 运行测试

在插件根目录执行。下例默认使用原始 ZIP，使用 Studio 时取消注释第二行。测试会启动临时回环服务，不使用真实模型账号或个人规则库。

```sh
export PYTHONPATH="$HOME/Downloads/openclaw_task_authorization-main.zip/openclaw_task_authorization-main/pdp"
# export PYTHONPATH="$PWD/../PolicyForge-Studio/task-authorization/pdp"
export PYTHON="${XDG_DATA_HOME:-$HOME/.local/share}/opencode-approval-venv/bin/python"
npm test
npm run test:taskauth
"$PYTHON" test/opencode_e2e.py --opencode "$(command -v opencode)"
"$PYTHON" test/opencode_e2e.py --backend local --opencode "$(command -v opencode)"
"$PYTHON" test/opencode_e2e.py --backend taskauth --opencode "$(command -v opencode)"
```
