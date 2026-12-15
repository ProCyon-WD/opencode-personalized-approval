// Shared by standalone mode and the TaskAuth service's private SQLite worker.
// Only these application operations cross the boundary. Never accept SQL or a database path.
import { isOperation, validSelector, matches } from "./paths.js"

function check(ok) {
  if (!ok) throw new Error("无效的审批参数")
}

const id = (value) => typeof value === "string" && value.length > 0 && value.length <= 512 && !/[\x00-\x1f]/.test(value)
const hash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value)

export function checkRecord(r) {
  check(id(r.session) && id(r.message) && id(r.call) && isOperation(r.operation) &&
    r.operation !== "append" && validSelector(r.file) && !r.file.includes("*"))
}

export function manage(store, session, method, data = {}) {
  check(id(session) && data && typeof data === "object" && !Array.isArray(data))
  switch (method) {
    case "status":
      return store.get(
        "SELECT COUNT(*) total, COUNT(*) FILTER (WHERE status='active') active, " +
        "COUNT(*) FILTER (WHERE status='revoked') revoked FROM rules WHERE session='' OR session=?", session,
      )
    case "rules/list":
      return store.list(session)
    case "rules/show":
      return store.transaction(() => {
        const rule = store.list(session).find((r) => r.id === data.id)
        if (!rule) throw new Error("找不到规则")
        const evidence = store.all(
          "SELECT e.* FROM evidence e JOIN links l ON e.id=l.evidence WHERE l.rule=? ORDER BY e.at,e.id",
          rule.id,
        )
        return { rule, evidence, reviews: store.reviews(rule.id) }
      })
    case "rules/propose":
      check(typeof data.here === "boolean" && data.selector !== "--here")
      return store.rule(data.here ? session : "", data.operation, data.selector, "用户手动提议")
    case "rules/activate":
    case "rules/revoke":
      check(id(data.id) && typeof data.here === "boolean" &&
        (data.selector === undefined || validSelector(data.selector)))
      return store.change(session, data.id, method === "rules/activate" ? "active" : "revoked", data.here, data.selector)
    case "evidence": {
      const record = { session, message: data.message, call: data.call, operation: data.operation, file: data.file }
      checkRecord(record)
      check(["native", "once", "always", "reject"].includes(data.origin))
      check(data.origin === "native" ? data.reference == null : id(data.reference))
      return store.observe(record, data.origin, data.reference)
    }
    case "prompt": {
      const { message, fingerprint, directive } = data
      check(id(message) && hash(fingerprint))
      if (directive) {
        check(["allow", "revoke"].includes(directive.intent) && typeof directive.here === "boolean")
        if (directive.recent) check(directive.intent === "revoke" && directive.here)
        else check(isOperation(directive.operation) && validSelector(directive.selector))
      }
      store.run("INSERT OR IGNORE INTO prompts VALUES (?,?,?)", message, session, fingerprint)
      if (directive) store.directive(session, message, directive)
      return true
    }
    case "learn":
      return store.learn(session)
    case "turn":
      check(Number.isSafeInteger(data.interval) && data.interval > 0 && typeof data.local === "boolean")
      return store.turn(session, data.interval, data.local)
    case "prune":
      store.pruneDeletedSession(session)
      return true
    case "reviews/input":
      return {
        observed: store.all("SELECT id,message,operation,file,origin FROM evidence WHERE session=? ORDER BY at,id", session),
        prompts: store.all("SELECT id,hash FROM prompts WHERE session=?", session),
      }
    case "reviews/reserve":
      return reserve(store, session, data)
    case "reviews/commit":
      return commit(store, session, data)
    case "reviews/release":
      check(id(data.owner))
      store.run("DELETE FROM auto_reviews WHERE owner=? AND session=?", data.owner, session)
      return true
    default:
      throw new Error("未知的审批管理操作")
  }
}

export function request(store, session, method, data) {
  return store.request ? store.request(session, method, data) : manage(store, session, method, data)
}

// Only opaque digests are needed for batching. No user text is stored or sent to PAP.
function reserve(store, session, { profile, owner, inputs }) {
  check(hash(profile) && id(owner) && Array.isArray(inputs) && inputs.every(hash))
  return store.transaction(() => {
    const now = Date.now()
    const seen = new Set(store.all(
      "SELECT input FROM auto_reviews WHERE session=? AND profile=? AND (owner IS NULL OR expires>?)",
      session, profile, now,
    ).map((row) => row.input))
    const batch = []
    for (const input of inputs) {
      if (seen.has(input)) continue
      store.run("INSERT OR REPLACE INTO auto_reviews VALUES (?,?,?,?,?)",
        session, profile, input, owner, now + 10 * 60 * 1000)
      batch.push(input)
      seen.add(input)
      if (batch.length === 12) break
    }
    return batch
  })
}

function commit(store, session, { owner, count, proposals, model }) {
  check(id(model) && Array.isArray(proposals) && Number.isSafeInteger(count) && count > 0)
  return store.transaction(() => {
    if (owner) {
      check(id(owner))
      const result = store.run("UPDATE auto_reviews SET owner=NULL, expires=0 WHERE owner=? AND session=?", owner, session)
      if (Number(result.changes) !== count) throw new Error("本次自动审阅已过期，请在下轮重试")
    }
    const ids = new Set()
    const rejects = store.all("SELECT operation,file FROM evidence WHERE session=? AND origin='reject'", session)
    for (const p of proposals) {
      check((p.scope === "" || p.scope === session) && isOperation(p.op) && validSelector(p.selector) &&
        ["ongoing", "session", "inferred"].includes(p.inference) && Array.isArray(p.rows) && p.rows.length)
      if (rejects.some((e) => e.operation === p.op && matches(p.selector, e.file, true))) continue
      if (!p.rows.every((row) => {
        const e = store.get("SELECT * FROM evidence WHERE id=? AND session=?", row.id, session)
        return e && ["native", "once", "always"].includes(e.origin) && e.operation === p.op &&
          matches(p.selector, e.file) && store.get("SELECT 1 FROM prompts WHERE id=? AND session=?", row.query, session)
      })) continue
      const rule = store.rule(p.scope, p.op, p.selector, "模型提议，本地证据校验")
      ids.add(rule)
      for (const row of p.rows) {
        store.link(rule, row.id)
        store.run("INSERT OR IGNORE INTO reviews VALUES (?,?,?,?,?)", rule, row.id, row.query, p.inference, model)
      }
    }
    return ids.size
  })
}
