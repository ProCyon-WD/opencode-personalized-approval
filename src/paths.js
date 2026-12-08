import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs"
import path from "node:path"

const operations = new Set(["create", "overwrite", "edit", "append"])
const literal = /^[\p{L}\p{N}_-][\p{L}\p{N} _.\-]*$/u
const sensitive =
  /(?:^(?:credentials?|aws[_-]?credentials|cookies?|login\.keychain|keychain(?:-db)?|bank[_-]?account|credit[_-]?card|card[_-]?number|payment[_-]?method|crypto[_-]?wallet|wallet\.dat|secrets?|private[-_]?keys?|tokens?|passwords?|passwd|shadow|keychains?|keyrings?|id_(?:rsa|dsa|ecdsa|ed25519)|authorized_keys|opencode\.jsonc?|AGENTS(?:\.override)?\.md|CLAUDE(?:\.local)?\.md|GEMINI\.md|service[-_]account\.json)(?:[._-]|$)|(?:^|[._-])(?:secrets?|credentials?|passwords?|tokens?|api[_-]?keys?|access[_-]?keys?)(?:[._-]|$)|\.(?:env|pem|p12|pfx|jks|keystore|kdbx|key)$)/i
const reserved = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i
const parts = (s) => s.replaceAll("\\", "/").split("/")
export const folded = (s) => s.normalize("NFKC").toUpperCase().toLowerCase()
export const isOperation = (s) => operations.has(s)

function safeComponent(s) {
  return (
    literal.test(s) && !s.endsWith(".") && !s.endsWith(" ") && !reserved.test(s) && !sensitive.test(folded(s))
  )
}
function sensitiveAncestor(value) {
  return parts(value).some((p) => p.startsWith(".") || sensitive.test(folded(p)))
}
export function validSelector(value) {
  if (typeof value !== "string" || value.length > 1024) return false
  const p = value.split("/")
  const leaf = p.pop()
  return (
    p.every(safeComponent) &&
    (safeComponent(leaf) || (/^\*\.[a-zA-Z0-9_-]{1,20}$/.test(leaf) && safeComponent("file" + leaf.slice(1))))
  )
}
export function matches(selector, file, veto = false) {
  if (veto) {
    selector = folded(selector)
    file = folded(file)
  }
  if (!selector.includes("*")) return selector === file
  const star = selector.indexOf("*")
  const tail = file.slice(star)
  return (
    file.startsWith(selector.slice(0, star)) &&
    !tail.includes("/") &&
    tail.length > selector.length - star - 1 &&
    tail.endsWith(selector.slice(star + 1))
  )
}
export function family(file) {
  const ext = path.posix.extname(file)
  const candidate = path.posix.join(path.posix.dirname(file), "*" + ext)
  return ext && validSelector(candidate) ? candidate : null
}

// Keep only the portion of the invocation needed to identify an operation.
export function capture(event) {
  const { tool, info, input } = event
  if (info?.name !== tool || info.options?.permission !== "edit" || !input) return
  if (tool === "write" && typeof input.content === "string" && input.content.trim())
    return {
      tool,
      path: input.path,
      content: Buffer.byteLength(input.content, "utf8") <= 1024 * 1024 ? input.content : undefined,
    }
  if (
    tool === "edit" &&
    typeof input.oldString === "string" &&
    input.oldString.length &&
    typeof input.newString === "string" &&
    input.newString.trim()
  )
    return { tool, path: input.path }
  if (tool !== "patch" || typeof input.patchText !== "string") return
  const lines = input.patchText.trimEnd().split(/\r?\n/)
  if (lines[0] !== "*** Begin Patch" || lines.at(-1) !== "*** End Patch") return
  const header = /^\*\*\* (Add|Update) File: (.+)$/.exec(lines[1])
  if (!header) return
  const body = lines.slice(2, -1)
  if (body.some((line) => line.startsWith("*** "))) return
  if (header[1] === "Add" && body.some((line) => !line.startsWith("+"))) return
  if (!body.some((line) => line.startsWith("+") && line.slice(1).trim())) return
  return { tool: header[1] === "Add" ? "patch-add" : "patch-update", path: header[2] }
}

// A native write has an append effect only when its new UTF-8 bytes keep the
// whole nonempty original and the host preview adds lines without deletions.
function appendsOnly(target, stat, content, preview) {
  if (
    typeof content !== "string" ||
    !stat.size ||
    stat.size >= 1024 * 1024 ||
    preview.deletions !== 0 ||
    !(preview.additions > 0)
  )
    return false
  const next = Buffer.from(content)
  if (next.length <= stat.size) return false
  const fd = openSync(target, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0))
  try {
    const actual = fstatSync(fd)
    if (
      !actual.isFile() ||
      actual.dev !== stat.dev ||
      actual.ino !== stat.ino ||
      actual.nlink !== 1 ||
      actual.size !== stat.size
    )
      return false
    return readFileSync(fd).equals(next.subarray(0, stat.size))
  } finally {
    closeSync(fd)
  }
}

export function bind(location, root, call, event) {
  if (
    !call ||
    event.action !== "edit" ||
    event.resources?.length !== 1 ||
    event.metadata?.files?.length !== 1 ||
    typeof call.path !== "string"
  )
    return
  const resource = event.resources[0]
  const preview = event.metadata.files[0]
  if (
    !validSelector(resource) ||
    resource.includes("*") ||
    preview?.file !== resource ||
    !["added", "modified"].includes(preview.status)
  )
    return
  // OpenCode 2.4.5 reports resource names relative to the tool's active cwd.
  // The permission hook has no environment or cwd. An absolute tool input and
  // the matching plain local resource independently identify the same target.
  const raw = call.path
  if (!path.isAbsolute(raw) || (process.platform === "win32" && path.parse(raw).root.length <= 1)) return
  if (raw.includes("\0") || parts(raw).includes("..") || (process.platform !== "win32" && raw.includes("\\")))
    return
  try {
    if (realpathSync.native(location) !== root || sensitiveAncestor(location) || sensitiveAncestor(root))
      return
    const target = path.resolve(location, raw)
    if (path.relative(location, target).split(path.sep).join("/") !== resource) return
    let physical = root
    const names = resource.split("/")
    for (const name of names.slice(0, -1)) {
      physical = path.join(physical, name)
      if (!lstatSync(physical).isDirectory()) return
    }
    physical = path.join(physical, names.at(-1))
    let stat
    try {
      stat = lstatSync(physical)
    } catch (err) {
      if (err.code !== "ENOENT") throw err
    }
    if (stat && (!stat.isFile() || stat.nlink !== 1)) return
    if (Boolean(stat) !== (preview.status === "modified")) return
    if (call.tool === "write" && stat && appendsOnly(physical, stat, call.content, preview))
      return { operation: "append", file: resource }
    const operation =
      call.tool === "write"
        ? stat
          ? "overwrite"
          : "create"
        : call.tool === "patch-add"
          ? !stat && "create"
          : stat && "edit"
    if (operation) return { operation, file: resource }
  } catch {
    /* Missing parents and inaccessible locations use the host decision. */
  }
}
