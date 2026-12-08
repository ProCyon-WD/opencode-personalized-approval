import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync, linkSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { bind, capture, matches, validSelector } from "../src/paths.js"
import { digest, Store } from "../src/store.js"
import { command, preference } from "../src/commands.js"
import { learnWithModel } from "../src/model-learning.js"

function files(t) {
  const root = mkdtempSync(path.join(tmpdir(), "approval-test-"))
  mkdirSync(path.join(root, "docs"))
  writeFileSync(path.join(root, "docs/guide.md"), "hello\n")
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}
function store(t) {
  const connection = new DatabaseSync(":memory:")
  t.after(() => connection.close())
  return new Store(connection)
}
function observe(db, file, call = file, origin = "once", session = "main") {
  return db.observe({ session, message: "msg-" + call, call, operation: "overwrite", file }, origin)
}
function decide(root, file, tool, input, status, extra = {}) {
  const call = capture({ tool, info: { name: tool, options: { permission: "edit" } }, input })
  return bind(root, root, call, {
    action: "edit",
    resources: [file],
    metadata: { files: [{ file, status, ...extra }] },
  })
}

test("native preview and current filesystem distinguish create, overwrite, append and edit", (t) => {
  const root = files(t)
  const file = "docs/guide.md"
  assert.equal(decide(root, file, "write", { path: file, content: "new" }, "modified").operation, "overwrite")
  assert.equal(
    decide(root, file, "write", { path: file, content: "hello\nmore\n" }, "modified", {
      additions: 1,
      deletions: 0,
    }).operation,
    "append",
  )
  assert.equal(
    decide(root, file, "edit", { path: file, oldString: "hello", newString: "hi" }, "modified").operation,
    "edit",
  )
  const newFile = "docs/new.md"
  assert.equal(decide(root, newFile, "write", { path: newFile, content: "hi" }, "added").operation, "create")
  assert.equal(decide(root, file, "write", { path: file, content: "hi" }, "added"), undefined)
  assert.equal(decide(root, file, "write", { path: file, content: "" }, "modified"), undefined)
  assert.equal(decide(root, file, "write", { path: newFile, content: "hi" }, "modified"), undefined)
})
test("only a single identified patch target participates", (t) => {
  const root = files(t),
    file = "docs/guide.md"
  const patch = "*** Begin Patch\n*** Update File: docs/guide.md\n@@\n-hello\n+hi\n*** End Patch"
  assert.equal(decide(root, file, "patch", { patchText: patch }, "modified").operation, "edit")
  for (const line of [
    "*** Delete File: docs/out.md",
    "*** Move to: docs/out.md",
    "*** Update File: docs/out.md",
  ])
    assert.equal(
      decide(root, file, "patch", { patchText: patch.replace("@@", line + "\n@@") }, "modified"),
      undefined,
    )
  assert.equal(capture({ tool: "shell", input: { command: "echo hello" } }), undefined)
})
test("symlink parents, sensitive working directories, hard links and outside paths stay native", (t) => {
  const root = files(t)
  mkdirSync(path.join(root, "credentials"))
  writeFileSync(path.join(root, "credentials", "guide.md"), "hidden")
  symlinkSync(path.join(root, "credentials"), path.join(root, "alias"), "dir")
  linkSync(path.join(root, "docs", "guide.md"), path.join(root, "docs", "second.md"))
  for (const [base, file] of [
    [root, "alias/guide.md"],
    [path.join(root, "credentials"), "guide.md"],
    [root, "docs/second.md"],
    [root, "../guide.md"],
    [root, "missing/new.md"],
  ]) {
    assert.equal(
      decide(
        base,
        file,
        "write",
        { path: file, content: "update" },
        file.startsWith("missing") ? "added" : "modified",
      ),
      undefined,
    )
  }
})
test("selectors match one directory level and reject sensitive or ambiguous names", () => {
  assert.ok(validSelector("docs/*.md"))
  for (const p of [
    "**/*.md",
    "docs/*",
    "docs/.env",
    "docs/*.pem",
    "docs/../x",
    "docs/a:b",
    "secrets/guide.md",
    "docs/wallet.dat",
    "docs/CON.md",
  ])
    assert.equal(validSelector(p), false, p)
  assert.ok(matches("docs/*.md", "docs/指南.md"))
  assert.equal(matches("docs/*.md", "docs/api/指南.md"), false)
})
test("one approval creates only a candidate; duplicate and baseline observations never widen a grant", (t) => {
  const db = store(t)
  observe(db, "docs/a.md")
  observe(db, "docs/a.md")
  observe(db, "docs/b.md", "b", "baseline")
  db.learn("main")
  db.learn("main")
  const [r] = db.list("main")
  assert.equal(db.list("main").length, 1)
  assert.equal(r.status, "candidate")
  assert.equal(db.match("main", "overwrite", "docs/a.md"), undefined)
  assert.equal(db.all("SELECT * FROM links").length, 1)
  db.change("main", r.id, "active", false)
  assert.equal(db.match("another", "overwrite", "docs/a.md").id, r.id)
  assert.equal(db.match("main", "edit", "docs/a.md"), undefined)
})
test("two distinct allow-once replies suggest a narrow family; a negative sibling blocks the suggestion", (t) => {
  const db = store(t)
  observe(db, "docs/a.md")
  observe(db, "docs/b.md", "b", "native")
  db.learn("main")
  assert.ok(!db.list("main").some((r) => r.selector.includes("*")))
  observe(db, "docs/b.md", "b2")
  db.learn("main")
  const pattern = db.list("main").find((r) => r.selector === "docs/*.md")
  assert.equal(pattern.status, "candidate")
  observe(db, "lib/a.md")
  observe(db, "lib/b.md")
  observe(db, "lib/c.md", "c", "reject")
  db.learn("main")
  assert.ok(!db.list("main").some((r) => r.selector === "lib/*.md"))
})
test("session veto wins over a shared glob including a case alias; a fork records its own correction", (t) => {
  const db = store(t)
  const shared = db.rule("", "overwrite", "docs/*.md", "manual")
  db.change("main", shared, "active", false)
  const local = db.change("main", shared, "revoked", true, "docs/guide.md")
  assert.ok(!db.match("main", "overwrite", "docs/Guide.md"))
  assert.equal(db.match("fork", "overwrite", "docs/guide.md").id, shared)
  observe(db, "docs/guide.md", "forkcall", "baseline", "fork")
  const correction = preference("本会话覆盖 `docs/guide.md` 还是先问我")
  db.directive("fork", "user-1", correction)
  assert.ok(!db.match("fork", "overwrite", "docs/Guide.md"))
  assert.ok(db.match("other", "overwrite", "docs/guide.md"))
  db.change("main", local, "active", false)
  assert.ok(db.match("main", "overwrite", "docs/guide.md"))
})
test("replaying a correction or learning after manual reactivation preserves the decision", (t) => {
  const db = store(t)
  observe(db, "docs/guide.md")
  db.learn("main")
  const [r] = db.list("main")
  const d = preference("这个项目以后覆盖 `docs/guide.md` 还是先问我。")
  db.directive("main", "u1", d)
  assert.equal(db.list("main")[0].status, "revoked")
  db.change("main", r.id, "active", false)
  db.learn("main")
  db.directive("main", "u1", d)
  assert.equal(db.list("main")[0].status, "active")
})
test("interval survives reopening; command parsing preserves quoted paths and scope", (t) => {
  const db = store(t)
  observe(db, "docs/a.md")
  db.turn("main", 2)
  assert.deepEqual(db.list("main"), [])
  const restored = new Store(db.db)
  restored.turn("main", 2)
  const [r] = restored.list("main")
  command(restored, "main", "propose edit 'docs/user guide.md' --here")
  assert.equal(restored.list("elsewhere").length, 1)
  assert.throws(() => command(restored, "main", "propose edit 'docs/broken.md"))
  assert.throws(() => command(restored, "main", "activate " + r.id + " --selector other/*.md"))
  assert.throws(() => command(restored, "main", "revoke " + r.id + " --selector"))
})
test("model suggestions must cite observed evidence, grounded scope and real user messages", async (t) => {
  const db = store(t)
  const file = "docs/guide.md",
    session = "main"
  const id = observe(db, file, "one")
  const query = "本会话允许直接覆盖 `docs/*.md`"
  const user = { id: "u1", type: "user", text: query }
  db.run("INSERT INTO prompts VALUES (?,?,?)", user.id, session, digest(query))
  const history = [user, { id: "msg-one", type: "assistant" }]
  const proposals = [
    { selector: "docs/*.md", inference: "session", evidence: [id] },
    { selector: "*", inference: "ongoing", evidence: [id] },
    { selector: "docs/extra.md", inference: "inferred", evidence: [id] },
    { selector: file, inference: "ongoing", evidence: ["invented"] },
  ]
  const ctx = {
    session: { context: async () => history },
    experimental: { generate: { text: async () => ({ text: JSON.stringify(proposals) }) } },
  }
  await learnWithModel(ctx, db, session, "local/model", "both")
  const [r] = db.list(session)
  assert.equal(r.status, "candidate")
  assert.equal(r.selector, "docs/*.md")
  assert.equal(r.session, session)
  assert.equal(db.list(session).length, 1)
  assert.equal(db.all("SELECT query FROM reviews")[0].query, "u1")
  user.type = "synthetic"
  assert.match(await learnWithModel(ctx, db, session, "local/model", "both"), /没有匹配项/)
})
test("explicit unquoted preferences and unambiguous recent corrections preserve the original action", (t) => {
  const db = store(t)
  observe(db, "docs/guide.md", "one", "baseline", "fork")
  db.directive("fork", "correct", preference("刚才 docs/guide.md 的操作还是问我，不要免审。"))
  const [rule] = db.list("fork")
  assert.equal(rule.status, "revoked")
  assert.equal(rule.operation, "overwrite")
  assert.equal(rule.session, "fork")
  assert.equal(preference("这个项目以后覆盖 docs/guide.md 还是先问我。").selector, "docs/guide.md")
  assert.equal(preference("如果测试失败以后允许直接覆盖 docs/*.md"), undefined)
  db.observe(
    { session: "fork", message: "msg-one", call: "two", file: "docs/other.md", operation: "edit" },
    "baseline",
  )
  db.directive("fork", "ambiguous", preference("下次这个操作还是先问我。"))
  assert.equal(db.list("fork").length, 1)
})

test("earlier audit records survive a schema upgrade with no invented approval reference", () => {
  const old = new DatabaseSync(":memory:")
  try {
    old.exec(`CREATE TABLE evidence (id TEXT PRIMARY KEY, session TEXT, message TEXT, call TEXT,
      operation TEXT, file TEXT, origin TEXT, at INTEGER);
      INSERT INTO evidence VALUES ('e','s','m','c','edit','one.md','once',1);
      PRAGMA user_version=1;`)
    const db = new Store(old)
    db.learn("s")
    assert.equal(db.list("s")[0].selector, "one.md")
    assert.equal(db.get("SELECT reference FROM evidence WHERE id='e'").reference, null)
  } finally {
    old.close()
  }
})
