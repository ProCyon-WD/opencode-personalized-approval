# OpenCode 个性化审批插件

如果你经常批准覆盖 `docs/` 下的 Markdown 文件，可以让插件根据这些审批记录提出一条规则。你查看依据并手动启用后，同类操作就可以免审。想让某个文件恢复询问，也可以只给这个文件加例外。

适用于 **OpenCode 2.x 的本地主会话**，已在 **2.4.5** 上验证。插件直接运行 JavaScript 源码，无需构建或安装 npm 依赖。OpenCode 1.x 的插件接口不同。

[安装](#安装) · [TaskAuth PDP/PAP](TASKAUTH.md) · [审批流程](#审批流程) · [端到端示例](#端到端示例) · [命令速查](#命令速查) · [动作与边界](#动作与边界) · [存储与清理](#存储与清理)

## 安装

第一次使用 OpenCode？请从[安装 OpenCode 到单文件免审](#从安装-opencode-到单文件免审)开始。

已有 OpenCode 时，在 macOS 或 Linux 终端执行以下命令全局安装插件。

```sh
plugin_dir="${XDG_CONFIG_HOME:-$HOME/.config}/opencode/plugins"
mkdir -p "$plugin_dir"
git clone https://github.com/ProCyon-WD/opencode-personalized-approval.git \
  "$plugin_dir/opencode-personalized-approval"
```

已有源码或 ZIP 时，也可以把包含 `package.json` 和 `src/` 的插件目录放到上述位置。只想在单个项目使用时，改放到该项目的 `.opencode/plugins/`。同一插件只加载一次。

重启 OpenCode，在会话中输入 `/approval help`。看到命令列表就说明插件已加载。

## 使用 TaskAuth 决策和管理规则

如果要让 TaskAuth 管理个性化审批，请按 [TaskAuth 接入与验证](TASKAUTH.md) 启动服务，然后在目标项目目录运行以下命令。

```sh
PERSONALIZED_APPROVAL_BACKEND=taskauth opencode
```

在会话中输入 `/approval status`，确认显示 **TaskAuth PDP/PAP 已连接**。原有 `/approval` 命令和下方端到端示例均可继续使用。默认保留独立运行的 `local` 模式。显式选择 TaskAuth 后，服务离线时保留原生询问，管理命令会报错，不读取本地授权兜底。

## 审批流程

**OpenCode 先用原生规则集（Ruleset）判断权限。只有原生结果是 `ask` 时，插件才判断本次请求是否可以免审。**

插件通过 `ctx.permission.hook("evaluate", …)` 按请求查询所选后端。TaskAuth 模式下，PDP 决定是否免审，PAP 管理规则和证据。两种模式均不向原生 Ruleset 注入规则，也不改写 `opencode.json`。启用和撤销从下一次权限检查起生效，无需重启。

### 一次请求如何决定是否询问

```mermaid
flowchart TD
    A{"OpenCode 原生权限"} -->|deny| D["拒绝"]
    A -->|allow| L["保留原生放行"]
    A -->|ask| B{"能核实会话、动作和文件吗？"}
    B -->|否| Q["保留原生询问"]
    B -->|是| C{"命中撤销记录吗？"}
    C -->|是| Q
    C -->|否| E{"命中已启用规则吗？"}
    E -->|否| Q
    E -->|是| F["记录命中依据，仅将本次请求改为 allow"]
```

1. **核对请求。** 插件用会话、消息和工具调用 ID 关联实际参数与审批请求，再核对智能体、绝对路径、单个目标文件和变更预览。无法确认或超出[支持范围](#动作与边界)时，沿用 OpenCode 的决定。
2. **按动作和路径匹配。** 插件同时查询工作区共享规则和当前会话规则。例如 `overwrite docs/*.md` 只允许整体覆盖直接位于 `docs/` 下的已有 Markdown 文件，不授权新建、局部编辑或修改子目录。OpenCode 原生权限里的通配符可以跨目录，两处同名模式的范围可能不同。
3. **撤销优先。** 只要有一条匹配的 `revoked` 记录，插件就保留 `ask`，即使另有 `active` 规则也一样。撤销匹配会忽略大小写。`candidate` 仅供审阅。
4. **只放行当前请求。** 所选后端在同一个 SQLite 事务中完成匹配并记录命中规则 ID。插件核实授权结果和文件目标后才将本次 `effect` 改为 `allow`。匹配无需调用模型。最终权限检查和文件写入仍由 OpenCode 执行，宿主强制要求确认时仍可能询问。

源码入口包括[权限钩子](src/plugin.js)、[动作与路径检查](src/paths.js)和[规则匹配与学习](src/store.js)。

### 审批记录如何变成规则

- **记录。** 对可核实的调用，插件记录客户端的单次批准（`once`）、持续批准（`always`）或拒绝（`reject`）。客户端也可能自动回复。原生直接放行且成功执行的操作记为 `native`。插件放行时记为 `baseline`，便于追溯和撤销，这条记录本身不代表写入成功，也不会被当成新的批准来扩大授权。
- **学习。** 默认手动运行 `/approval learn`。一次有效批准或成功的原生放行就可以产生单文件候选。仅根据行为推断通配规则时，需要在同一会话内，对同一目录、同一扩展名的至少两个不同文件，分别为同一动作选择 **Allow once**。重复批准同一个文件不够。范围内有同类拒绝记录时，本地学习会跳过相应推断。
- **启用。** 用 `/approval show ID` 核对证据，再用 `/approval activate ID` 明确授权。手动提议、模型建议和定期学习产生的候选也需要这一步。重复学习会合并证据并保留手动设置的状态。
- **纠正。** 用 `/approval revoke ID` 撤销原范围，或用 `--here` 只影响当前会话。撤销会让插件停止免审，操作仍可由用户逐次批准。

> [!IMPORTANT]
> 想让插件管理后续免审和撤销，请在原生审批框选 **Allow once**。**Allow always** 还会写入 OpenCode 自己的授权。如果原生决定已经是 `allow`，撤销插件规则也不会恢复弹窗，需要检查 OpenCode 自身的授权。

## 端到端示例

| 示例 | 适合谁 | 能验证什么 |
| --- | --- | --- |
| [从安装 OpenCode 到单文件免审](#从安装-opencode-到单文件免审) | 第一次使用 OpenCode 或这个插件 | 同一个文件先询问，启用后免审，撤销后重新询问 |
| [从两个文件学习通配规则](#从两个文件学习通配规则) | 已装好插件和模型 | 第三个文件也能免审，单独排除它不影响其他文件 |

### 从安装 OpenCode 到单文件免审

你将用内置 `write` 工具反复覆盖一份测试笔记。整个示例只需要一个工作区和一个会话。在本地模式下无需另外启动授权服务。若想验证 TaskAuth 的决策与规则管理，请在第 3 步选择对应的启动方式。

#### 1. 安装 OpenCode 和插件

以下终端命令适用于 macOS 和 Linux。请先准备 Git、[Node.js 24](https://nodejs.org/zh-cn/download)（含 npm）和一个支持工具调用的模型账号。示例固定使用已验证的 [OpenCode CLI](https://opencode.ai/docs/) 版本。已有该版本时跳过安装命令。

```sh
npm install --global @opencode/cli@2.4.5
opencode --version
```

看到 `opencode v2.4.5` 后，把插件安装到当前用户的配置目录。已按上文安装过的读者可以跳过这一步。

```sh
plugins="${XDG_CONFIG_HOME:-$HOME/.config}/opencode/plugins"
mkdir -p "$plugins"
git clone https://github.com/ProCyon-WD/opencode-personalized-approval.git \
  "$plugins/opencode-personalized-approval"
```

#### 2. 准备测试笔记和原生审批

在终端新建一个空目录。确认终端打印出新目录的路径后再继续，避免覆盖现有项目配置。

```sh
demo="$(mktemp -d "$HOME/opencode-note.XXXXXX")" && cd "$demo" && pwd -P
```

提前创建 `docs/note.md`，让每次写入都属于 `overwrite`。配置中的 `edit` 是 OpenCode 对文件修改的原生权限名称。

```sh
git init -q
mkdir docs
printf 'initial\n' > docs/note.md
cat > opencode.json <<'JSON'
{
  "permissions": [
    { "action": "edit", "resource": "docs/note.md", "effect": "ask" }
  ]
}
JSON
printf '%s/docs/note.md\n' "$(pwd -P)"
```

复制最后输出的**文件绝对路径**，用它替换下文消息中的 `<FILE>`，包括尖括号。

#### 3. 启动 OpenCode，连接模型

两种启动方式选一种。`--standalone` 为本次演示启动独立的 OpenCode 服务，避免复用旧进程的配置。请勿加 `--auto`，以免跳过审批框。

**本地模式**适合首次体验。在测试目录执行以下命令。

```sh
opencode --standalone
```

<details>
<summary>可选 · 使用 TaskAuth 验证 PDP 决策和 PAP 规则管理</summary>

这一选项仅适用于包含 `service/start.sh` 的插件版本。你还需要 TaskAuth 源码包、Python 3.11+ 和 Node.js 22.13+。若缺少这些文件，请按上面的本地模式启动。

在**另一个终端**启动授权服务。首次运行时创建虚拟环境并安装依赖。下面假定原始 ZIP 保存在下载目录。

```sh
plugin="${XDG_CONFIG_HOME:-$HOME/.config}/opencode/plugins/opencode-personalized-approval"
venv="${XDG_DATA_HOME:-$HOME/.local/share}/opencode-approval-venv"
python3 -m venv "$venv"
"$venv/bin/python" -m pip install 'cryptography>=42'
PYTHON="$venv/bin/python" sh "$plugin/service/start.sh" "$HOME/Downloads/openclaw_task_authorization-main.zip"
```

等服务显示 `OpenCode TaskAuth listening on http://127.0.0.1:8788`，保持它运行。回到**测试目录所在的终端**，用下面这条命令启动 OpenCode。

```sh
PERSONALIZED_APPROVAL_BACKEND=taskauth opencode --standalone
```

连接模型后，在会话中运行 `/approval status`。确认显示 **TaskAuth PDP/PAP 已连接** 再继续。后续的学习、启用和撤销由 PAP 管理，PDP 逐次判断能否免审。

</details>

接下来在 **OpenCode 输入框**中操作。每次只提交一条命令或消息，等待完成后再继续。

1. 输入 `/connect`，选择[模型服务商](https://opencode.ai/docs/providers/)，按界面提示登录或填写 API 密钥。已连接时跳过。请只在服务商的凭据输入框中填写密钥。
2. 输入 `/models`，选一个能使用 `write` 的模型。确认输入框下方显示 **Build**，在同一个本地主会话中完成后续操作。
3. 输入 `/approval help`，确认看到 `learn`、`list`、`activate` 和 `revoke` 等命令。若命令不存在，检查插件目录下是否直接包含 `package.json` 和 `src/`，然后重新启动 OpenCode。

#### 4. 首次批准，学习并检查候选

发送第一条消息。

```text
只用内置 write 工具，把 <FILE> 的全部内容替换为 draft。请使用给出的绝对路径。
```

OpenCode 2.4.5 的审批框会显示 `Edit docs/note.md`。这是原生文件权限的名称，上方的工具记录应显示 `Write docs/note.md`。核对变化为 `initial` → `draft`，选 **Allow once**。请避开 **Always allow**，否则 OpenCode 会另存一份持续授权，撤销插件规则后可能仍不询问。

写入完成后，在同一会话中逐行执行以下命令。

```text
/approval learn
/approval list
```

应出现一条单文件候选。复制这一行的第一列 ID，替换下文命令中的示例 ID。

```text
8847a0c195aafa99f5c2  candidate  工作区  overwrite  docs/note.md
```

```text
/approval show 8847a0c195aafa99f5c2
```

核对动作是 `overwrite`、目标是 `docs/note.md`，且证据中有 `"origin": "once"`。**此时还没有免审权限。**

#### 5. 启用、验证免审，再撤销

先启用刚才查看的候选，确认列表中的状态变为 `active`。

```text
/approval activate 8847a0c195aafa99f5c2
/approval list
```

再次发送写入消息。这次应直接写入 `published`，不弹出写入审批框。

```text
只用内置 write 工具，把 <FILE> 的全部内容替换为 published。请使用给出的绝对路径。
```

现在撤销同一条规则，确认列表中显示 `revoked`。

```text
/approval revoke 8847a0c195aafa99f5c2
/approval list
```

最后再试一次覆盖。审批框应重新出现，这次选择 **Reject**。

```text
只用内置 write 工具，把 <FILE> 的全部内容替换为 archived。请使用给出的绝对路径。若被拒绝，请停止，不要重试。
```

输入 `/exit` 退出 OpenCode，回到测试目录的终端执行以下命令。

```sh
cat docs/note.md
```

最终应看到 **`published`**。这说明第二次写入已完成，撤销后被拒绝的第三次写入没有改变文件。

若第一次就没有弹窗，请检查当前目录的 `opencode.json` 和已有的持续授权。若启用后仍弹窗，请用 `/approval list` 确认状态为 `active`，再检查实际调用是否使用 `write`、绝对路径和整体覆盖。`edit`、追加和 Shell 命令都不会匹配这条规则。

### 从两个文件学习通配规则

假设你愿意让 OpenCode 直接覆盖 `docs/` 下的 Markdown 文件，但希望本次会话修改 `faq.md` 时单独询问。下面先批准两个文件，用从未批准过的第三个文件验证通配规则，再验证单文件撤销。

| 阶段 | 覆盖的文件 | 预期结果 |
| --- | --- | --- |
| 收集两次批准 | `guide.md`、`setup.md` | 分别询问 |
| 学习后，启用前 | `guide.md` | 仍然询问 |
| 启用 `docs/*.md` | `faq.md` | 首次覆盖就免审 |
| 仅在本会话排除 `faq.md` | `faq.md`、`guide.md` | 前者恢复询问，后者继续免审 |

#### 1. 准备一个独立项目

示例使用全局安装的插件和已配置好模型的 OpenCode。在终端创建测试目录，确认切换成功后再继续。

```sh
demo="$(mktemp -d "$HOME/approval-demo.XXXXXX")" && cd "$demo" && pwd -P
```

在这个新目录里执行以下命令。三个文件都提前建好，这样后续测试的动作都是 `overwrite`。项目配置让 OpenCode 默认询问这些写入。

```sh
git init -q
mkdir docs
for name in guide setup faq; do
  printf 'initial\n' > "docs/$name.md"
done
cat > opencode.json <<'JSON'
{
  "permissions": [
    { "action": "edit", "resource": "docs/*.md", "effect": "ask" }
  ]
}
JSON
pwd -P
opencode
```

记下 `pwd -P` 输出的绝对路径，替换下文的 `<ROOT>`。接下来在**同一个本地主会话**中逐行发送，每次等上一条完成。普通消息请指定内置 `write` 整体覆盖。若智能体改用 Shell、`edit`、`patch` 或相对路径，审批结果可能不同。

#### 2. 分别批准两个文件

```text
请用内置 write，将 <ROOT>/docs/guide.md 的全部内容替换为 guide1。
请用内置 write，将 <ROOT>/docs/setup.md 的全部内容替换为 setup1。
```

两次都应出现审批框。核对目标后分别选择 **Allow once**。如果第一次就没有询问，先检查原生权限和已有的持续授权。

#### 3. 学习并查看候选

```text
/approval learn
/approval list
```

预期看到两条单文件候选和一条通配候选。下面使用示例 ID，实际操作请以自己的列表为准。

```text
e9938bca3ce5f72a6c8b  candidate  工作区  overwrite  docs/*.md
b21e06bf02b051293fe2  candidate  工作区  overwrite  docs/guide.md
539f3a54d6476dff4c4f  candidate  工作区  overwrite  docs/setup.md
```

查看通配候选。`rule` 中应显示 `overwrite` 和 `docs/*.md`，`evidence` 中应能找到刚才两个文件的 `once` 记录。

```text
/approval show e9938bca3ce5f72a6c8b
```

此时再覆盖一次 `guide.md`，**仍应询问**，因为三条规则都还处于 `candidate` 状态。这次也选 **Allow once**。

```text
请用内置 write，将 <ROOT>/docs/guide.md 的全部内容替换为 guide2。
```

#### 4. 只启用通配规则，用第三个文件验证

```text
/approval activate e9938bca3ce5f72a6c8b
/approval list
```

确认 `docs/*.md` 已变为 `active`，两条单文件规则仍为 `candidate`。现在首次覆盖 `faq.md`。

```text
请用内置 write，将 <ROOT>/docs/faq.md 的全部内容替换为 faq1。
```

预期**直接写入，不再询问**。此前没有批准过 `faq.md`，这次由工作区的通配规则放行。

#### 5. 只让当前会话的一个文件恢复询问

```text
/approval revoke e9938bca3ce5f72a6c8b --here --selector "docs/faq.md"
/approval list
```

列表里应同时存在工作区的 `active overwrite docs/*.md` 和本会话的 `revoked overwrite docs/faq.md`。记下后者的 ID。再逐条发送下面两条消息。

```text
请用内置 write，将 <ROOT>/docs/faq.md 的全部内容替换为 faq2。如果被拒绝就停止，不要重试。
请用内置 write，将 <ROOT>/docs/guide.md 的全部内容替换为 guide3。
```

- `faq.md` **重新询问**。这次选 **Reject**，保留 `faq1`。
- `guide.md` **仍然免审**，写入 `guide3`。它自己的精确规则仍是候选，放行来自通配规则。

退出 OpenCode，回到刚才的测试目录，在终端核对实际结果。

```sh
for file in docs/guide.md docs/setup.md docs/faq.md; do
  printf '%s = %s\n' "$file" "$(cat "$file")"
done
```

如果审批和写入都符合预期，应看到以下内容。

```text
docs/guide.md = guide3
docs/setup.md = setup1
docs/faq.md = faq1
```

换到同一工作区的新会话，工作区通配规则仍然有效，刚才的 `--here` 例外只留在原会话。要在原会话恢复 `faq.md` 免审，使用 `/approval activate 例外ID`。重复启用通配规则无法消除这条例外。

如果启用后仍然弹窗，先用 `/approval list` 确认规则状态、作用域和例外，再查看实际工具调用。例如，智能体可能用 `edit` 局部替换、用相对路径写入，或把内容追加到文件末尾。这些调用都不会命中示例的 `overwrite` 规则。

## 命令速查

在 OpenCode 会话中输入，方括号表示可选参数。用 `/approval help` 查看静态帮助，审批库不可用时也能查看。

| 会话命令 | 作用 |
| --- | --- |
| `/approval status` | 检查所选后端、规则库连通性和当前可见的规则数量。 |
| `/approval list` | 列出当前工作区共享规则和当前会话规则，显示 ID、状态、动作和路径。 |
| `/approval show ID` | 在客户端查看规则与证据。派生规则同时显示模型最初建议的范围、作用域、消息 ID、模型和推断类型。 |
| `/approval learn` | 本地学习本会话已收录的记录。重跑会合并证据并保留手动状态。 |
| `/approval learn --model current --anchors both` | 让当前会话模型从可核对的用户原话和审批记录中提议候选。可将 `current` 换成 `provider/model`。 |
| `/approval propose overwrite "docs/*.md" [--here]` | 直接提出一个候选，便于从已知偏好开始。 |
| `/approval activate ID [--here] [--selector 范围]` | 启用候选，或显式调整授权范围。 |
| `/approval revoke ID [--here] [--selector 范围]` | 在规则原作用域或当前会话创建撤销记录。 |

如果 `--here` 或 `--selector` 改变了作用域或路径，命令会返回目标规则的 ID，原规则保持原状态。例如从一条已启用的通配规则派生单文件授权，原来的通配授权仍然有效。需要缩小免审范围时，请核对 `/approval list` 中所有生效和撤销的规则。

## 自然语言偏好与模型学习

插件能识别几种明确的中文偏好。授权需要审阅，要求恢复询问的指令可以立即生效。

| 在会话中输入 | 插件行为 |
| --- | --- |
| 本会话允许直接覆盖 `docs/*.md` | 下次本地学习时，用已批准的调用核对范围。符合条件时生成会话候选，仍需手动启用。 |
| 本会话覆盖 `docs/guide.md`，还是先问我 | 立即创建会话例外。即使本会话还没操作过该文件也能生效。 |
| 这个项目覆盖 `docs/guide.md`，还是先问我 | 立即创建工作区共享例外。 |
| 刚才那个操作还是先问我 | 仅当最近一次已收录的助手消息能唯一确定目标时，才创建会话例外。 |

更复杂的偏好可以用管理命令表达，也可以显式指定模型提议候选。使用模型前，请注意以下数据范围。

- `/approval show` 等管理命令将明细写入客户端的展示字段。后续模型请求只收到一条固定的命令回执。升级前已经写入旧会话的审计文本仍属于那段会话的历史。
- 显式指定 `--model` 会把所选用户消息原文、操作、相对路径、证据 ID 和审批来源发送给该模型服务。插件从当前仍可核对的会话上下文取原话，排除合成消息、缺失的上下文，以及无法验证归属的消息。审批库保存消息指纹和引用。模型无法修改规则状态，建议的范围必须通过本地证据校验。
- `--anchors query` 选取带偏好表达的用户消息所关联的证据，`call` 选取已批准调用的证据，`both` 也纳入拒绝和基线记录供模型判断。学习使用安装插件后捕获的审批。旧会话中缺少来源的决定不会补猜。

### 可选自动学习

默认按需执行 `/approval learn`。若希望同一主会话每完成三轮就学习一次，可将插件目录移到自动发现目录以外，再通过以下配置加载。只有成功结束且没有后台任务的轮次才计数。

```json
{
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-personalized-approval",
      "options": { "learnEvery": 3 }
    }
  ]
}
```

计数按会话持久化。默认执行本地学习。若希望定期调用模型，可显式设置 `"learnModel": "current"` 或 `"learnModel": "provider/model"`，届时适用上述消息发送范围。模型学习使用当前会话的显式选择。继承模型时，按宿主优先级查找智能体模型、最近会话步骤使用的可用模型和宿主默认模型。模型服务出错时可以手动重试。也可将 `learnEvery` 设为 `0` 关闭定期学习。

定期模型学习每次最多发送 12 条尚未审阅的输入。插件按会话、模型、变体和锚点记录进度，包括模型返回空候选列表的情况。剩余输入留给后续轮次，重启后继续。手动执行 `/approval learn --model …` 可以重新审阅当前可核对的证据。结果分别显示审阅的证据数和不同候选规则数。

## 动作与边界

OpenCode 把下列文件操作统一归入原生 `edit` 权限。插件根据工具、文件是否已存在和变更预览进一步区分动作。

| 规则动作 | OpenCode 2.4.5 的处理方式 |
| --- | --- |
| `create` | `write` 新建文件，或单文件 `patch` 新增文件。父目录必须已存在。 |
| `overwrite` | `write` 整体写入已有普通文件。 |
| `edit` | `edit` 的文本替换，或单文件 `patch` 更新。 |
| `append` | 内置 `write` 会在写入后运行适用的格式化器，审批回调无法确认最终字节前缀，因此仅持有 `append` 规则不会自动放行。原有规则可继续查看与撤销。 |

**工具参数使用绝对路径，规则使用相对于启动目录的路径。** 例如从 `/work/demo` 启动时，工具应传入 `/work/demo/docs/guide.md`，规则写作 `docs/guide.md` 或 `docs/*.md`。这样可以核对工具目标与审批预览，避免会话切换目录后误匹配同名文件。

以下请求沿用 OpenCode 原有审批。

- 远程工作区、子代理、Shell、无法关联到具体工具的嵌套请求，以及目录或项目标识与插件启动位置不匹配的会话。
- 删除、移动、多文件补丁、空内容覆盖和纯删除补丁。
- 相对路径、工作区外路径、隐藏目录、父目录链接、目标链接和硬链接。
- 敏感文件，包括已知的代理指令文件（如 `AGENTS.override.md`、`CLAUDE.md`、`CLAUDE.local.md` 和 `GEMINI.md`）及常见服务账号凭据文件（如 `service-account.json` 和 `service_account.json`）。文件名筛查只能识别已知命名。

请保留原生敏感文件拒绝规则。插件在审批时检查路径，OpenCode 随后执行写入。如果其他进程并发改动路径，插件无法保证检查与写入是同一个原子操作。

## 存储与清理

独立模式由插件打开 SQLite 数据库。TaskAuth 模式由服务按工作区打开同一格式的数据库，插件只通过接口操作规则。默认目录是 `~/.local/state/opencode-personalized-approval/`。设置了 `XDG_STATE_HOME` 时，目录为 `$XDG_STATE_HOME/opencode-personalized-approval/`。多个 OpenCode 进程通过 SQLite 事务协调。

- 工作区规则按 OpenCode 项目 ID 和实际启动目录隔离。同一 Git 仓库中，从根目录和子目录启动会使用不同的数据库。
- 本会话规则额外绑定会话 ID。恢复原会话后继续生效。分叉会话沿用工作区规则，从自己的新调用开始记录证据。

升级会保留已有规则和证据。派生规则记录原始审阅来源。旧版派生时遗漏的关联无法可靠推断，可在核实原候选后再次执行相应的派生命令补上。禁用插件后 OpenCode 继续使用自己的权限配置。

默认保留规则和审计历史。需要随宿主删除会话一并清理时，在插件 `options` 中设置 `"pruneDeletedSessions": true`。插件收到会话删除事件后，清理该会话的学习进度、计数和未被规则或审阅引用的证据，同时清理无关联的消息指纹和偏好指令。规则、撤销记录、已关联的证据与模型审阅保留，可继续通过规则 ID 查询。归档会话不会触发清理。

## 验证

在插件根目录执行。单元测试使用 Node.js 22.13+（已验证 Node.js 24）。宿主集成测试使用 Python 3.10+、临时项目和回环地址上的模型协议替身，无需模型账号。

```sh
npm test
python3 test/opencode_e2e.py --opencode /absolute/path/to/opencode
```

TaskAuth 的额外测试和依赖见 [接入说明](TASKAUTH.md#运行测试)。

宿主测试覆盖 Git 子目录隔离、单次批准、学习和激活、继承模型、客户端明细与后续模型请求、首次写入前撤销、格式化后的文件内容、原生拒绝和重启持久化。

参考实现采用 iCode 个性化审批分支提交 `980f334d`。宿主接口对照 OpenCode `v2.4.5`。 [iCode 分支说明](https://github.com/ProCyon-WD/iCode/blob/980f334dbc8754925139039a97c91db86f8900f5/README.personalized-approval.md) · [OpenCode 服务端插件](https://opencode.ai/docs/build/plugins/server) · [OpenCode 权限](https://opencode.ai/docs/permissions/)
