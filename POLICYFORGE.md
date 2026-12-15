# 将 OpenCode 个性化审批接入 PolicyForge Studio

**当前可以直接复用 Studio 的 TaskAuth 源码。** 手动运行时，需用 [service/start.sh](service/start.sh) 单独启动本插件的 PDP/PAP 服务（`127.0.0.1:8788`）。Studio 的 Portal、Nacos 和共享 PDP 尚未接入。

## 用 Studio 源码验证现有功能

以下命令在本仓库根目录执行，假设两个仓库位于同一父目录。验证使用 [Studio 40596ba](https://github.com/HK-AI-Security-Lab/PolicyForge-Studio/tree/40596bae9cabb741a55280b79c486c371f2c39a5/task-authorization)、Node.js 24、Python 3.12 和 OpenCode 2.4.5。无需下载 TaskAuth ZIP 或启动 Studio 容器。

### 自动验收

安装好 Git、Node.js、Python 和 [OpenCode CLI](README.md#1-首次安装) 后执行。测试会在临时目录加载当前源码，使用本地模拟模型，无需全局安装插件或配置模型账号。

```sh
venv="${XDG_DATA_HOME:-$HOME/.local/share}/opencode-approval-venv"
python3 -m venv "$venv"
export PYTHON="$venv/bin/python"
"$PYTHON" -m pip install 'cryptography>=42'
export PYTHONPATH="$PWD/../PolicyForge-Studio/task-authorization/pdp"

npm test
npm run test:taskauth
"$PYTHON" test/opencode_e2e.py --opencode "$(command -v opencode)"
```

依次验证规则匹配、签名接口和 OpenCode 权限流程。最后一项使用默认后端，覆盖规则生效、撤销、原生拒绝、服务离线和重启后的持久化。

### 手动验收

先按 [README](README.md#1-首次安装) 安装插件。若有两份代码，确认 OpenCode 加载的插件与本次测试的服务版本一致。用以下命令替代 README 的第 2 步。

```sh
venv="${XDG_DATA_HOME:-$HOME/.local/share}/opencode-approval-venv"
PYTHON="$venv/bin/python" sh service/start.sh ../PolicyForge-Studio/task-authorization
```

看到 `OpenCode TaskAuth listening on http://127.0.0.1:8788` 后，保持服务运行。另开终端完成 [三个文件的端到端示例](README.md#端到端示例)。

| 检查项 | 通过条件 |
| --- | --- |
| PAP 连接 | `/approval status` 显示「TaskAuth PDP/PAP 已连接」 |
| 候选规则 | 对两个文件分别选择 **Allow once**，执行 `/approval learn` 和 `/approval list`，看到状态为 `candidate` 的 `overwrite docs/*.md` |
| PDP 免审 | 手动启用后覆盖 `docs/faq.md`，免审且审计原因是 `personalized_rule_matched` |
| 撤销 | 撤销后再次覆盖同一文件，恢复询问且审计原因是 `revoked` |

审计文件位于服务端的 `${XDG_STATE_HOME:-$HOME/.local/state}/opencode-personalized-approval/taskauth-audit.jsonl`。接口及鉴权约定见 [TaskAuth 接口](TASKAUTH.md#接口)。

## 建议的 Studio 集成步骤

建议先参考 `feat/tfs-mls-module` 的做法，将个性化审批放在独立目录，复用 PMS 和 Portal 的策略发布流程。第一阶段保留 `8788` 服务。

| 接入点 | 建议改动 |
| --- | --- |
| PMS | 在 `pms/examples/catalog.json` 注册分组 `PERSONALIZED_APPROVAL` 和策略 `opencode-approval.json`，在 `pms/app/` 校验配置。 |
| Portal | 在「策略生成」页面提供总开关和可免审的操作范围。更新已有策略时，将读取到的 `md5` 作为 `expected_md5` 提交，避免覆盖并发修改。 |
| 审批服务 | 在[匹配个人规则](src/store.js)前检查 PMS 策略。平台只能缩小免审范围。启用平台管控后，策略缺失、无效或读取失败时保留原生询问。个人规则和审批证据继续由 PAP 管理，保存在工作区 SQLite 中。 |
| 审计看板 | 对于 `purpose=approval:skip`，将 `deny` 显示为「保留人工审批」。此时用户仍可批准操作。 |

**验收建议**　保持同一条个人规则为 `active`，在 Portal 关闭免审并发布，再次覆盖同一文件应恢复询问。重新开启后，同一文件应恢复免审。

### 后续共用 Studio PDP

Studio 的 PDP 默认映射到宿主机端口 `18787`。仅修改端口无法接入，还需完成以下适配。

- 在 `task-authorization/pdp/taskauth/` 的 `server.py` 和 `runtime.py` 中接入 [OpenCode 适配器](service/serve.py)。PMS 模式会在每次授权时重建决策器，需要确保每次都能分发 `opencode` 请求。
- 保留请求和响应签名校验，接入 `/v1/approval/*` 管理接口。复用 [SQLite 工作进程](service/worker.js) 时，在 PDP 镜像中加入 Node.js，并为规则库挂载持久化目录。
