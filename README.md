# OpenCode 个性化审批插件

当你多次批准同一项目里的文件操作时，OpenCode 可以记下这些决定、生成候选规则，让你查看依据并手动启用。例如，可以只允许覆盖 `docs/` 直属的 Markdown 文件；新建文件、编辑已有内容、追加和修改子目录文件仍可分别询问。

适用于 **OpenCode 2.x** 的本地主会话，已在 **2.4.5** 上验证。插件以 JavaScript 源码运行，无需构建或安装 npm 依赖。OpenCode 1.x 的插件接口不同。

## 安装

在 macOS 或 Linux 终端中，进入下载的 ZIP 所在目录执行：

```sh
plugin_dir="${XDG_CONFIG_HOME:-$HOME/.config}/opencode/plugins"
mkdir -p "$plugin_dir"
unzip opencode-personalized-approval.zip -d "$plugin_dir"
```

重启 OpenCode，在会话中输入 `/approval help`。仅在某个项目使用时，也可以把压缩包解压到该项目的 `.opencode/plugins/`。两种安装方式选一种。

如果 OpenCode 已经直接允许写文件，插件不会额外弹窗。要体验完整流程，可在一个测试项目的 `opencode.jsonc` 中加入以下权限。已有配置请合并，并保留原有敏感文件的拒绝规则及其优先级。

```json
{
  "permissions": [
    { "action": "edit", "resource": "docs/*.md", "effect": "ask" }
  ]
}
```

OpenCode 自身的通配符可跨目录。插件的 `docs/*.md` 仅匹配直属文件。

## 从一次批准开始

1. 在项目下准备一个已有文件 `docs/guide.md`。让主智能体用内置 `write` 替换它的内容，在 OpenCode 审批框选 **Allow once**。
2. 输入 `/approval learn`，再输入 `/approval list`。复制对应 `overwrite docs/guide.md` 的候选 ID。用 `/approval show ID` 核对操作、作用域、实际路径、来源、消息与调用 ID。
3. 输入 `/approval activate ID`。下一次覆盖同一文件时，符合条件的原生询问可以直接放行。要主动授权同目录其他 Markdown 文件，可运行 `/approval activate ID --selector "docs/*.md"`。这会生成该范围自己的规则 ID。
4. 输入 `/approval revoke ID --here` 即可在当前会话恢复原生审批。从宽规则中仅排除某个文件，可运行 `/approval revoke 宽规则ID --here --selector "docs/guide.md"`。命令返回例外记录的 ID，可用它重新启用。

| 会话命令 | 作用 |
| --- | --- |
| `/approval list` | 列出当前工作区共享规则和当前会话规则，显示 ID、状态、动作和路径。 |
| `/approval show ID` | 查看规则与证据。模型审阅另含对应的用户消息 ID、模型和推断类型。 |
| `/approval learn` | 本地学习本会话已收录的记录。重跑会合并证据并保留手动状态。 |
| `/approval learn --model current --anchors both` | 让当前会话模型从可核对的用户原话和审批记录中提议候选。可将 `current` 换成 `provider/model`。 |
| `/approval propose overwrite "docs/*.md" [--here]` | 直接提出一个候选，便于从已知偏好开始。 |
| `/approval activate ID [--here] [--selector 范围]` | 启用候选，或显式调整授权范围。 |
| `/approval revoke ID [--here] [--selector 范围]` | 在规则原作用域或当前会话创建撤销记录。 |

方括号中的命令参数可选。状态包括 `candidate`、`active`、`revoked`。共享规则绑定 OpenCode 项目 ID 和本地实际工作目录。会话级规则绑定原会话 ID，恢复会话后继续生效。分叉会话沿用共享规则，从自己的新调用开始记录证据。任何匹配的撤销记录都优先于插件的放行规则。对当前会话生效的精确例外也会拦住大小写不同的文件名。

## 如何学习

- 手动学习默认只在本地进行。批准一次或成功执行的原生放行可以产生精确路径候选。同一会话中，对同目录、同扩展名的两个不同文件分别选择 **Allow once**，才会从行为中推断直属通配候选。已知拒绝的同类路径会抑制新的推断。一次操作的多个重复事件不会充当多个独立批准。
- `once`、`always`、`reject` 是 OpenCode 客户端的回复，客户端也可能自动回复。原生 **Allow always** 会另外写入 OpenCode 自己的授权。希望由本插件管理撤销时，请选 **Allow once**。插件只撤销自己的规则。
- 已被插件规则匹配的调用会留下 `baseline` 记录供撤销定位，始终排除在学习正例之外。候选、模型建议及自然语言偏好都需要手动启用。
- 可直接输入“本会话允许直接覆盖 `docs/*.md`”。本地学习会用本会话的已批准调用核对这个范围。输入“本会话覆盖 `docs/guide.md` 还是先问我”会立即创建已观察目标的会话例外；把“本会话”换成“这个项目”即可创建共享例外。“刚才那个操作还是先问我”仅在最近一次已收录的助手消息能唯一确定目标时生效。任意复杂表述可使用模型提议或明确的管理命令。
- 显式指定 `--model` 会把所选用户消息原文、操作、相对路径、证据 ID 和审批来源发送给该模型服务。插件从当前仍可核对的会话上下文取原话，排除合成消息、缺失的上下文，以及无法验证归属的消息。审批库保存消息指纹和引用。模型无法修改规则状态，建议的范围必须通过本地证据校验。
- `--anchors query` 选取带偏好表达的用户消息所关联的证据，`call` 选取已批准调用的证据，`both` 也纳入拒绝和基线记录供模型判断。学习使用安装插件后捕获的审批；旧会话中缺少来源的决定不会补猜。

### 可选自动学习

默认按需执行 `/approval learn`。要每三次成功结束且无后台任务的主会话执行学习一次，可将插件目录放到自动发现目录以外，通过配置加载一次：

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

计数按会话持久化。默认执行本地学习。若希望定期调用模型，可显式设置 `"learnModel": "current"` 或 `"learnModel": "provider/model"`，届时适用上述消息发送范围。模型服务出错时可以手动重试。也可将 `learnEvery` 设为 `0` 关闭定期学习。

## 动作与边界

| 规则动作 | 可匹配的内置工具请求 |
| --- | --- |
| `create` | `write` 新建文件，或单文件 `patch` 新增文件。父目录必须已存在。 |
| `overwrite` | `write` 整体写入已有普通文件。 |
| `edit` | `edit` 的文本替换，或单文件 `patch` 更新。 |
| `append` | `write` 写入已有文件，且可验证原字节是新内容的完整前缀，宿主差异仅有新增行。此项检测限小文件，原文件和输入约 1 MiB 以内。无法判定为追加的整个文件写入按 `overwrite` 处理。 |

插件核对工具、会话、调用 ID、宿主给出的单一资源和变更预览，再检查实际目录及文件状态。外部路径、敏感路径、隐藏目录、父目录链接、目标链接和硬链接，以及删除、移动、多文件补丁和无法关联到具体工具的嵌套请求，均使用 OpenCode 原有决定。空内容覆盖和纯删除补丁也交给宿主。

Shell、远程工作区和子代理使用 OpenCode 原有审批。iCode 的 Bash 字面量重定向可以在文件描述符上执行；本移植保留 OpenCode 原有 Shell 执行和扫描流程。插件对受支持的内置工具做审批时检查，实际文件写入仍由 OpenCode 执行。在其他进程并发改动路径时，该钩子不能将检查与写入绑定为一个文件系统操作。

规则及证据存于用户状态目录 `${XDG_STATE_HOME:-~/.local/state}/opencode-personalized-approval/`，每个项目及实际根目录对应独立 SQLite 文件。多个 OpenCode 进程通过 SQLite 事务协调。禁用插件后 OpenCode 继续使用自己的权限配置。

## 验证

在解压后的插件根目录执行。单元测试使用 Node.js 22.13+（已验证 Node.js 24）。宿主集成测试使用 Python 3.10+、临时项目和回环地址上的模型协议替身，无需模型账号。

```sh
npm test
python3 test/opencode_e2e.py --opencode /absolute/path/to/opencode
```

宿主测试覆盖自动发现、点击单次批准、生成候选、显式模型审阅、激活通配规则、会话撤销、分叉后的新撤销、原生拒绝和重启持久化。

参考实现采用 iCode 个性化审批分支提交 `980f334d`。宿主接口对照 OpenCode `v2.4.5`。 [iCode 分支说明](https://github.com/ProCyon-WD/iCode/blob/980f334dbc8754925139039a97c91db86f8900f5/README.personalized-approval.md) · [OpenCode 服务端插件](https://opencode.ai/docs/build/plugins/server) · [OpenCode 权限](https://opencode.ai/docs/permissions/)
