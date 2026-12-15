import { createHash } from "node:crypto"
import { mkdirSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { family, folded, isOperation, matches, validSelector } from "./paths.js"

export const digest = (...values) => createHash("sha256").update(JSON.stringify(values)).digest("hex")
export const workspaceKey = (location, root) => digest(location.project.id, root, location.workspaceID ?? null)
export const stateDirectory = () => path.join(
  process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state"),
  "opencode-personalized-approval",
)
export function openStore(location, root) {
  return openWorkspace(workspaceKey(location, root))
}

export async function openWorkspace(workspace) {
  if (typeof workspace !== "string" || !/^[a-f0-9]{64}$/.test(workspace)) throw new Error("无效工作区")
  const dir = stateDirectory()
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = path.join(dir, workspace + ".sqlite")
  const db = process.versions.bun
    ? new (await import("bun:sqlite")).Database(file, { create: true })
    : new (await import("node:sqlite")).DatabaseSync(file)
  try {
    return new Store(db)
  } catch (error) {
    db.close()
    throw error
  }
}

export class Store {
  constructor(db) {
    this.db = db
    db.exec("PRAGMA busy_timeout=3000")
    this.transaction(() => {
      const { user_version } = db.prepare("PRAGMA user_version").get()
      if (user_version > 4) throw new Error("审批库版本高于此插件版本")
      if (user_version === 1) db.exec("ALTER TABLE evidence ADD COLUMN reference TEXT")
      db.exec(`
      CREATE TABLE IF NOT EXISTS evidence (
        id TEXT PRIMARY KEY, session TEXT NOT NULL, message TEXT NOT NULL, call TEXT NOT NULL,
        operation TEXT NOT NULL, file TEXT NOT NULL, origin TEXT NOT NULL, at INTEGER NOT NULL, reference TEXT);
      CREATE INDEX IF NOT EXISTS evidence_session ON evidence(session, operation, file);
      CREATE TABLE IF NOT EXISTS rules (
        id TEXT PRIMARY KEY, session TEXT NOT NULL, operation TEXT NOT NULL, selector TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('candidate','active','revoked')),
        reasoning TEXT NOT NULL, UNIQUE (session, operation, selector));
      CREATE TABLE IF NOT EXISTS links (rule TEXT NOT NULL, evidence TEXT NOT NULL, PRIMARY KEY(rule,evidence));
      CREATE TABLE IF NOT EXISTS directives (
        id TEXT PRIMARY KEY, session TEXT NOT NULL, scope TEXT NOT NULL, operation TEXT NOT NULL,
        selector TEXT NOT NULL, intent TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS prompts (id TEXT NOT NULL, session TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY(session,id));
      CREATE TABLE IF NOT EXISTS reviews (rule TEXT NOT NULL, evidence TEXT NOT NULL, query TEXT NOT NULL, inference TEXT NOT NULL,
        model TEXT NOT NULL, PRIMARY KEY(rule,evidence,query,inference,model));
      CREATE TABLE IF NOT EXISTS turns (session TEXT PRIMARY KEY, n INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS inherited_reviews (
        rule TEXT NOT NULL, source TEXT NOT NULL, evidence TEXT NOT NULL, query TEXT NOT NULL,
        inference TEXT NOT NULL, model TEXT NOT NULL, PRIMARY KEY(rule,source,evidence,query,inference,model));
      CREATE TABLE IF NOT EXISTS auto_reviews (session TEXT NOT NULL, profile TEXT NOT NULL,
        input TEXT NOT NULL, owner TEXT, expires INTEGER NOT NULL, PRIMARY KEY(session,profile,input));
      CREATE INDEX IF NOT EXISTS auto_reviews_owner ON auto_reviews(owner) WHERE owner IS NOT NULL;
      PRAGMA user_version=4;
    `)
    })
  }
  transaction(fn) {
    this.db.exec("BEGIN IMMEDIATE")
    try {
      const result = fn()
      this.db.exec("COMMIT")
      return result
    } catch (error) {
      this.db.exec("ROLLBACK")
      throw error
    }
  }
  all(sql, ...args) {
    return this.db.prepare(sql).all(...args)
  }
  get(sql, ...args) {
    return this.db.prepare(sql).get(...args)
  }
  run(sql, ...args) {
    return this.db.prepare(sql).run(...args)
  }
  observe({ session, message, call, operation, file }, origin, reference) {
    const id = digest(session, message, call, origin, reference || "").slice(0, 24)
    this.run(
      "INSERT OR IGNORE INTO evidence (id,session,message,call,operation,file,origin,at,reference) VALUES (?,?,?,?,?,?,?,?,?)",
      id,
      session,
      message,
      call,
      operation,
      file,
      origin,
      Date.now(),
      reference ?? null,
    )
    return id
  }
  rule(session, operation, selector, reasoning) {
    if (!isOperation(operation) || !validSelector(selector)) throw new Error("无效动作或路径范围")
    const id = digest(session, operation, selector).slice(0, 20)
    this.run(
      "INSERT OR IGNORE INTO rules VALUES (?,?,?,?,'candidate',?)",
      id,
      session,
      operation,
      selector,
      reasoning,
    )
    return id
  }
  link(id, evidence) {
    this.run("INSERT OR IGNORE INTO links VALUES (?,?)", id, evidence)
  }
  list(session) {
    return this.all(
      "SELECT * FROM rules WHERE session='' OR session=? ORDER BY operation,selector,session",
      session,
    )
  }
  evaluate(session, operation, file) {
    const rules = this.all(
      "SELECT * FROM rules WHERE operation=? AND (session='' OR session=?) AND status!='candidate' ORDER BY id",
      operation, session,
    )
    const version = digest(rules.map((r) => [r.id, r.status, r.session, r.operation, r.selector]))
    if (!validSelector(file) || file.includes("*") || operation === "append") return { version }
    const veto = rules.find((r) => r.status === "revoked" && matches(r.selector, file, true))
    if (veto) return { version, veto: veto.id }
    return { version, rule: rules.find((r) => r.status === "active" && matches(r.selector, file)) }
  }
  match(session, operation, file) {
    return this.evaluate(session, operation, file).rule
  }
  decide(record) {
    return this.transaction(() => {
      const { rule, veto, version } = this.evaluate(record.session, record.operation, record.file)
      if (rule) this.observe(record, "baseline", rule.id)
      return { version, matched: rule?.id, veto }
    })
  }
  authorize(record) {
    return Boolean(this.decide(record).matched)
  }
  reviews(id) {
    // The originating rule keeps its immutable session and selector even if
    // a user later activates a wider, narrower or session-local derivative.
    return this.all(
      `SELECT r.id AS source, r.session, r.selector, v.evidence, v.query, v.inference, v.model
      FROM (
        SELECT rule AS source,evidence,query,inference,model FROM reviews WHERE rule=?
        UNION
        SELECT source,evidence,query,inference,model FROM inherited_reviews WHERE rule=?
      ) v JOIN rules r ON r.id=v.source
      ORDER BY source,evidence,query,inference,model`,
      id,
      id,
    )
  }
  change(session, id, status, here, selector) {
    return this.transaction(() => {
      const source = this.get("SELECT * FROM rules WHERE id=? AND (session='' OR session=?)", id, session)
      if (!source) throw new Error("当前工作区或会话没有这条规则")
      if (!["revoked", "active"].includes(status)) throw new Error("无效状态")
      // A pre-upgrade rule for a newly protected name can still be retired.
      if (!validSelector(source.selector)) {
        if (status !== "revoked" || here || selector) throw new Error("此路径已受保护，只能按原范围撤销")
        this.run("UPDATE rules SET status='revoked' WHERE id=?", id)
        return id
      }
      if (status === "active" && source.status === "revoked" && selector && selector !== source.selector)
        throw new Error("请先按原范围重新启用已撤销规则，再更改范围")
      if (
        selector &&
        !(
          validSelector(selector) &&
          (matches(selector, source.selector) || matches(source.selector, selector))
        )
      )
        throw new Error("新范围必须与原规则直接包含或被包含")
      const target = this.rule(
        here ? session : source.session,
        source.operation,
        selector || source.selector,
        source.reasoning,
      )
      if (target !== id) {
        this.run("INSERT OR IGNORE INTO links SELECT ?, evidence FROM links WHERE rule=?", target, id)
        for (const review of this.reviews(id)) {
          if (review.source === target) continue
          this.run(
            "INSERT OR IGNORE INTO inherited_reviews VALUES (?,?,?,?,?,?)",
            target, review.source, review.evidence, review.query, review.inference, review.model,
          )
        }
      }
      this.run("UPDATE rules SET status=? WHERE id=?", status, target)
      return target
    })
  }
  directive(session, message, { here, operation, selector, intent, recent }) {
    this.transaction(() => {
      if (recent) {
        const last = this.get(
          "SELECT message FROM evidence WHERE session=? ORDER BY at DESC,rowid DESC LIMIT 1",
          session,
        )
        if (!last) return
        const actions = this.all(
          "SELECT DISTINCT operation,file FROM evidence WHERE session=? AND message=?",
          session,
          last.message,
        ).filter((e) => !selector || folded(selector) === folded(e.file))
        if (actions.length !== 1) return
        operation = actions[0].operation
        selector = actions[0].file
      }
      if (!isOperation(operation) || !validSelector(selector)) return
      const id = digest(session, message)
      if (this.get("SELECT id FROM directives WHERE id=?", id)) return
      const scope = here ? session : ""
      this.run(
        "INSERT INTO directives VALUES (?,?,?,?,?,?,?)",
        id,
        session,
        scope,
        operation,
        selector,
        intent,
        Date.now(),
      )
      if (intent !== "revoke") return
      const seen = this.all(
        "SELECT * FROM evidence WHERE session=? AND operation=?",
        session,
        operation,
      ).filter((e) => matches(selector, e.file, true))
      const rule = this.rule(scope, operation, selector, "用户明确要求询问")
      this.run("UPDATE rules SET status='revoked' WHERE id=?", rule)
      for (const e of seen) this.link(rule, e.id)
    })
  }
  learn(session) {
    return this.transaction(() => {
      const rows = this.all(
        "SELECT * FROM evidence WHERE session=? AND origin IN ('once','always','native')",
        session,
      )
      const rejects = this.all(
        "SELECT operation,file FROM evidence WHERE session=? AND origin='reject'",
        session,
      )
      const supported = rows.filter(
        (e) => validSelector(e.file) && !e.file.includes("*") &&
          !rejects.some((r) => r.operation === e.operation && folded(r.file) === folded(e.file)),
      )
      for (const e of supported) this.link(this.rule("", e.operation, e.file, "已观察到的准确路径"), e.id)
      const groups = new Map()
      for (const e of supported.filter((e) => e.origin === "once")) {
        const selector = family(e.file)
        if (!selector) continue
        const key = JSON.stringify([e.operation, selector])
        if (!groups.has(key)) groups.set(key, [])
        groups.get(key).push(e)
      }
      for (const [key, group] of groups) {
        if (new Set(group.map((e) => folded(e.file))).size < 2) continue
        const [op, selector] = JSON.parse(key)
        if (rejects.some((e) => e.operation === op && matches(selector, e.file, true))) continue
        const rule = this.rule("", op, selector, "同一会话中对两个不同文件的单次批准")
        for (const e of group) this.link(rule, e.id)
      }
      for (const d of this.all("SELECT * FROM directives WHERE session=? AND intent='allow'", session)) {
        if (!validSelector(d.selector)) continue
        const seen = supported.filter((e) => e.operation === d.operation && matches(d.selector, e.file))
        if (!seen.length) continue
        const rule = this.rule(d.scope, d.operation, d.selector, "用户明确表达持续偏好")
        for (const e of seen) this.link(rule, e.id)
      }
      return supported.length
    })
  }
  pruneDeletedSession(session) {
    this.transaction(() => {
      this.run("DELETE FROM auto_reviews WHERE session=?", session)
      this.run("DELETE FROM turns WHERE session=?", session)
      this.run(`DELETE FROM prompts WHERE session=? AND id NOT IN (
        SELECT query FROM reviews UNION SELECT query FROM inherited_reviews)`, session)
      this.run(`DELETE FROM directives WHERE session=? AND NOT EXISTS
        (SELECT 1 FROM rules WHERE session=directives.scope AND operation=directives.operation
         AND selector=directives.selector)`, session)
      this.run(`DELETE FROM evidence WHERE session=? AND id NOT IN (
        SELECT evidence FROM links UNION SELECT evidence FROM reviews
        UNION SELECT evidence FROM inherited_reviews)`, session)
    })
  }
  turn(session, interval, local = true) {
    if (!interval) return
    const due = this.transaction(() => {
      this.run("INSERT INTO turns VALUES (?,1) ON CONFLICT(session) DO UPDATE SET n=n+1", session)
      return this.get("SELECT n FROM turns WHERE session=?", session).n % interval === 0
    })
    if (due && local) this.learn(session)
    return due
  }
}
