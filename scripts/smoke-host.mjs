// End-to-end check against a real OpenCode CLI (pinned) in an isolated home, a scripted local model (not a real LLM)
// and a fake GitHub (device flow, API, git over HTTPS). Verifies: tools load, the account/org inventory reaches the
// model, a native `git clone` + `git push` get the account's login only for those commands, a plain command gets
// nothing, the token never reaches the model. --snapshot loads a verified installed snapshot instead of the checkout.
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { access, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { startFakeGitHub } from "../plugin/testgithub.ts"

const OPENCODE_VERSION = "2.4.5"
const TOKEN = "gho_smokeTokenValue_0123456789abcdef"
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const cliPackage = `@opencode/cli-${process.platform}-${process.arch}`
const binary = path.join(root, ".local", `host-${OPENCODE_VERSION}`, "node_modules", cliPackage, "bin", "opencode")
export async function ensureCli() {
  try { await access(binary); return binary } catch {}
  console.log(`Installing ${cliPackage}@${OPENCODE_VERSION} into .local/host-${OPENCODE_VERSION} ...`)
  await mkdir(path.join(root, ".local", `host-${OPENCODE_VERSION}`), { recursive: true })
  const result = spawnSync("npm", ["install", "--no-save", "--no-package-lock", "--ignore-scripts", "--prefix", path.join(root, ".local", `host-${OPENCODE_VERSION}`), "--cache", path.join(root, ".local", "npm-cache"), `${cliPackage}@${OPENCODE_VERSION}`], { stdio: "inherit" })
  if (result.status !== 0) throw new Error(`Could not install ${cliPackage}@${OPENCODE_VERSION}`)
  return binary
}
if (process.argv.includes("--install-cli")) { console.log(`OPENCODE_CLI=${await ensureCli()}`); process.exit(0) }
await ensureCli()

const base = await mkdtemp(path.join(await realpath(os.tmpdir()), "oc-github-smoke-"))
const home = path.join(base, "home"), workspace = path.join(base, "workspace")
await mkdir(workspace, { recursive: true }); await mkdir(path.join(home, "config", "opencode"), { recursive: true })
const github = await startFakeGitHub({ login: "jdoe", token: TOKEN, orgs: ["acme"] })
await github.createRepo("acme", "app")

let pluginPath = root
if (process.argv.includes("--snapshot")) {
  process.env.XDG_DATA_HOME = path.join(home, "data")
  const { deploy, verifyRelease } = await import("./install.mjs")
  pluginPath = await deploy()
  await verifyRelease(pluginPath)
  console.log(`Using snapshot ${pluginPath}`)
}
// The plugin's own git, gh and git-lfs, from the loaded copy's tools/ (what the installer does), shared with the tests.
const { ToolEnv } = await import("oc-secure-kit")
const toolsDir = path.join(root, ".local", "test-tools")
const ownTools = new ToolEnv({ plugin: "oc-github", manifestDir: path.join(pluginPath, "tools"), dir: toolsDir })
await ownTools.ensure(line => console.log(line))
const ownGit = path.join(await ownTools.root(), "shims", "git")

const calls = [
  { name: "github_account_upsert", input: { id: "work", host: github.host, label: "Work account" } },
  { name: "github_signin", input: { id: "work", wait: 30 } },
  { name: "shell", input: { description: "Clone and push", command: `command -v git && git clone -q ${github.web}/acme/app.git app && cd app && git commit -q --allow-empty -m smoke && git push -q origin HEAD:smoke && git log -1 --format='%an <%ae>' && echo PUSH_OK` } },
  { name: "shell", input: { description: "Plain command", command: "env | grep -cE '^(GIT_CONFIG_GLOBAL|GH_TOKEN|GH_ENTERPRISE_TOKEN)=' || true" } },
]
const toolResults = []
const descriptions = []
let modelRequests = 0
const server = createServer(async (req, res) => {
  const chunks = []
  for await (const part of req) chunks.push(part)
  let body
  try { body = JSON.parse(Buffer.concat(chunks).toString()) } catch { res.writeHead(400); res.end(); return }
  const main = Array.isArray(body.tools) && body.tools.some(tool => tool.function?.name === "github_list")
  if (main) {
    modelRequests++
    descriptions.push(body.tools.find(tool => tool.function?.name === "github_list").function.description)
    toolResults.length = 0
    for (const message of body.messages ?? []) if (message.role === "tool") toolResults.push(typeof message.content === "string" ? message.content : JSON.stringify(message.content))
  }
  const call = main ? calls.shift() : undefined
  // The user approves the browser sign-in while github_signin waits.
  if (call?.name === "github_signin") setTimeout(() => github.approve(), 1500)
  if (!body.stream) {
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ id: "x", object: "chat.completion", model: "probe", choices: [{ index: 0, message: { role: "assistant", content: "Smoke" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }))
    return
  }
  const chunk = (delta, finish_reason = null) => ({ id: `c${modelRequests}`, object: "chat.completion.chunk", created: 0, model: "probe", choices: [{ index: 0, delta, finish_reason }] })
  const events = call
    ? [chunk({ role: "assistant", tool_calls: [{ index: 0, id: `call-${modelRequests}`, type: "function", function: { name: call.name, arguments: JSON.stringify(call.input) } }] }), chunk({}, "tool_calls")]
    : [chunk({ role: "assistant", content: main ? "OC_GITHUB_SMOKE_COMPLETE" : "Smoke" }), chunk({}, "stop")]
  res.writeHead(200, { "content-type": "text/event-stream" })
  res.end(events.map(value => `data: ${JSON.stringify(value)}\n\n`).join("") + "data: [DONE]\n\n")
})
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
await writeFile(path.join(home, "config", "opencode", "opencode.json"), JSON.stringify({
  $schema: "https://opencode.ai/config.json", model: "probe/probe",
  plugins: [{ package: pluginPath, options: { endpoints: { [github.host]: { web: github.web, api: github.api } }, toolsDirectory: toolsDir } }],
  providers: { probe: {
    package: "@opencode/ai/providers/openai-compatible",
    settings: { baseURL: `http://127.0.0.1:${server.address().port}/v1`, apiKey: "synthetic-not-a-secret" },
    models: { probe: { limit: { context: 32000, output: 1024 }, capabilities: { tools: true, input: ["text"], output: ["text"] } } },
  } },
}))
const env = {
  HOME: home, TMPDIR: home, PATH: [path.join(root, ".pixi/envs/default/bin"), "/usr/bin", "/bin"].join(":"),
  XDG_CONFIG_HOME: path.join(home, "config"), XDG_DATA_HOME: path.join(home, "data"), XDG_CACHE_HOME: path.join(home, "cache"), XDG_STATE_HOME: path.join(home, "state"),
  OPENCODE_DISABLE_CLAUDE_CODE: "true",
}
let stdout = "", stderr = ""
const child = spawn(binary, ["run", "--standalone", "--auto", "--format", "json", "--model", "probe/probe", "oc-github smoke"], { cwd: workspace, env, detached: true, stdio: ["ignore", "pipe", "pipe"] })
child.stdout.on("data", data => { stdout += data }); child.stderr.on("data", data => { stderr += data })
const timer = setTimeout(() => { try { process.kill(-child.pid, "SIGKILL") } catch {} }, 150_000)
const code = await new Promise((resolve, reject) => { child.on("error", reject); child.on("close", resolve) })
clearTimeout(timer); server.close(); await github.stop()

const logs = path.join(root, ".local", "smoke-host.log")
await mkdir(path.dirname(logs), { recursive: true })
await writeFile(logs, `${stdout}\n----- stderr -----\n${stderr}`, { mode: 0o600 })
try {
  assert.equal(code, 0, `opencode exited ${code}; see ${logs}`)
  assert.equal(calls.length, 0, "every scripted call was made")
  assert.ok(stdout.includes("OC_GITHUB_SMOKE_COMPLETE"), "run completed")
  assert.doesNotMatch(stderr, /\[oc-github\] (disabled|could not|tool reload failed)/, "no plugin warnings")
  assert.match(descriptions[0], /No GitHub accounts are configured yet/)
  assert.match(descriptions.at(-1), /work: login jdoe on 127\.0\.0\.1:\d+, git over https \(Work account\) → orgs: acme/, "inventory refreshed live")
  const all = toolResults.join("\n")
  assert.ok(!all.includes(TOKEN), "the token never reaches the model")
  assert.match(all, /"signedInAs": "jdoe"/)
  assert.match(all, /PUSH_OK/, "native git clone + push with the account's login")
  assert.ok(all.includes(ownGit), `the command ran the plugin's own git (${ownGit}), not the system's`)
  assert.match(all, /Test User <4242\+jdoe@users\.noreply/, "account commit identity")
  assert.match(toolResults.at(-1), /^0\b|"0\\n|\b0\n/, "a plain command gets nothing")
  if (pluginPath !== root) await (await import("./install.mjs")).verifyRelease(pluginPath)
  console.log(`oc-github host smoke passed${pluginPath !== root ? " from a snapshot" : ""} (OpenCode ${OPENCODE_VERSION}, ${process.platform}-${process.arch}, ${modelRequests} model requests).`)
  await rm(base, { recursive: true, force: true })
} catch (error) {
  console.error(`Smoke failed. Scratch home kept at ${base}; logs at ${logs}`)
  throw error
}
