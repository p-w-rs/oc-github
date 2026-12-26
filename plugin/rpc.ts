import type { Rpc } from "@opencode/plugin/rpc"

// Shared by the server plugin and the GUI. Plain data (type-only import), so the server needs no OpenCode packages.
const output = {} as const
/** A handler that throws answers with its message (shown to the user), not the server's generic "RPC call failed". */
const errors = { failed: { type: "object" } } as const
const object = (properties: Record<string, unknown>, required: string[] = []) =>
  ({ type: "object", properties, required, additionalProperties: false }) as const
const sessionID = { type: "string", minLength: 1, maxLength: 200 }
const id = { type: "string", minLength: 1, maxLength: 64 }

export const GitHubRpc = {
  id: "oc-github.admin",
  methods: {
    state: { input: object({ sessionID }), output, errors },
    setCells: {
      input: object({
        expectedRevision: { type: "integer", minimum: 0 }, sessionID,
        changes: {
          type: "array", maxItems: 200,
          items: object({ entity: { type: "string" }, capability: { type: "string" }, effect: { enum: ["allow", "ask", "deny", null] }, agent: { type: "string" }, session: { type: "boolean" } }, ["entity", "capability", "effect"]),
        },
      }, ["changes"]),
      output, errors,
    },
    createAccount: { input: object({ id, transport: { enum: ["https", "ssh", "none"] }, auth: { enum: ["browser", "token", "none"] }, host: { type: "string" } }, ["id"]), output, errors },
    removeAccount: { input: object({ id }, ["id"]), output, errors },
    signIn: { input: object({ id }, ["id"]), output, errors },
    cancelSignIn: { input: object({ id }, ["id"]), output, errors },
    refresh: { input: object({ id }, ["id"]), output, errors },
    setToken: { input: object({ id, token: { type: "string", minLength: 1, maxLength: 65536 } }, ["id", "token"]), output, errors },
    signOut: { input: object({ id }, ["id"]), output, errors },
    dismissRequest: { input: object({ id: { type: "string" } }, ["id"]), output, errors },
    setAutoPick: { input: object({ autoPick: { type: "boolean" } }, ["autoPick"]), output, errors },
    exportBundle: { input: object({ passphrase: { type: "string" }, save: { type: "boolean" } }, ["passphrase"]), output, errors },
    previewImport: { input: object({ content: { type: "string", maxLength: 67108864 }, path: { type: "string", minLength: 1, maxLength: 4000 }, passphrase: { type: "string" } }, ["passphrase"]), output, errors },
    applyImport: { input: object({ content: { type: "string", maxLength: 67108864 }, path: { type: "string", minLength: 1, maxLength: 4000 }, passphrase: { type: "string" }, mode: { enum: ["merge", "replace"] } }, ["passphrase", "mode"]), output, errors },
  },
  events: {},
} as const satisfies Rpc.PortableDefinition

export type Effect = "allow" | "ask" | "deny"

export interface OrgView { readonly login: string; readonly sso: "ok" | "authorize" | "none"; readonly authorizeUrl?: string; readonly role?: string }
export interface AccountView {
  readonly id: string
  readonly label?: string
  readonly host: string
  readonly transport: string
  readonly auth: string
  readonly login?: string
  readonly scopes?: readonly string[]
  readonly error?: string
  readonly checkedAt?: string
  readonly secrets: Record<string, "set" | "unset">
  readonly orgs: readonly OrgView[]
  /** Owners with their own permission cells that GitHub did not report as orgs (extra owners, left orgs). */
  readonly extraScopes: readonly string[]
  readonly owners: readonly string[]
  readonly signIn?: { readonly userCode: string; readonly verificationUri: string; readonly expiresAt: number; readonly status: string; readonly error?: string }
}

/** Everything the GUI shows. Never contains tokens or keys. */
export interface StateView {
  readonly revision: number
  readonly fingerprint: string
  readonly autoPick: boolean
  readonly accounts: readonly AccountView[]
  readonly agents: readonly { id: string; name: string; mode: string }[]
  readonly capabilities: readonly string[]
  /** Capabilities grouped for the table's column picker. */
  readonly groups: Readonly<Record<string, readonly string[]>>
  readonly defaults: Record<string, Effect>
  readonly cells: Record<string, Record<string, Record<string, Effect>>>
  readonly session?: { readonly root: string; readonly cells: Record<string, Record<string, Effect>> }
  readonly requests: readonly { id: string; entity: string; name: string; label: string; purpose: string }[]
}

export interface ImportPreview {
  readonly createdAt: string
  readonly accounts: readonly { id: string; status: string }[]
  readonly secrets: number
  readonly permissionEntities: number
}

/** The effect a cell shows: its own value, else the agent's `*` row, else the account's (for org rows), else the default. */
export function inherited(state: Pick<StateView, "cells" | "defaults">, entity: string, capability: string, agent: string): Effect {
  const chain = entity.includes("@") ? [entity, entity.slice(0, entity.indexOf("@"))] : [entity]
  for (const item of chain) {
    if (agent !== "*") { const own = state.cells[item]?.[agent]?.[capability]; if (own) return own }
    const any = state.cells[item]?.["*"]?.[capability]
    if (any) return any
  }
  return state.defaults[capability] ?? "ask"
}
