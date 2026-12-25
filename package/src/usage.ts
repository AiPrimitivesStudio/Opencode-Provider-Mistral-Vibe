// The pure usage core (plan-tui-usage-display-02-execution.md E1, design D1):
// the plugin-local per-account figure store (the runtime's AutoBudget carries
// remaining but NOT usage_percentage, so the percent cannot be derived from
// the runtime store and is captured at fetch time by the one wrapper that
// feeds both the router and the display), the snapshot view model, the pure
// builders and line renderers, and the zod RPC port definition. No opencode
// runtime imports, no clock reads (every time value is injected), no network:
// the module is offline-unit-testable, and every display wording lives here
// so the .tsx layer stays thin wiring (design D2).
import { z } from "zod"
import type { AutoAccountState } from "@aiprimitivesstudio/mistral-vibe-runtime/auto"
import type * as Rpc from "@opencode/schema/rpc"

/** One day in milliseconds: the renewal figure's divisor. */
const DAY_MS = 86_400_000

// --- the wire shapes -----------------------------------------------------------

/**
 * One per-window budget figure, the PROTOCOL shape verbatim: the runtime's
 * stored BudgetWindow type drops counts_for/included, so the plugin-local
 * store types windows from the protocol shape, not the runtime shape. A type
 * alias (not an interface) because it crosses the durable-storage Json
 * boundary inside the snapshot, and only object-literal types carry the
 * implicit index signature that boundary requires.
 */
export type UsageWindow = {
  readonly name: string
  readonly amount: number
  readonly usage_percentage: number
  readonly used?: number
  readonly counts_for?: string
  readonly included?: boolean
  readonly resets_at?: string | number
}

// --- the plugin-local figure store --------------------------------------------

/** The figures one successful budget fetch records for an account. */
export interface UsageFigures {
  readonly percentRemaining?: number
  readonly remaining?: number
  readonly currency?: string
  readonly resetAt?: number
  readonly fetchedAt?: number
  readonly windows?: readonly UsageWindow[]
}

/**
 * One account's plugin-local usage record: the figures of its last successful
 * fetch, the real cause when the latest fetch failed, and the LAST failure
 * cause (lastError) which SURVIVES successful fetches - the failure count a
 * status line renders is structurally causeless otherwise (a success clears
 * the active error, so the count's cause would be deleted with it). A later
 * success supersedes a stale error (mirroring recordBudget's discipline); an
 * error keeps the last good figures, and the renderers prefer the error over
 * them.
 */
export interface UsageAccountRecord extends UsageFigures {
  readonly error?: { readonly message: string; readonly status?: number }
  readonly lastError?: { readonly message: string; readonly status?: number }
}

const usageStore = new Map<string, UsageAccountRecord>()

/**
 * Record a successful budget fetch's figures; the fresh figures replace the
 * record's figures wholesale and supersede any stale error (the freshest data
 * rules). The LAST failure cause (lastError) is the one field that survives:
 * it is diagnosability, not display state - the status surfaces render it
 * beside the runtime store's failure count, which a success would otherwise
 * leave structurally causeless.
 */
export function recordUsage(account: { id: string }, figures: UsageFigures): void {
  const previous = usageStore.get(account.id)
  usageStore.set(
    account.id,
    previous?.lastError !== undefined ? { ...figures, lastError: previous.lastError } : figures,
  )
}

const statusOf = (error: unknown): number | undefined => {
  const candidate = error as { statusCode?: unknown; status?: unknown } | null
  if (typeof candidate?.statusCode === "number") return candidate.statusCode
  if (typeof candidate?.status === "number") return candidate.status
  return undefined
}

/**
 * Record a failed budget fetch with its REAL cause (message plus HTTP status
 * when present, never masked); the last good figures stay so the renderers
 * can prefer the newer error over stale figures. The cause also lands in
 * lastError: the LAST failure cause that survives later successes.
 */
export function recordUsageError(accountId: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error)
  const status = statusOf(error)
  const previous = usageStore.get(accountId) ?? {}
  const cause = { message, ...(status !== undefined && { status }) }
  usageStore.set(accountId, { ...previous, error: cause, lastError: cause })
}

/** Read one account's recorded figures (undefined when nothing was recorded). */
export function usageRecord(accountId: string): Readonly<UsageAccountRecord> | undefined {
  return usageStore.get(accountId)
}

/** Wipe every recorded figure and error: a config reload starts clean. */
export function resetUsageStore(): void {
  usageStore.clear()
}

// --- the snapshot view model ----------------------------------------------------

/**
 * One account in the snapshot. Every figure is optional EXCEPT the identity
 * triple: the honest states are expressed by absence - no figures and no
 * error means "budget pending", error means the fetch failed with its real
 * cause, usageLimited means the classified limited state (the renderers
 * prefer it over error when both exist). A type alias (not an interface)
 * because it crosses the durable-storage Json boundary inside the snapshot,
 * and only object-literal types carry the implicit index signature that
 * boundary requires.
 */
export type UsageAccount = {
  readonly name: string
  readonly id: string
  readonly namespace: string
  readonly percentRemaining?: number
  readonly remaining?: number
  readonly currency?: string
  readonly resetAt?: number
  readonly daysLeft?: number
  readonly fetchedAt?: number
  readonly windows?: readonly UsageWindow[]
  readonly error?: { readonly message: string; readonly status?: number }
  readonly usageLimited?: { readonly message: string; readonly status: number; readonly observedAt: number }
}

/**
 * The snapshot the RPC port serves and publishes: one entry per configured
 * account, in config order. A type alias (not an interface) because the
 * durable publish writes it through ctx.storage.set, whose Json boundary
 * requires the implicit index signature only object-literal types carry.
 */
export type UsageSnapshot = {
  readonly accounts: readonly UsageAccount[]
  readonly auto: boolean
  readonly generatedAt: number
}

const UsageWindowSchema = z.object({
  name: z.string(),
  amount: z.number(),
  usage_percentage: z.number(),
  used: z.number().optional(),
  counts_for: z.string().optional(),
  included: z.boolean().optional(),
  resets_at: z.union([z.string(), z.number()]).optional(),
})

const UsageAccountSchema = z.object({
  name: z.string(),
  id: z.string(),
  namespace: z.string(),
  percentRemaining: z.number().optional(),
  remaining: z.number().optional(),
  currency: z.string().optional(),
  resetAt: z.number().optional(),
  daysLeft: z.number().optional(),
  fetchedAt: z.number().optional(),
  windows: z.array(UsageWindowSchema).readonly().optional(),
  error: z.object({ message: z.string(), status: z.number().optional() }).optional(),
  usageLimited: z.object({ message: z.string(), status: z.number(), observedAt: z.number() }).optional(),
})

/**
 * The zod mirror of UsageSnapshot: the field-by-field wire contract with
 * resetAt an optional epoch NUMBER (the fetch parses both reset_at wire forms
 * before the figure is stored) and every honest state an optional field.
 */
export const UsageSnapshotSchema = z.object({
  accounts: z.array(UsageAccountSchema).readonly(),
  auto: z.boolean(),
  generatedAt: z.number(),
})

/**
 * The usage RPC port: id opencode.mistral-vibe.usage, the single snapshot
 * method (empty input, snapshot output) and the single updated event. The
 * registered event publishes as rpc.opencode.mistral-vibe.usage.updated.
 */
export const USAGE_RPC = {
  id: "opencode.mistral-vibe.usage",
  methods: {
    snapshot: {
      input: z.object({}),
      output: UsageSnapshotSchema,
    },
  },
  events: {
    updated: {
      schema: UsageSnapshotSchema,
    },
  },
} as const satisfies Rpc.PortableDefinition

// --- the pure builders (all deterministic, all clock-injected) ------------------

/** The percent REMAINING: 100 minus the payload's top-level usage_percentage. */
export function percentRemaining(usagePercentage: number): number {
  return 100 - usagePercentage
}

/**
 * The renewal-based days figure floor((resetAt - now) / 86400000); undefined
 * in, undefined out (no reset_at, no days figure, honest omission). Both
 * reset_at wire forms parse: a string through Date.parse, a number as-is.
 */
export function daysLeft(resetAt: number | string | undefined, now: number): number | undefined {
  if (resetAt === undefined) return undefined
  const at = typeof resetAt === "string" ? Date.parse(resetAt) : resetAt
  return Math.floor((at - now) / DAY_MS)
}

/**
 * The renewal-based days label: "<n>d", "today" when the delta is above zero
 * and under one day, "" when resetAt is undefined or past (honest omission,
 * never a month-end guess).
 */
export function daysLabel(resetAt: number | string | undefined, now: number): string {
  if (resetAt === undefined) return ""
  const at = typeof resetAt === "string" ? Date.parse(resetAt) : resetAt
  const delta = at - now
  if (delta <= 0) return ""
  if (delta < DAY_MS) return "today"
  return `${daysLeft(resetAt, now)}d`
}

/** One per-currency aggregate group: the summed remaining, the usage-limited account names, and the group's account count. */
export interface UsageAggregateGroup {
  readonly currency: string
  readonly sum: number
  readonly limited: readonly string[]
  readonly count: number
}

/**
 * The aggregated remaining grouped PER CURRENCY (never a silent cross-currency
 * sum): a usage-limited account contributes zero and is NAMED in its group's
 * limited list; a pending account (no figures) contributes zero and is not
 * named. Groups appear in first-seen (config) order.
 */
export function aggregateRemaining(accounts: readonly UsageAccount[]): ReadonlyArray<UsageAggregateGroup> {
  const groups: { currency: string; sum: number; limited: string[]; count: number }[] = []
  for (const account of accounts) {
    if (account.currency === undefined) continue
    let group = groups.find((entry) => entry.currency === account.currency)
    if (group === undefined) {
      group = { currency: account.currency, sum: 0, limited: [], count: 0 }
      groups.push(group)
    }
    group.count += 1
    if (account.usageLimited !== undefined) {
      group.limited.push(account.name)
      continue
    }
    if (account.remaining !== undefined) group.sum += account.remaining
  }
  return groups
}

/** The status bar's selection: one configured account, or the auto aggregate. */
export type UsageSelection = { kind: "account"; account: UsageAccount } | { kind: "auto" }

/**
 * Derive the selection from the model id's leading namespace segment: the
 * reserved "auto" namespace yields the auto kind, a namespace the snapshot
 * knows yields that account, anything else (or no model at all) yields
 * undefined.
 */
export function selectedUsage(modelID: string | undefined, snapshot: UsageSnapshot): UsageSelection | undefined {
  if (modelID === undefined) return undefined
  const namespace = modelID.split("/")[0]
  if (namespace === "auto") return { kind: "auto" }
  const account = snapshot.accounts.find((entry) => entry.namespace === namespace)
  return account === undefined ? undefined : { kind: "account", account }
}

/** The buildUsageSnapshot input: the configured accounts and the two state readers, plus the injected clock. */
export interface UsageSnapshotInput {
  readonly accounts: readonly { readonly name: string; readonly id: string; readonly namespace: string }[]
  readonly readUsage: (id: string) => Readonly<UsageAccountRecord> | undefined
  readonly readRuntimeState: (id: string) => Readonly<AutoAccountState>
  readonly auto: boolean
  readonly now: number
}

/**
 * Build the snapshot: one UsageAccount per CONFIGURED account in config order,
 * figures from the plugin-local store, the usage-limited state merged
 * read-only from the runtime state (the API's verbatim sentence, the status
 * and the observation time), daysLeft computed at build time, generatedAt
 * stamped from the injected clock.
 */
export function buildUsageSnapshot(input: UsageSnapshotInput): UsageSnapshot {
  const accounts = input.accounts.map((account) => {
    const record = input.readUsage(account.id) ?? {}
    const runtime = input.readRuntimeState(account.id)
    return {
      name: account.name,
      id: account.id,
      namespace: account.namespace,
      ...(record.percentRemaining !== undefined && { percentRemaining: record.percentRemaining }),
      ...(record.remaining !== undefined && { remaining: record.remaining }),
      ...(record.currency !== undefined && { currency: record.currency }),
      ...(record.resetAt !== undefined && { resetAt: record.resetAt }),
      ...(record.resetAt !== undefined && { daysLeft: daysLeft(record.resetAt, input.now) }),
      ...(record.fetchedAt !== undefined && { fetchedAt: record.fetchedAt }),
      ...(record.windows !== undefined && { windows: record.windows }),
      ...(record.error !== undefined && { error: record.error }),
      ...(runtime.usageLimited !== undefined && {
        usageLimited: {
          message: runtime.usageLimited.message,
          status: runtime.usageLimited.status,
          observedAt: runtime.usageLimited.at,
        },
      }),
    }
  })
  return { accounts, auto: input.auto, generatedAt: input.now }
}

/**
 * The all-pending snapshot the TUI seeds its memory store with: the configured
 * accounts' identity triple only, so the surfaces render honest "budget
 * pending" lines immediately, before the first pull lands. generatedAt is 0
 * (the seed is a placeholder, never a real generation; the first pull
 * replaces it), keeping the module pure.
 */
export function seedSnapshot(config: {
  readonly accounts: readonly { readonly name: string; readonly id: string; readonly namespace: string }[]
  readonly auto: boolean
}): UsageSnapshot {
  return {
    accounts: config.accounts.map((account) => ({ name: account.name, id: account.id, namespace: account.namespace })),
    auto: config.auto,
    generatedAt: 0,
  }
}

// --- the pure line renderers (exact wording, unit-tested without any JSX) ------

const causeSuffix = (status: number | undefined): string => (status !== undefined ? ` (status ${status})` : "")

/**
 * The per-account sidebar line, in preference order, every state honest and
 * inline: usage-limited (the API's verbatim sentence plus status), fetch
 * failed (the real cause), pending, then the figures (percent, days label,
 * and the secondary remaining figure when remaining and currency exist).
 */
export function sidebarAccountLine(account: UsageAccount, now: number): string {
  if (account.usageLimited !== undefined)
    return `${account.name}: limited - ${account.usageLimited.message}${causeSuffix(account.usageLimited.status)}`
  if (account.error !== undefined)
    return `${account.name}: budget failed - ${account.error.message}${causeSuffix(account.error.status)}`
  if (account.percentRemaining === undefined) return `${account.name}: budget pending`
  const parts = [`${account.name}: ${account.percentRemaining}% left`]
  const label = daysLabel(account.resetAt, now)
  if (label !== "") parts.push(label)
  if (account.remaining !== undefined && account.currency !== undefined)
    parts.push(`${account.remaining.toFixed(2)} ${account.currency} left`)
  return parts.join(", ")
}

/** The auto aggregate line: the summed remaining per currency, the account count, and the named limited accounts. */
export function aggregateLine(group: UsageAggregateGroup): string {
  const limited = group.limited.length > 0 ? ` (limited: ${group.limited.join(", ")})` : ""
  return `auto: ${group.sum.toFixed(2)} ${group.currency} left across ${group.count} accounts${limited}`
}

/**
 * The footer status line: an account selection renders the same honest states
 * as the sidebar (percent and days, no secondary figure in the footer), an
 * auto selection renders the aggregated remaining per currency group, and no
 * selection renders an empty line (the claim stays registered but draws
 * nothing: honest absence).
 */
export function statusLine(selection: UsageSelection | undefined, snapshot: UsageSnapshot, now: number): string {
  if (selection === undefined) return ""
  if (selection.kind === "auto")
    return aggregateRemaining(snapshot.accounts)
      .map((group) => `auto: ${group.sum.toFixed(2)} ${group.currency} left`)
      .join("; ")
  const account = selection.account
  if (account.usageLimited !== undefined)
    return `${account.name}: limited - ${account.usageLimited.message}${causeSuffix(account.usageLimited.status)}`
  if (account.error !== undefined)
    return `${account.name}: budget failed - ${account.error.message}${causeSuffix(account.error.status)}`
  if (account.percentRemaining === undefined) return `${account.name}: budget pending`
  const label = daysLabel(account.resetAt, now)
  return label === ""
    ? `${account.name}: ${account.percentRemaining}% left`
    : `${account.name}: ${account.percentRemaining}% left, ${label}`
}
