import { createHmac, randomUUID, timingSafeEqual } from "node:crypto"
import { readFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { digest, workspaceKey } from "./store.js"

// The service address and credentials are owned by the local user, not by project files.
export function connection() {
  const port = Number(process.env.PERSONALIZED_APPROVAL_PORT ?? 8788)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("无效的 TaskAuth 端口")
  const config = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config")
  return {
    port,
    keyPath: path.join(config, "opencode-personalized-approval", "taskauth.key"),
  }
}

function signature(key, ...fields) {
  return createHmac("sha256", key).update(fields.join("\n")).digest("hex")
}

export class TaskAuth {
  constructor(location, root, options = connection()) {
    this.workspace = workspaceKey(location, root)
    this.options = options
  }

  async post(route, payload) {
    const { port, keyPath, timeout = 2500 } = this.options
    const nonce = randomUUID()
    const stamp = String(Date.now())
    const body = JSON.stringify(payload)
    let key
    try {
      key = readFileSync(keyPath)
    } catch {
      throw new Error("无法读取 TaskAuth 凭据，请先启动 OpenCode 授权服务")
    }
    if (key.length !== 32) throw new Error("无效的 TaskAuth 凭据")
    const abort = new AbortController()
    const timer = setTimeout(() => abort.abort(), timeout)
    try {
      const response = await fetch("http://127.0.0.1:" + port + route, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-approval-time": stamp,
          "x-approval-nonce": nonce,
          "x-approval-signature": signature(key, "POST", route, stamp, nonce, body),
        },
        body,
        signal: abort.signal,
        redirect: "error",
      })
      const text = await response.text()
      const received = response.headers.get("x-approval-signature") || ""
      const expected = signature(key, "RESPONSE", route, nonce, String(response.status), text)
      if (!/^[0-9a-f]{64}$/.test(received) || !timingSafeEqual(Buffer.from(expected), Buffer.from(received)))
        throw new Error("TaskAuth 响应无法验证，请核对服务和当前用户凭据")
      const value = JSON.parse(text)
      if (!response.ok) throw new Error(value.error || "TaskAuth 请求失败")
      return value
    } catch (error) {
      if (abort.signal.aborted) throw new Error("TaskAuth 请求超时，未确认结果")
      throw new Error("TaskAuth 未确认操作：" + error.message)
    } finally {
      clearTimeout(timer)
    }
  }

  async request(session, method, data = {}) {
    const reply = await this.post("/v1/approval/" + method, { workspace: this.workspace, session, data })
    if (!Object.hasOwn(reply, "result")) throw new Error("PAP 响应不完整")
    return reply.result
  }

  async authorize(record, tool) {
    const { session, message, call, operation, file } = record
    const context = {
      scenario: "opencode", purpose: "approval:skip", workspace: this.workspace,
      session_key: session, message, call, operation, file,
      intents: [], skill: null, arguments_sha256: digest(operation, file),
    }
    const result = await this.post("/v1/authorize", {
      principal: { type: "Agent", id: "opencode" },
      action: { id: "tool:execute" },
      resource: { type: "Tool", id: tool },
      context,
    })
    // A generic tool permit or unrecognised response can never waive a prompt.
    return result?.decision === "allow" && result.reason_code === "personalized_rule_matched" &&
      result.resource === tool && result.purpose === context.purpose && result.veto_rule_id === null &&
      typeof result.reason === "string" && Array.isArray(result.attributed_skills) && result.attributed_skills.length === 0 &&
      typeof result.decision_id === "string" && /^[0-9a-f]{32}$/.test(result.decision_id) &&
      typeof result.policy_version === "string" && /^opencode:[0-9a-f]{64}$/.test(result.policy_version) &&
      typeof result.matched_rule_id === "string" && /^[0-9a-f]{20}$/.test(result.matched_rule_id)
  }
}
