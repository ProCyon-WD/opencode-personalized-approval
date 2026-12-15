import test from "node:test"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { randomBytes } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { TaskAuth } from "../src/taskauth.js"
import { workspaceKey, Store } from "../src/store.js"
import { DatabaseSync } from "node:sqlite"
import { command } from "../src/commands.js"
import { manage } from "../src/policy.js"

const location = { project: { id: "repo" } }
const record = { session: "s", message: "m", call: "c", file: "docs/a.md", operation: "overwrite" }

test("workspace keeps the old isolation rules; local status counts only visible rules", () => {
  assert.notEqual(workspaceKey(location, "/a"), workspaceKey(location, "/b"))
  assert.notEqual(workspaceKey(location, "/a"), workspaceKey({ project: { id: "other" } }, "/a"))
  const db = new Store(new DatabaseSync(":memory:"))
  try {
    command(db, "other", "propose overwrite docs/a.md --here")
    command(db, "s", "propose overwrite docs/b.md")
    assert.match(command(db, "s", "status"), /本地 SQLite 已连接。当前可见规则 1 条/)
    assert.throws(() => manage(db, "s", "decide", record))
    assert.throws(() => manage(db, "s", "evidence", { ...record, origin: "baseline" }))
    assert.throws(() => manage(db, "", "rules/list"))
    assert.throws(() => manage(db, "s", "rules/activate", { id: "x", here: "false" }))
  } finally {
    db.db.close()
  }
})

test("a generic permit, wrong resource or incomplete reply never waives an approval", async () => {
  const db = new TaskAuth(location, "/a")
  const decision = {
    veto_rule_id: null, reason: "skip", attributed_skills: [],
    decision: "allow", resource: "write", reason_code: "personalized_rule_matched",
    purpose: "approval:skip", decision_id: "1".repeat(32), matched_rule_id: "2".repeat(20),
    policy_version: "opencode:" + "3".repeat(64),
  }
  db.post = async () => decision
  assert.equal(await db.authorize(record, "write"), true)
  for (const change of [
    { veto_rule_id: "a".repeat(20) }, { attributed_skills: null }, { decision: "deny" }, { resource: "edit" }, { reason_code: "explicit_permit" },
    { purpose: "tool:execute" }, { decision_id: "" }, { matched_rule_id: null }, { policy_version: null },
  ]) {
    db.post = async () => ({ ...decision, ...change })
    assert.equal(await db.authorize(record, "write"), false)
  }
})

test("invalid signatures, missing credentials and stalled services cannot approve", async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "approval-rpc-"))
  let stall = false
  const server = createServer((req, res) => {
    req.resume()
    if (stall) return
    res.end(JSON.stringify({ result: true, decision: "allow" }))
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => {
    server.close()
    server.closeAllConnections()
    rmSync(root, { recursive: true, force: true })
  })
  const keyPath = path.join(root, "key")
  const db = new TaskAuth(location, "/a", { keyPath, port: server.address().port, timeout: 1000 })
  await assert.rejects(db.authorize(record, "write"), /凭据/)
  writeFileSync(keyPath, randomBytes(32))
  await assert.rejects(db.authorize(record, "write"), /响应无法验证/)
  await assert.rejects(command(db, "s", "revoke foo"), /响应无法验证/)
  stall = true
  db.options.timeout = 80
  await assert.rejects(db.authorize(record, "write"), /超时/)
})
