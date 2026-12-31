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
  /**
   * The window's limit: null when the API reports no amount for it (issue
   * #47's weekly shape) - carried verbatim, never invented into a numeric
   * limit, never dropped, and never rendered as a figure.
   */
  readonly amount: number | null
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
  /** The plan's allowance (the payload's initial_budget): the aggregate percent's denominator. */
  readonly initialBudget?: number
  /**
   * The signed-in session's display identity (email/name, decoded by the
   * bridge from the ID token's claims): display data only. Absent for API-key
   * credentials (no ID token).
   */
  readonly identity?: { readonly email?: string; readonly name?: string }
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
  readonly initialBudget?: number
  readonly identity?: { readonly email?: string; readonly name?: string }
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
  // Null when the API reports no amount for the window (issue #47): accepted
  // and carried verbatim, never rejected, never invented.
  amount: z.number().nullable(),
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
  initialBudget: z.number().optional(),
  identity: z
    .object({
      email: z.string().optional(),
      name: z.string().optional(),
    })
    .optional(),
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
 * The percent figure rendered to exactly two decimal places: 46.24 stays
 * "46.24", an integer gains its decimals ("73.00"). Every surfaced percent
 * goes through here, so the precision is one decision, not per-line drift.
 */
export function percentLabel(percent: number): string {
  return percent.toFixed(2)
}

/**
 * The common currency symbols. An unknown currency is NOT mapped: the caller
 * renders the ISO code itself (the honest fallback, never a wrong symbol).
 */
const CURRENCY_SYMBOLS: Readonly<Record<string, string>> = { USD: "$", EUR: "€", GBP: "£" }

/** The currency's symbol when it is a common one; the ISO code itself otherwise (the honest fallback). */
export function currencySymbol(code: string): string {
  return CURRENCY_SYMBOLS[code] ?? code
}

/**
 * The money figure with its currency: the symbol prefixes a common currency
 * ("€250.50"), an unknown code trails the amount exactly as before
 * ("250.50 CHF") - never a wrong symbol, never a dropped figure.
 */
export function moneyLabel(amount: number, code: string): string {
  const symbol = CURRENCY_SYMBOLS[code]
  return symbol !== undefined ? `${symbol}${amount.toFixed(2)}` : `${amount.toFixed(2)} ${code}`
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

/**
 * The percent comparison's tolerance: the top-level usage percentage is
 * recovered as 100 minus the recorded percentRemaining, and that double
 * round-trip can differ from the payload's own figure by ~1e-14 - far inside
 * this bound, which is itself far below any meaningful percent difference.
 */
const PERCENT_EPSILON = 1e-9

/**
 * The windows that ADD information beyond the top-level budget. The payload's
 * top-level figures commonly mirror one window (the month window repeating
 * the top-level usage_percentage and reset instant); such a window renders
 * nowhere, because the top-level budget already rendered those figures once.
 * A window is a proven mirror only when BOTH its figures match the
 * top-level's - any difference (a genuine weekly window, a month whose figures
 * diverge) keeps the window - and without the top-level comparison figures
 * nothing can be proven, so every window stays (honest, never a guess).
 */
export function distinctWindows<W extends { readonly usage_percentage: number; readonly resets_at?: string | number }>(
  windows: readonly W[],
  topLevel: { readonly usagePercentage?: number; readonly resetAt?: number },
): readonly W[] {
  return windows.filter((window) => {
    const resetsAt = typeof window.resets_at === "string" ? Date.parse(window.resets_at) : window.resets_at
    const mirrorsReset = resetsAt !== undefined && topLevel.resetAt !== undefined && resetsAt === topLevel.resetAt
    const mirrorsPercent =
      topLevel.usagePercentage !== undefined &&
      Math.abs(window.usage_percentage - topLevel.usagePercentage) < PERCENT_EPSILON
    return !(mirrorsReset && mirrorsPercent)
  })
}

/** One per-currency aggregate group: the summed remaining, the usage-limited account names, and the group's account count. */
export interface UsageAggregateGroup {
  readonly currency: string
  readonly sum: number
  readonly limited: readonly string[]
  readonly count: number
  /**
   * The aggregated percent REMAINING: 100 minus the combined used over the
   * combined allowance across the group's accounts with both figures (the
   * usage-limited contribute nothing) - the same remaining direction the
   * per-account lines render, never the used share. Undefined when no account
   * carries an allowance figure or the combined allowance is zero: the honest
   * omission, never a guessed figure.
   */
  readonly percentRemaining?: number
  /** The group's closest renewal instant (the minimum resetAt among its accounts with one, the limited included: a renewal is a renewal). */
  readonly closestResetAt?: number
}

/**
 * The aggregated remaining grouped PER CURRENCY (never a silent cross-currency
 * sum): a usage-limited account contributes zero and is NAMED in its group's
 * limited list; a pending account (no figures) contributes zero and is not
 * named. Groups appear in first-seen (config) order. The group also carries
 * the aggregated percent REMAINING (100 minus the combined used over the
 * combined allowance, computed at the source through the same percentRemaining
 * helper the per-account figures use) and the closest renewal instant, both
 * derived only from accounts that report the figures.
 */
export function aggregateRemaining(accounts: readonly UsageAccount[]): ReadonlyArray<UsageAggregateGroup> {
  const groups: {
    currency: string
    sum: number
    limited: string[]
    count: number
    used: number
    allowance: number
    allowanceKnown: boolean
    closestResetAt: number | undefined
  }[] = []
  for (const account of accounts) {
    if (account.currency === undefined) continue
    let group = groups.find((entry) => entry.currency === account.currency)
    if (group === undefined) {
      group = {
        currency: account.currency,
        sum: 0,
        limited: [],
        count: 0,
        used: 0,
        allowance: 0,
        allowanceKnown: false,
        closestResetAt: undefined,
      }
      groups.push(group)
    }
    group.count += 1
    if (account.resetAt !== undefined && (group.closestResetAt === undefined || account.resetAt < group.closestResetAt))
      group.closestResetAt = account.resetAt
    if (account.usageLimited !== undefined) {
      group.limited.push(account.name)
      continue
    }
    if (account.remaining !== undefined) group.sum += account.remaining
    if (account.remaining !== undefined && account.initialBudget !== undefined) {
      group.allowanceKnown = true
      group.allowance += account.initialBudget
      group.used += account.initialBudget - account.remaining
    }
  }
  return groups.map((group) => ({
    currency: group.currency,
    sum: group.sum,
    limited: group.limited,
    count: group.count,
    ...(group.allowanceKnown &&
      group.allowance > 0 && { percentRemaining: percentRemaining((group.used / group.allowance) * 100) }),
    ...(group.closestResetAt !== undefined && { closestResetAt: group.closestResetAt }),
  }))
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
      ...(record.initialBudget !== undefined && { initialBudget: record.initialBudget }),
      ...(record.identity !== undefined && { identity: record.identity }),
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

// --- the sidebar collapse helpers (pure, durable-store-shaped) ------------------

/**
 * Normalize a persisted collapse value: true ONLY for the explicit
 * { collapsed: true }. Everything else - an empty object, a missing field, a
 * plain string, a truthy-but-not-true value - reads EXPANDED: the fail-open
 * default, so an unexpected durable-store shape never crashes the render.
 */
export function normalizeCollapsed(value: unknown): boolean {
  return typeof value === "object" && value !== null && (value as { collapsed?: unknown }).collapsed === true
}

/** The toggle's next state: the negation of the normalized read. */
export function toggleCollapsed(value: unknown): boolean {
  return !normalizeCollapsed(value)
}

/**
 * The sidebar block's collapse header: the down arrow and the plain title when
 * expanded (the accounts render below it, so no count is needed), the right
 * arrow plus the account count when collapsed (the count is the only figure
 * the collapsed state carries). No pluralization logic: "1 accounts" is the
 * pinned wording, mirroring the aggregate identity line's own shape.
 */
export function sidebarHeaderLine(collapsed: boolean, accountCount: number): string {
  return collapsed ? `▶ Mistral Vibe usage, ${accountCount} accounts` : "▼ Mistral Vibe usage"
}

// --- the usage-surface visibility helpers (pure, durable-store-shaped) ------

/**
 * Normalize a persisted visibility value: HIDDEN only for the explicit
 * { visible: false }. Everything else - an empty object, a missing field, a
 * plain string, a falsy-but-not-false value - reads VISIBLE. The default is
 * INVERTED from the collapse's on purpose: the visible surface is today's
 * behavior, so an unexpected durable-store shape (or a store the toggle
 * commands never wrote) can never silently hide a surface - only the user's
 * own explicit choice can.
 */
export function normalizeVisible(value: unknown): boolean {
  return !(typeof value === "object" && value !== null && (value as { visible?: unknown }).visible === false)
}

/** The visibility toggle's next state: the negation of the normalized read (shown flips to hidden and back, an unknown shape reads visible so its toggle lands on hidden). */
export function toggleVisible(value: unknown): boolean {
  return !normalizeVisible(value)
}

// --- the pure line renderers (exact wording, unit-tested without any JSX) ------

const causeSuffix = (status: number | undefined): string => (status !== undefined ? ` (status ${status})` : "")

/**
 * The sidebar line's label: the ACCOUNT NAME first, then the session's real
 * identity email when the ID token carries one ("name email" - the email
 * rides BESIDE the user-added name, never replacing it; the ID token's name
 * claim never renders). Without an identity (an API-key account has no ID
 * token) or without an email claim the account name alone is the honest
 * fallback. The footer status line keeps the ACCOUNT NAME by design: the
 * identity is the sidebar's line.
 */
const sidebarLabel = (account: UsageAccount): string =>
  account.identity?.email !== undefined ? `${account.name} ${account.identity.email}` : account.name

/**
 * The per-account sidebar block's TWO lines (the user's sidebar layout): line
 * 1 the identity alone (the ACCOUNT NAME plus the session's real identity email
 * when the ID token carries one, "name email"; the account name alone the
 * honest fallback without one - the ID token's name claim never renders), line
 * 2 the state or figures. Every state is honest and inline: usage-limited
 * (the API's verbatim sentence plus status), fetch failed (the real cause),
 * pending, then the figures - the two-decimal percent, the days label, and
 * the remaining figure with its currency - with the word "left" EXACTLY ONCE
 * at the end, never repeated per figure. The footer status line keeps the
 * ACCOUNT NAME and its one-line shape by design.
 */
export function sidebarAccountLine(account: UsageAccount, now: number): readonly [string, string] {
  const label = sidebarLabel(account)
  if (account.usageLimited !== undefined)
    return [label, `limited - ${account.usageLimited.message}${causeSuffix(account.usageLimited.status)}`]
  if (account.error !== undefined)
    return [label, `budget failed - ${account.error.message}${causeSuffix(account.error.status)}`]
  if (account.percentRemaining === undefined) return [label, "budget pending"]
  const parts = [`${percentLabel(account.percentRemaining)}%`]
  const label2 = daysLabel(account.resetAt, now)
  if (label2 !== "") parts.push(label2)
  if (account.remaining !== undefined && account.currency !== undefined)
    parts.push(moneyLabel(account.remaining, account.currency))
  return [label, `${parts.join(", ")} left`]
}

/**
 * The auto aggregate block's TWO lines, the same two-line shape as the
 * accounts': line 1 the aggregate identity - "auto" plus the account count,
 * with the named limited accounts beside it - line 2 the aggregated figures
 * in the accounts' figures-line shape: the aggregated percent REMAINING (100
 * minus the combined used over the combined allowance, two decimals, NO
 * qualifier: the same left direction as the accounts' lines, the user's F9
 * reversal of the used form; omitted when underivable), the closest renewal's
 * days label (omitted when no renewal is known), then the symbol-prefixed
 * summed remaining - "left" exactly once at the end.
 */
export function aggregateLine(group: UsageAggregateGroup, now: number): readonly [string, string] {
  const limited = group.limited.length > 0 ? ` (limited: ${group.limited.join(", ")})` : ""
  const parts: string[] = []
  if (group.percentRemaining !== undefined) parts.push(`${percentLabel(group.percentRemaining)}%`)
  const label = daysLabel(group.closestResetAt, now)
  if (label !== "") parts.push(label)
  parts.push(moneyLabel(group.sum, group.currency))
  return [`auto, ${group.count} accounts${limited}`, `${parts.join(", ")} left`]
}

/**
 * The footer status line: an account selection renders the same honest states
 * as the sidebar (the two-decimal percent and days, the ACCOUNT NAME as the
 * label - the identity email never renders here; no secondary figure in the
 * footer), an auto selection renders the aggregated remaining per currency
 * group with the currency symbol, the aggregated percent REMAINING (no
 * qualifier, the same left direction as the per-account lines) and the
 * closest renewal's days label (its leaner shape: no count, no limited
 * names), and no selection renders an empty line (the claim stays registered
 * but draws nothing: honest absence).
 */
export function statusLine(selection: UsageSelection | undefined, snapshot: UsageSnapshot, now: number): string {
  if (selection === undefined) return ""
  if (selection.kind === "auto")
    return aggregateRemaining(snapshot.accounts)
      .map((group) => {
        const parts = [`auto: ${moneyLabel(group.sum, group.currency)} left`]
        if (group.percentRemaining !== undefined) parts.push(`${percentLabel(group.percentRemaining)}%`)
        const label = daysLabel(group.closestResetAt, now)
        if (label !== "") parts.push(label)
        return parts.join(", ")
      })
      .join("; ")
  const account = selection.account
  if (account.usageLimited !== undefined)
    return `${account.name}: limited - ${account.usageLimited.message}${causeSuffix(account.usageLimited.status)}`
  if (account.error !== undefined)
    return `${account.name}: budget failed - ${account.error.message}${causeSuffix(account.error.status)}`
  if (account.percentRemaining === undefined) return `${account.name}: budget pending`
  const label = daysLabel(account.resetAt, now)
  return label === ""
    ? `${account.name}: ${percentLabel(account.percentRemaining)}% left`
    : `${account.name}: ${percentLabel(account.percentRemaining)}% left, ${label}`
}
