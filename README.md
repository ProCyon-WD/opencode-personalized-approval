# OpenCode 个性化审批插件

插件根据你批准过的文件操作生成候选规则，手动启用后才会免审。默认使用 **TaskAuth**，由 PDP 判断是否免审，PAP 管理规则和审批记录。两者共用一个本机服务。

## 1. 首次安装

适用于 macOS 和 Linux。先安装 Git、[Node.js 24](https://nodejs.org/zh-cn/download) 和 Python 3.11+，将单独获取的 TaskAuth 源码包放在 `~/Downloads/openclaw_task_authorization-main.zip`，无需解压。

已有 OpenCode 2.4.5 可跳过第一条命令。已通过 Git 安装插件的用户，请在插件目录执行 `git pull --ff-only` 代替重新克隆。

```sh
npm install -g @opencode/cli@2.4.5

plugins="${XDG_CONFIG_HOME:-$HOME/.config}/opencode/plugins"
mkdir -p "$plugins"
git clone https://github.com/ProCyon-WD/opencode-personalized-approval.git \
  "$plugins/opencode-personalized-approval"

venv="${XDG_DATA_HOME:-$HOME/.local/share}/opencode-approval-venv"
python3 -m venv "$venv"
"$venv/bin/python" -m pip install 'cryptography>=42'
```

## 2. 启动 PDP 和 PAP（终端一）

```sh
plugin="${XDG_CONFIG_HOME:-$HOME/.config}/opencode/plugins/opencode-personalized-approval"
venv="${XDG_DATA_HOME:-$HOME/.local/share}/opencode-approval-venv"
PYTHON="$venv/bin/python" sh "$plugin/service/start.sh" "$HOME/Downloads/openclaw_task_authorization-main.zip"
```

看到 `OpenCode TaskAuth listening on http://127.0.0.1:8788` 后保持该终端运行。服务停止时，原本需要审批的操作仍会询问。

## 3. 启动 OpenCode（终端二）

进入你的项目目录，运行以下命令。

```sh
opencode --standalone
```

在 OpenCode 会话中输入 `/approval status`，看到 **TaskAuth PDP/PAP 已连接** 即部署成功。首次使用时，输入 `/connect` 连接模型服务，再用 `/models` 选择支持工具调用的模型。

如需独立运行，可跳过 TaskAuth 依赖和服务启动，改用 `PERSONALIZED_APPROVAL_BACKEND=local opencode --standalone`。更多配置见 [TaskAuth 部署指南](TASKAUTH.md)。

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
