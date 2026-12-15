# OpenCode 个性化审批插件

插件根据你批准过的文件操作生成候选规则。**手动启用后**，匹配的操作才会跳过审批。默认用本地 SQLite 保存规则，无需启动额外服务。

## 1. 安装 OpenCode

以下步骤适用于 macOS 和 Linux。请先安装 Git 和 [Node.js 24](https://nodejs.org/zh-cn/download)（含 npm）。已有 OpenCode 2.4.5 可跳过此步。

```sh
npm install -g @opencode/cli@2.4.5
opencode --version
```

## 2. 安装插件

在终端执行一次，将插件安装到当前用户的全局插件目录。无需编译或安装插件依赖。

```sh
plugins="${XDG_CONFIG_HOME:-$HOME/.config}/opencode/plugins"
mkdir -p "$plugins"
git clone https://github.com/ProCyon-WD/opencode-personalized-approval.git \
  "$plugins/opencode-personalized-approval"
```

## 3. 启动并验证

进入你要使用的项目目录，在终端启动 OpenCode。

```sh
opencode --standalone
```

在 **OpenCode 会话**中输入以下命令。

```text
/approval status
```

看到 **本地 SQLite 已连接** 就说明安装成功。如果找不到 `/approval`，请确认 `opencode-personalized-approval` 目录下直接包含 `package.json` 和 `src/`，然后重启 OpenCode。

首次使用时，输入 `/connect` 连接模型服务，再用 `/models` 选择支持工具调用的模型。

**可选**　如需由 TaskAuth 统一决策和管理规则，请按 [TaskAuth 部署指南](TASKAUTH.md) 启动服务并切换后端。

## 端到端示例

<details>
<summary>用三个测试文件验证免审和撤销</summary>

在新终端创建临时项目，让 OpenCode 在修改 `docs/` 下的 Markdown 文件前询问你。

```sh
demo="$(mktemp -d "$HOME/approval-demo.XXXXXX")" && cd "$demo" && {
  git init -q
  mkdir docs
  for name in guide setup faq; do
    echo initial > "docs/$name.md"
  done
  echo '{"permissions":[{"action":"edit","resource":"docs/*.md","effect":"ask"}]}' > opencode.json
  pwd -P
}
```

复制最后输出的绝对路径，用它替换下文的 `<目录>`。在同一终端运行 `opencode --standalone`，然后在同一个 **Build** 会话中完成以下操作。

1. 发送「只用内置 write 工具，把 `<目录>/docs/guide.md` 的全部内容替换为 draft。」在审批框选择 **Allow once**。
2. 将文件名改为 `setup.md`，再执行一次，仍选 **Allow once**。
3. 依次输入 `/approval learn` 和 `/approval list`，找到 `overwrite docs/*.md` 这一行，复制第一列的 ID。
4. 用 `/approval show ID` 核对范围，确认后输入 `/approval activate ID`。把两条命令中的 `ID` 换成刚复制的值。
5. 用同样的方式覆盖 `faq.md`，这次应直接写入。输入 `/approval revoke ID`，再把 `faq.md` 的内容改为 `final`，此时应重新出现审批框。

</details>
