// Requires Python with the uploaded taskauth-pdp package installed or on PYTHONPATH.
import test from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { createHmac, randomUUID } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { TaskAuth } from "../src/taskauth.js"
import { command } from "../src/commands.js"
import { DatabaseSync } from "node:sqlite"
import { digest, Store } from "../src/store.js"

async function service(t) {
  const dir = mkdtempSync(join(tmpdir(), "approval-taskauth-"))
  const app = fileURLToPath(new URL("../service/serve.py", import.meta.url))
  const child = spawn(process.env.PYTHON || "python3", ["-B", app, "--port", "0"], {
    env: { ...process.env, XDG_CONFIG_HOME: dir, XDG_STATE_HOME: dir }, stdio: ["ignore", "pipe", "inherit"],
  })
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) {
      const done = once(child, "exit")
      child.kill("SIGINT")
      await done
    }
    rmSync(dir, { recursive: true, force: true })
  })
  const [output] = await Promise.race([once(child.stdout, "data"), once(child, "exit").then(() => {
    throw new Error("TaskAuth failed to start. Check PYTHONPATH and cryptography.")
  })])
  const port = Number(output.toString().trim().split(":").at(-1))
  const root = join(dir, "opencode-personalized-approval")
  const keyPath = join(root, "taskauth.key")
  const client = (work = "/demo") => new TaskAuth({ project: { id: "p" } }, work, { port, keyPath })
  return { root, client, port, keyPath }
}

test("PDP and PAP share current state across clients, without merging scopes or reactivating rules", async (t) => {
  const { root, client } = await service(t)
  const a = client(), b = client()
  const main = "main"
  const guide = { file: "docs/guide.md", operation: "overwrite", session: main, message: "m", call: "c" }
  assert.match(await command(a, main, "status"), /TaskAuth PDP\/PAP 已连接/)
  for (const file of ["docs/guide.md", "docs/setup.md"]) {
    await a.request(main, "evidence", { ...guide, file, call: file, origin: "once", reference: file })
  }
  await command(a, main, "learn")
  const rules = await b.request(main, "rules/list")
  assert.equal(rules.length, 3)
  const wide = rules.find(r => r.selector === "docs/*.md")
  assert.equal(wide.status, "candidate")
  assert.equal(await b.authorize(guide, "write"), false)
  await command(a, main, "activate " + wide.id)
  assert.equal(await b.authorize(guide, "write"), true)
  assert.equal(await client("/different").authorize(guide, "write"), false)
  await command(b, main, "revoke " + wide.id + " --here --selector docs/guide.md")
  assert.equal(await a.authorize({ ...guide, file: "docs/Guide.md" }, "write"), false)
  assert.equal(await a.authorize({ ...guide, file: "docs/setup.md", call: "second-file" }, "write"), true)
  assert.equal(await a.authorize({ ...guide, session: "fork" }, "write"), true)
  const exception = (await a.request(main, "rules/list")).find(r => r.status === "revoked")
  await assert.rejects(command(a, "fork", "activate " + exception.id), /当前工作区/)
  await command(a, main, "activate " + exception.id)
  assert.equal(await b.authorize({ ...guide, message: "last", call: "after" }, "write"), true)
  await a.request(main, "prompt", { message: "correction", fingerprint: digest("correction"),
    directive: { here: true, recent: true, intent: "revoke" } })
  await command(b, main, "learn")
  assert.equal(await b.authorize(guide, "write"), false)
  const detail = JSON.parse(await command(a, main, "show " + wide.id))
  assert.deepEqual(detail.evidence.map(e => e.origin), ["once", "once"])
  await assert.rejects(b.authorize(guide, "edit"), /unsupported tool/)
  await assert.rejects(b.authorize({ ...guide, file: "../guide.md" }, "write"), /无效/)
  await assert.rejects(b.authorize({ ...guide, operation: "append" }, "write"), /unsupported tool/)
  await assert.rejects(b.request(main, "decide", guide), /unknown PAP/)
  const audit = readFileSync(join(root, "taskauth-audit.jsonl"), "utf8").trim().split("\n").map(JSON.parse)
  assert.ok(audit.some(r => r.matched_rule_id === wide.id))
  assert.ok(audit.some(r => r.veto_rule_id === exception.id))
  assert.ok(audit.every(r => r.purpose === "approval:skip" && r.request.context.scenario === "opencode"))
})

test("PAP rejects missing, modified or replayed requests and leaves the rule list unchanged", async (t) => {
  const { client, port, keyPath } = await service(t)
  const db = client()
  const path = "/v1/approval/rules/propose"
  const url = "http://127.0.0.1:" + port + path
  const body = JSON.stringify({ workspace: db.workspace, session: "s",
    data: { operation: "edit", selector: "docs/a.md", here: false } })
  const ts = String(Date.now()), nonce = randomUUID()
  const signature = createHmac("sha256", readFileSync(keyPath))
    .update(["POST", path, ts, nonce, body].join("\n")).digest("hex")
  const headers = { "x-approval-time": ts, "x-approval-nonce": nonce, "x-approval-signature": signature }
  const send = async (body, headers) => (await fetch(url, { method: "POST", body, headers })).status
  assert.equal(await send(body, {}), 401)
  assert.equal(await send(body.replace("a.md", "b.md"), headers), 401)
  assert.equal(await send(body, headers), 200)
  assert.equal(await send(body, headers), 401)
  assert.deepEqual((await db.request("s", "rules/list")).map(r => r.selector), ["docs/a.md"])
})

test("service reopens an existing workspace with its evidence, veto and active rules intact", async (t) => {
  const { root, client } = await service(t)
  const db = client()
  const previous = new Store(new DatabaseSync(join(root, db.workspace + ".sqlite")))
  const record = { session: "old", file: "docs/说明.md", message: "before", call: "w", operation: "overwrite" }
  previous.observe(record, "once", "ref")
  previous.learn("old")
  const rule = previous.list("old")[0].id
  previous.change("old", rule, "active", false)
  previous.change("old", rule, "revoked", true)
  previous.db.close()
  assert.equal(await db.authorize(record, "write"), false)
  assert.equal(await db.authorize({ ...record, session: "new" }, "write"), true)
  assert.equal((await db.request("new", "rules/show", { id: rule })).evidence[0].reference, "ref")
  await command(db, "new", "revoke " + rule)
  assert.equal(await db.authorize({ ...record, session: "new" }, "write"), false)
})
