import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync, linkSync, realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { bind, capture, matches, validSelector } from "../src/paths.js"
import { digest, Store } from "../src/store.js"
import { command, preference } from "../src/commands.js"
import { learnWithModel } from "../src/model-learning.js"

function files(t) {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "approval-test-")))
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
  assert.equal(decide(root, file, "write", { path: path.join(root, file), content: "new" }, "modified").operation, "overwrite")
  assert.equal(
    decide(root, file, "write", { path: path.join(root, file), content: "hello\nmore\n" }, "modified", {
      additions: 1,
      deletions: 0,
    }).operation,
    "append",
  )
  assert.equal(
    decide(root, file, "edit", { path: path.join(root, file), oldString: "hello", newString: "hi" }, "modified").operation,
    "edit",
  )
  const newFile = "docs/new.md"
  assert.equal(decide(root, newFile, "write", { path: path.join(root, newFile), content: "hi" }, "added").operation, "create")
  assert.equal(decide(root, file, "write", { path: path.join(root, file), content: "hi" }, "added"), undefined)
  assert.equal(decide(root, file, "write", { path: path.join(root, file), content: "" }, "modified"), undefined)
  assert.equal(decide(root, file, "write", { path: path.join(root, newFile), content: "hi" }, "modified"), undefined)
})
test("only a single identified patch target participates", (t) => {
  const root = files(t),
    file = "docs/guide.md"
  const patch = `*** Begin Patch\n*** Update File: ${path.join(root, file)}\n@@\n-hello\n+hi\n*** End Patch`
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
        { path: base + path.sep + file, content: "update" },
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

test("local authorization requires an absolute input matching the host resource", (t) => {
  const root = files(t)
  const resource = "docs/guide.md"
  for (const input of [resource, path.join(root, "sibling", resource)]) {
    assert.equal(decide(root, resource, "write", { path: input, content: "new" }, "modified"), undefined)
  }
})

test("an explicit first-turn veto needs no tool evidence and stays in its requested scope", (t) => {
  const db = store(t)
  const rule = db.rule("", "overwrite", "docs/*.md", "manual")
  db.change("old", rule, "active", false)
  db.directive("new", "u0", preference("刚才那个操作还是先问我"))
  assert.equal(db.list("new").length, 1)
  db.directive("new", "u1", preference("本会话覆盖 docs/a.md 还是先问我"))
  assert.equal(db.match("new", "overwrite", "docs/a.md"), undefined)
  assert.equal(db.match("new", "overwrite", "docs/b.md").id, rule)
  assert.equal(db.match("old", "overwrite", "docs/a.md").id, rule)
  assert.equal(db.all("SELECT * FROM evidence").length, 0)
})

test("derived review records preserve the original proposal across multiple scope changes", (t) => {
  const db = store(t)
  const file = "docs/a.md", session = "main"
  const evidence = observe(db, file)
  const source = db.rule("", "overwrite", file, "model")
  db.link(source, evidence)
  db.run("INSERT INTO reviews VALUES (?,?,?,?,?)", source, evidence, "user-1", "inferred", "local/model")
  const wider = db.change(session, source, "active", false, "docs/*.md")
  const here = db.change(session, wider, "active", true)
  db.change(session, wider, "active", true)
  const shown = JSON.parse(command(db, session, "show " + here))
  assert.equal(shown.rule.session, session)
  assert.equal(shown.rule.selector, "docs/*.md")
  assert.deepEqual(shown.reviews, [{
    source, session: "", selector: file, evidence, query: "user-1", inference: "inferred", model: "local/model",
  }])
  assert.throws(() => command(db, "other", "show " + here))
})

test("current model follows explicit, agent, last available session model and host default", async (t) => {
  const db = store(t)
  const evidence = observe(db, "docs/a.md", "call")
  const user = { type: "user", id: "u", text: "update the file" }
  db.run("INSERT INTO prompts VALUES (?,?,?)", user.id, "main", digest(user.text))
  const ref = (id) => ({ providerID: "fixture", id })
  const session = { model: ref("session") }
  const agents = [{ id: "default-agent", model: ref("agent") }]
  const history = [user, { type: "assistant", id: "msg-call", model: ref("previous") }]
  let available = [ref("agent"), ref("previous")]
  const selected = []
  const ctx = {
    session: { get: async () => session, context: async () => history },
    agent: { list: async () => ({ data: agents }) },
    model: { list: async () => ({ data: available }), default: async () => ({ data: ref("project") }) },
    experimental: { generate: { text: async ({ model }) => {
      selected.push(model.id)
      return { text: JSON.stringify([{ evidence: [evidence], selector: "docs/a.md", inference: "inferred" }]) }
    } } },
  }
  await learnWithModel(ctx, db, "main", "current", "both")
  delete session.model
  await learnWithModel(ctx, db, "main", "current", "both")
  available = [ref("previous")]
  await learnWithModel(ctx, db, "main", "current", "both")
  available = []
  await learnWithModel(ctx, db, "main", "current", "both")
  assert.deepEqual(selected, ["session", "agent", "previous", "project"])
})

test("named first-turn corrections accept both suffixes and punctuation without treating a question as a grant", (t) => {
  const db = store(t)
  const grant = db.rule("", "overwrite", "docs/*.md", "manual")
  db.change("a", grant, "active", false)
  for (const suffix of ["还是问我", "还是先问我", "，还是问我。", ", 还是先问我"]) {
    const d = preference("这个项目覆盖 `docs/a.md`" + suffix)
    assert.deepEqual(d, { here: false, operation: "overwrite", selector: "docs/a.md", intent: "revoke" })
    db.directive("a", suffix, d)
    assert.equal(db.match("b", "overwrite", "docs/a.md"), undefined)
  }
  assert.equal(preference("本会话允许直接覆盖 docs/a.md 吗？"), undefined)
  assert.equal(preference("刚才那个操作还是问我").recent, true)
  assert.throws(() => command(db, "a", "propose overwrite --here"))
  assert.ok(command(db, "a", "propose overwrite docs/guide.md --here"))
})

test("instruction files and service credentials retain native approval under existing rules", (t) => {
  const db = store(t)
  const root = files(t)
  const wide = db.rule("", "overwrite", "docs/*.md", "existing")
  db.change("main", wide, "active", false)
  for (const name of ["CLAUDE.md", "cLaUdE.local.md", "AGENTS.override.md", "GEMINI.md", "service-account.json"]) {
    const file = "docs/" + name
    const absolute = path.join(root, file)
    writeFileSync(absolute, "fixture")
    assert.equal(validSelector(file), false)
    assert.equal(decide(root, file, "write", { path: absolute, content: "updated" }, "modified"), undefined)
    assert.equal(db.match("main", "overwrite", file), undefined)
    observe(db, file)
  }
  // Old databases may already contain a literal rule and evidence for a now-protected name.
  db.run("INSERT INTO rules VALUES (?,?,?,?,?,?)", "old", "", "overwrite", "docs/CLAUDE.md", "active", "legacy")
  assert.throws(() => db.change("main", "old", "active", false, "docs/*.md"))
  db.change("main", "old", "revoked", false)
  assert.equal(db.learn("main"), 0)
  assert.equal(db.match("main", "overwrite", "docs/guide.md").id, wide)
})

test("write preview limits count UTF-8 bytes and add-file patches accept only added lines", () => {
  const input = (content) => capture({ tool: "write", info: { name: "write", options: { permission: "edit" } },
    input: { path: "/tmp/sample.txt", content } })
  const atLimit = "文".repeat(Math.floor(1024 * 1024 / 3)) + "a"
  assert.equal(input(atLimit).content, atLimit)
  assert.equal(input(atLimit + "a").content, undefined)
  const patch = (body) => capture({ tool: "patch", info: { name: "patch", options: { permission: "edit" } },
    input: { patchText: "*** Begin Patch\n*** Add File: guide.md\n" + body + "\n*** End Patch" } })
  assert.equal(patch("+hello\n+world").tool, "patch-add")
  assert.equal(patch("+hello\n-unexpected"), undefined)
})

function reviewFixture(db, n, generate) {
  const user = { type: "user", id: "user", text: "Update the docs" }
  db.run("INSERT INTO prompts VALUES (?,?,?)", user.id, "main", digest(user.text))
  const history = [user]
  for (let i = 0; i < n; i++) {
    observe(db, "docs/a.md", String(i))
    history.push({ type: "assistant", id: "msg-" + i })
  }
  return {
    session: { context: async () => history },
    experimental: { generate: { text: async ({ prompt }) => ({
      text: JSON.stringify(await generate(JSON.parse(prompt.split("\n").at(-1)))),
    }) } },
  }
}

test("automatic review bounds each tick and checkpoints even empty responses across restarts", async (t) => {
  const db = store(t)
  const sent = []
  const ctx = reviewFixture(db, 15, (batch) => { sent.push(batch.map((e) => e.id)); return [] })
  const run = (db, model = "local/model") => learnWithModel(ctx, db, "main", model, "both", { automatic: true })
  await run(db)
  await run(new Store(db.db))
  await run(db)
  assert.deepEqual(sent.map((batch) => batch.length), [12, 3])
  assert.equal(new Set(sent.flat()).size, 15)
  // An explicitly requested second model gets an independent checkpoint.
  await run(db, "local/other")
  assert.equal(sent[2].length, 12)
})

test("a concurrent automatic review skips reserved inputs and failed requests are retried", async (t) => {
  const db = store(t)
  let unlock, started
  const gate = new Promise((resolve) => { unlock = resolve })
  const entered = new Promise((resolve) => { started = resolve })
  let calls = 0
  const ctx = reviewFixture(db, 1, async () => {
    calls++
    if (calls === 1) { started(); await gate; throw new Error("offline") }
    return []
  })
  const run = () => learnWithModel(ctx, db, "main", "local/model", "both", { automatic: true })
  const first = run()
  await entered
  await run()
  assert.equal(calls, 1)
  unlock()
  await assert.rejects(first, /offline/)
  await run()
  await run()
  assert.equal(calls, 2)
})

test("learning counts eligible evidence and distinct rules across model batches", async (t) => {
  const db = store(t)
  const ctx = reviewFixture(db, 13, (batch) => [
    { selector: "docs/a.md", inference: "inferred", evidence: [batch[0].id] },
  ])
  const result = await learnWithModel(ctx, db, "main", "local/model", "both")
  assert.match(result, /13 条证据，涉及 1 条/)
  assert.equal(db.reviews(db.list("main")[0].id).length, 2)
  observe(db, "docs/a.md", "reject", "reject")
  assert.equal(db.learn("main"), 0)
})

test("deleted-session cleanup preserves rules and linked audit history and isolates other sessions", (t) => {
  const db = store(t)
  const keep = observe(db, "docs/a.md", "first")
  const unused = observe(db, "docs/b.md", "second")
  const other = observe(db, "docs/c.md", "third", "once", "still-open")
  const rule = db.rule("", "overwrite", "docs/a.md", "manual")
  db.link(rule, keep)
  db.run("INSERT INTO reviews VALUES (?,?,?,?,?)", rule, keep, "user-1", "inferred", "local/model")
  db.run("INSERT INTO prompts VALUES (?,?,?)", "user-1", "main", "keep")
  db.run("INSERT INTO prompts VALUES (?,?,?)", "user-2", "main", "unused")
  db.turn("main", 99)
  db.pruneDeletedSession("main")
  db.pruneDeletedSession("main")
  assert.equal(db.get("SELECT id FROM evidence WHERE id=?", unused), undefined)
  assert.ok(db.get("SELECT id FROM evidence WHERE id=?", other))
  assert.equal(db.all("SELECT * FROM turns").length, 0)
  assert.equal(db.all("SELECT * FROM prompts").length, 1)
  const details = JSON.parse(command(db, "still-open", "show " + rule))
  assert.equal(details.evidence[0].id, keep)
  assert.equal(details.reviews[0].query, "user-1")
})
