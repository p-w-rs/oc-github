// oc-github in the OpenCode TUI: /github opens what Settings > GitHub shows in OpenCode Desktop:
// accounts, browser sign-in (a code to type on github.com) or a token in a masked field,
// organization single sign-on, permissions, what agents are waiting for, export and import.
import { accountItems, accountSummary, define, newAccountItem, openLink, submenu, type Admin } from "./tui-admin.js"
import { GitHubRpc, inherited, type StateView } from "./rpc.js"

const LABELS: Record<string, string> = {
  read: "read", push: "push", "push-default-branch": "push to default", "force-push": "force-push", "delete-branch": "delete branch",
  pr: "open/edit PRs", "pr-merge": "merge PRs", review: "review", issues: "issues", releases: "releases", actions: "actions", packages: "packages", gists: "gists",
  "repo-create": "create repo", "repo-delete": "delete repo", "repo-settings": "repo settings", secrets: "secrets",
  "org-admin": "org admin", "account-settings": "account settings", "api-other": "other API writes", manage: "edit account", remove: "remove account",
}

export default define<StateView>({
  id: "oc-github.tui",
  title: "GitHub",
  slash: "github",
  description: "GitHub accounts for git and gh: sign-in, tokens, permissions",
  rpc: GitHubRpc,
  bundle: true,
  requests: state => state.requests.map(request => ({
    id: request.id,
    title: `Agent asks for: ${request.label}`,
    ...(request.purpose && { description: request.purpose }),
    run: async (a: Admin) => {
      const token = await a.secret(`Token for ${request.entity}`, "A personal access token (fine-grained or classic). Stored encrypted; the agent only learns that it is set.")
      if (token) await a.try("setToken", { id: request.entity, token }, "Token saved")
      else if (await a.confirm("Dismiss", `Dismiss the agent's request for ${request.label}?`, "Dismiss")) await a.try("dismissRequest", { id: request.id })
    },
  })),
  menu: state => [
    ...state.accounts.map(account => submenu(
      account.id,
      accountSummary(account, account.host !== "github.com" && account.host, `git over ${account.transport}`, account.orgs.length ? `orgs ${account.orgs.map(org => org.login).join(", ")}` : undefined),
      "Accounts",
      () => [
        ...account.orgs.filter(org => org.sso === "authorize" && org.authorizeUrl).map(org => ({
          title: `Authorize single sign-on for ${org.login}`, description: "opens GitHub; then Check again",
          run: () => { openLink(org.authorizeUrl!) },
        })),
        ...accountItems(account, {
          signIn: account.auth === "browser",
          ...(account.auth === "token" && { credential: { method: "setToken", field: "token", title: "a token", description: "a personal access token (fine-grained or classic)" } }),
          permissions: { groups: { ...state.groups, ...(state.groups.Account ? {} : { Account: ["manage", "remove"] }) }, labels: LABELS },
          inherited,
        }),
      ],
    )),
    newAccountItem({ transport: "git transport (https or ssh)", auth: "sign-in (browser or token)", host: "host (empty: github.com)" }),
    {
      title: `${state.autoPick ? "☑" : "☐"} Pick the account from the repository`, category: "Settings",
      description: "git and gh use the account whose orgs own the repo",
      run: (a: Admin) => a.try("setAutoPick", { autoPick: !state.autoPick }, state.autoPick ? "Automatic choice off" : "Automatic choice on"),
    },
  ],
})
