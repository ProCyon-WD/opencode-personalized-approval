import { request } from "./policy.js"
import { isOperation, validSelector } from "./paths.js"

const verbs = { 追加: "append", 新建: "create", 覆盖: "overwrite", 修改: "edit", 编辑: "edit" }
export function preference(text) {
  if (typeof text !== "string") return
  const value = text.trim().replace(/[。！!]$/, "")
  const reference =
    /^(?:刚才(?:那个|这个|的)?操作|下次这个操作|刚才\s*[`“]?([^`”\s，。]+?)[`”]?\s*的操作)\s*还是(?:先)?问我(?:[，,]\s*不要免审)?$/u.exec(
      value,
    )
  if (reference && (!reference[1] || validSelector(reference[1])))
    return { here: true, selector: reference[1], intent: "revoke", recent: true }
  const match =
    /^(本会话|这个项目|本项目|以后)(?:以后)?(允许直接|允许自动|可以直接)?(覆盖|新建|修改|编辑|追加)\s*(?:`([^`]+)`|“([^”]+)”|([^\s，。`“”]+?))\s*(?:(?:[，,]\s*)?(还是(?:先)?问我|先问我|需要询问|不要免审))?$/u.exec(
      value,
    )
  if (!match || Boolean(match[2]) === Boolean(match[7])) return
  const selector = match[4] ?? match[5] ?? match[6]
  if (validSelector(selector))
    return {
      here: match[1] === "本会话",
      operation: verbs[match[3]],
      selector,
      intent: match[7] ? "revoke" : "allow",
    }
}
const help = [
  "/approval status                   检查审批后端及规则库连接",
  "/approval learn                    从本会话证据生成候选",
  "/approval learn --model current|provider/model [--anchors both|query|call]",
  "/approval list                     查看本项目及本会话的规则",
  "/approval show ID                  查看候选依据和证据来源",
  "/approval activate ID [--here] [--selector docs/*.md]",
  "/approval revoke ID [--here] [--selector docs/guide.md]",
  "/approval propose overwrite docs/*.md [--here]",
  "--here 表示仅当前会话。create、overwrite、edit 的工具调用需使用可核实的本地绝对路径。",
  "OpenCode 2.4.5 的原生 write 可能在审批后格式化；append 规则在此版本沿用宿主审批。",
].join("\n")

// This command is registered in the client command menu, never as a model tool.
export function command(store, session, input) {
  // Quote paths containing spaces. No shell interpolation takes place.
  const args = []
  const token = /\s*(?:"([^"]*)"|'([^']*)'|([^\s"']+))(?=\s|$)/gy
  const line = input.trim()
  while (token.lastIndex < line.length) {
    const match = token.exec(line)
    if (!match) throw new Error("参数引号或分隔符无效")
    args.push(match[1] ?? match[2] ?? match[3])
  }
  const [verb, ...rest] = args
  if ((!verb || verb === "help") && !rest.length) return help
  // The same command renderer handles synchronous local and asynchronous PAP results.
  function run(method, data, format) {
    const result = request(store, session, method, data)
    return result instanceof Promise ? result.then(format) : format(result)
  }
  if (verb === "status" && !rest.length)
    return run("status", {}, (counts) =>
      `审批后端 ${store.request ? "TaskAuth PDP/PAP" : "本地 SQLite"} 已连接。当前可见规则 ${counts.total} 条，已启用 ${counts.active} 条，已撤销 ${counts.revoked} 条。`)
  if (verb === "learn" && !rest.length)
    return run("learn", {}, (n) => `本次学习采用 ${n} 条批准证据。用 /approval list 查看候选。`)
  if (verb === "list" && !rest.length)
    return run("rules/list", {}, (rules) =>
      rules.map((r) => [r.id, r.status, r.session ? "本会话" : "工作区", r.operation, r.selector].join("  "))
        .join("\n") || "暂无规则。出现文件审批后可运行 /approval learn。")
  if (verb === "show" && rest.length === 1)
    return run("rules/show", { id: rest[0] }, (details) => JSON.stringify(details, null, 2))
  if (verb === "propose") {
    const [op, selector, flag] = rest
    if (
      rest.length < 2 ||
      rest.length > 3 ||
      (flag !== undefined && flag !== "--here") ||
      !isOperation(op) ||
      !validSelector(selector) ||
      selector === "--here"
    )
      throw new Error(help)
    return run("rules/propose", { operation: op, selector, here: Boolean(flag) },
      (id) => `规则 ${id}。用 /approval show ${id} 核对，再用 /approval activate ${id} 启用。`)
  }
  if (verb === "activate" || verb === "revoke") {
    const [id, ...opts] = rest
    if (!id) throw new Error(help)
    let here = false,
      selector
    for (let i = 0; i < opts.length; i++) {
      if (opts[i] === "--here" && !here) here = true
      else if (opts[i] === "--selector" && selector === undefined && validSelector(opts[i + 1]))
        selector = opts[++i]
      else throw new Error(help)
    }
    const status = verb === "activate" ? "active" : "revoked"
    return run("rules/" + verb, { id, here, selector }, (target) =>
      `${target}  ${status}  ${here ? "本会话" : "按规则作用域"}`)
  }
  throw new Error(help)
}
