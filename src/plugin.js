import { realpathSync } from "node:fs"
import { TaskAuth } from "./taskauth.js"
import { request } from "./policy.js"
import { bind, capture } from "./paths.js"
import { command, preference } from "./commands.js"
import { learnWithModel, modelOptions } from "./model-learning.js"
import { digest, openStore } from "./store.js"

const key = (session, message, call) => JSON.stringify([session, message, call])

// An event consumer can lag behind a completed tool. Keep a small correlation
// window. Missing or ambiguous records always fall back to the host.
function remember(map, id, value) {
  if (map.size >= 4096 && !map.has(id)) map.delete(map.keys().next().value)
  map.set(id, value)
}

export default {
  id: "personalized-approval",
  async setup(ctx) {
    const { directory, project, workspaceID } = ctx.location
    let db, root
    if (!workspaceID) {
      try {
        root = realpathSync.native(directory)
        const backend = process.env.PERSONALIZED_APPROVAL_BACKEND ?? ctx.options?.backend ?? "taskauth"
        if (!["local", "taskauth"].includes(backend)) throw new Error("未知审批后端")
        db = backend === "taskauth" ? new TaskAuth(ctx.location, root) : await openStore(ctx.location, root)
      } catch (error) {
        console.error("[personalized-approval] 无法打开审批库", error.message)
      }
    }
    const calls = new Map(),
      evaluated = new Map(),
      pending = new Map()
    const controller = new AbortController()
    const interval =
      Number.isSafeInteger(ctx.options?.learnEvery) && ctx.options.learnEvery > 0 ? ctx.options.learnEvery : 0

    async function eligible(sessionID) {
      if (!db || !sessionID) return false
      const session = await ctx.session.get({ sessionID })
      return (
        session?.id === sessionID &&
        !session.parentID &&
        !session.location?.workspaceID &&
        session.location?.directory === directory &&
        session.projectID === project.id
      )
    }

    if (db) {
      await ctx.tool.transform((editor) => {
        const hint = "For personalized approval of a known local file, use its absolute path."
        for (const tool of ["write", "edit", "patch"]) {
          editor.update(tool, (info) => {
            info.description += "\n\n" + hint
            const mode = info.options?.codemode
            if (typeof mode?.description === "string") mode.description += "\n\n" + hint
          })
        }
      })
    }

    await ctx.tool.hook("execute.before", (e) => {
      if (!db || !e.messageID || !e.id) return
      const call = capture(e)
      const id = key(e.sessionID, e.messageID, e.id)
      calls.delete(id)
      if (call) remember(calls, id, { call, agent: e.agent })
    })

    await ctx.permission.hook("evaluate", async (e) => {
      if (!db || !["allow", "ask"].includes(e.effect) || e.message || e.source?.type !== "tool") return
      const { messageID, id } = e.source
      const k = key(e.sessionID, messageID, id)
      const entry = calls.get(k)
      if (!entry || entry.agent !== e.agent) return
      try {
        if (!(await eligible(e.sessionID))) return
        const action = bind(directory, root, entry.call, e)
        // The native write may run a formatter after the preview. The v2.4.5
        // hook cannot attest that an append will preserve the original bytes.
        if (!action || action.operation === "append") return
        const record = { ...action, session: e.sessionID, message: messageID, call: id }
        remember(evaluated, k, record)
        // Rule lookup and the audit entry commit together with respect to a
        // concurrent revocation from another OpenCode process.
        if (e.effect === "ask") {
          const tool = entry.call.tool.startsWith("patch-") ? "patch" : entry.call.tool
          if (!(await db.authorize(record, tool))) return
          // An RPC may have yielded while the session, path or preview changed.
          if (db instanceof TaskAuth && !(await eligible(e.sessionID))) return
          if (calls.get(k) !== entry || entry.agent !== e.agent || e.sessionID !== record.session ||
              e.source?.messageID !== messageID || e.source?.id !== id || e.source?.type !== "tool" || e.message) return
          const current = bind(directory, root, entry.call, e)
          if (e.effect === "ask" && current?.operation === action.operation && current.file === action.file)
            e.effect = "allow"
        } else if (e.effect === "allow") {
          entry.native = record
        }
      } catch (err) {
        console.error("[personalized-approval] 沿用原生审批", err.message)
      }
    })

    await ctx.tool.hook("execute.after", async (e) => {
      const k = key(e.sessionID, e.messageID, e.id)
      const entry = calls.get(k)
      calls.delete(k)
      if (entry?.native && e.status === "completed") {
        try {
          await request(db, entry.native.session, "evidence", { ...entry.native, origin: "native" })
        } catch (err) {
          console.error("[personalized-approval]", err.message)
        }
      }
    })

    const pruneDeleted = ctx.options?.pruneDeletedSessions === true
    async function receive({ type, data }) {
      if (type === "session.deleted" && pruneDeleted && db && data.sessionID) {
        await request(db, data.sessionID, "prune")
        return
      }
      if (type === "permission.asked" && data.source?.type === "tool") {
        const k = key(data.sessionID, data.source.messageID, data.source.id)
        const observed = evaluated.get(k)
        if (
          observed &&
          data.action === "edit" &&
          data.resources?.length === 1 &&
          data.resources[0] === observed.file
        ) {
          remember(pending, key(data.sessionID, "", data.id), observed)
          evaluated.delete(k)
        }
      } else if (type === "permission.replied") {
        const k = key(data.sessionID, "", data.requestID)
        const observed = pending.get(k)
        pending.delete(k)
        if (observed && ["once", "always", "reject"].includes(data.reply))
          await request(db, observed.session, "evidence", { ...observed, origin: data.reply, reference: data.requestID })
      }
    }
    const events = ctx.event.subscribe({
      types: ["permission.asked", "permission.replied", ...(pruneDeleted ? ["session.deleted"] : [])],
      signal: controller.signal,
    })
    const listening = (async () => {
      for await (const event of events) {
        try {
          await receive(event)
        } catch (err) {
          console.error("[personalized-approval] 审批证据写入失败", err.message)
        }
      }
    })().catch((err) => {
      if (!controller.signal.aborted) console.error("[personalized-approval] 审批事件中断", err.message)
    })

    await ctx.session.hook("prompt", async (e) => {
      const intent = preference(e.prompt.text)
      try {
        if (!(await eligible(e.sessionID))) return
        await request(db, e.sessionID, "prompt", {
          message: e.messageID, fingerprint: digest(e.prompt.text), directive: intent,
        })
      } catch (err) {
        // An explicit retraction must not be silently ignored before the next tool.
        if (intent?.intent === "revoke") throw err
        console.error("[personalized-approval] 用户消息未收录", err.message)
      }
    })
    if (interval)
      await ctx.session.hook("experimental.idle", async (e) => {
        if (e.background.length) return
        try {
          if (!(await eligible(e.sessionID))) return
          const model = ctx.options.learnModel
          const due = await request(db, e.sessionID, "turn", { interval, local: !model })
          if (due && model) await learnWithModel(ctx, db, e.sessionID, model, "both", { automatic: true })
        } catch (err) {
          console.error("[personalized-approval] 本轮自动学习未完成", err.message)
        }
      })
    await ctx.command.transform((editor) =>
      editor.add({
        name: "approval",
        description: "学习、查看、启用或撤销个性化审批规则",
        async execute({ sessionID, prompt }) {
          const input = prompt.text.trim()
          if (input && input !== "help" && !(await eligible(sessionID)))
            throw new Error("此命令需要本地主会话与可用的审批库，且会话项目和启动目录必须匹配")
          const options = modelOptions(prompt.text)
          const text = options
            ? await learnWithModel(ctx, db, sessionID, options.model, options.anchors)
            : await command(db, sessionID, prompt.text)
          // OpenCode displays description, but serializes text into model requests.
          await ctx.session.synthetic({ sessionID, text: "已执行审批管理命令。", description: text, resume: false })
        },
      }),
    )
    return async () => {
      controller.abort()
      await listening
      db?.db?.close()
    }
  },
}
