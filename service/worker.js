// Private, line-delimited pipe to the Python PDP/PAP. No network listener.
// Use the same selector checks, transactions, database format and migrations as standalone mode.
import { createInterface } from "node:readline"
import { openWorkspace } from "../src/store.js"
import { checkRecord, manage } from "../src/policy.js"

process.umask(0o077)
const stores = new Map()

async function handle({ workspace, session, method, data }) {
  let store = stores.get(workspace)
  if (!store) {
    if (stores.size >= 16) {
      const first = stores.keys().next().value
      stores.get(first).db.close()
      stores.delete(first)
    }
    store = await openWorkspace(workspace)
    stores.set(workspace, store)
  }
  if (method === "decide") {
    const record = { ...data, session }
    checkRecord(record)
    return store.decide(record)
  }
  return manage(store, session, method, data)
}

await import("node:sqlite")
process.stdout.write("ready\n")
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  try {
    const result = await handle(JSON.parse(line))
    process.stdout.write(JSON.stringify({ result: result ?? null }) + "\n")
  } catch (error) {
    process.stdout.write(JSON.stringify({ error: error.message }) + "\n")
  }
}
for (const store of stores.values()) store.db.close()
