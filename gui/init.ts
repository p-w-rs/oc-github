// oc-github in OpenCode Desktop: the GitHub tab of Settings › Accounts (the page itself is shared; see accounts.ts).
import plugin from "@opencode/plugin"
import { setupAccounts } from "./accounts"

export default plugin.defineWindow(ctx => {
  setupAccounts(ctx, { service: "github", rpcId: "oc-github.admin", title: "GitHub", icon: "github" })
})
