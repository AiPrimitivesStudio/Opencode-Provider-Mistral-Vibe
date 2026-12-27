// The thin TUI wiring (design D2, plan entry E5): three append slot claims
// (sidebar.content, home.footer.status, prompt.footer.status - never replace)
// fed by one pull (client.rpc(USAGE_RPC).snapshot({}) at setup) plus one push
// (rpc.events.on("updated")), over a storage.memory live view seeded with the
// all-pending snapshot. ALL display wording lives in src/usage.ts as pure
// functions; this layer only wires and wraps. The clock is read at RENDER time
// (Date.now() inside the render computation, recomputed on every render, no
// client timers - handover observation 1, settled per the design's
// scope-honesty paragraph); the pure functions keep their injectable now
// parameter and the wiring passes no now argument. The JSX uses map and
// ternaries only (no solid-js flow components) so the test stub descriptors
// stay plain walkable trees. A zero-account SNAPSHOT claims NOTHING: the honest
// empty state is silence, decided by the server's snapshot itself (the TUI's
// options delivery cannot be trusted to carry the configured accounts).
import type { Context } from "@opencode/plugin/tui/plugin"
import type { ResolvedTheme } from "@opencode/theme/tui"
import type { JSX } from "@opentui/solid"
import { resolveConfig } from "@aiprimitivesstudio/mistral-vibe-runtime/config"
import {
  USAGE_RPC,
  aggregateLine,
  aggregateRemaining,
  seedSnapshot,
  selectedUsage,
  sidebarAccountLine,
  statusLine,
  type UsageAccount,
  type UsageSelection,
  type UsageSnapshot,
} from "./usage.js"

/**
 * The TUI-side live view: the wire snapshot plus the pull error (a field of the
 * memory state, not of the wire snapshot). The own fields are mutable because
 * the store's mutator hands us a writable draft; every field of the wire
 * snapshot it extends is readonly.
 */
type UsageMemoryState = {
  accounts: readonly UsageAccount[]
  auto: boolean
  generatedAt: number
  pullError?: string
}

/**
 * Merge a fresh wire snapshot into the memory-state draft: field assignment
 * only (the merge carries no logic beyond clearing a stale pull error, so it
 * stays in this thin layer per design D2's rule).
 */
function assignSnapshot(draft: UsageMemoryState, data: UsageSnapshot): void {
  draft.accounts = data.accounts
  draft.auto = data.auto
  draft.generatedAt = data.generatedAt
  draft.pullError = undefined
}

/** A pull failure's REAL cause (the error's own message, never a mask). */
function pullErrorCause(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

/** The line color by state: error and limited lines in the error token, pending in the dim token, figures in the base text token. */
function lineColor(account: UsageAccount, theme: ResolvedTheme) {
  if (account.usageLimited !== undefined || account.error !== undefined) return theme.text.feedback.error.base
  if (account.percentRemaining === undefined) return theme.text.muted
  return theme.text.base
}

/** The sidebar block: the pull-error line first, TWO lines per account (the identity line, then the figures line - the pure functions decide the split, this layer only wires), then the auto aggregate blocks in the same two-line shape (map and ternaries only). */
function renderSidebarBlock(snapshot: UsageMemoryState, theme: ResolvedTheme): JSX.Element {
  const now = Date.now()
  return (
    <box>
      {snapshot.pullError !== undefined ? (
        <text fg={theme.text.feedback.error.base}>Mistral Vibe usage unavailable: {snapshot.pullError}</text>
      ) : null}
      {snapshot.accounts.map((account) =>
        sidebarAccountLine(account, now).map((line) => <text fg={lineColor(account, theme)}>{line}</text>),
      )}
      {snapshot.auto
        ? aggregateRemaining(snapshot.accounts).map((group) =>
            aggregateLine(group, now).map((line) => <text fg={theme.text.base}>{line}</text>),
          )
        : null}
    </box>
  )
}

/** The footer status line: the pure statusLine wrapped in one text element (empty when no selection - the claim stays, draws nothing). */
function renderStatusLine(
  selection: UsageSelection | undefined,
  snapshot: UsageMemoryState,
  theme: ResolvedTheme,
): JSX.Element {
  const now = Date.now()
  const line = statusLine(selection, snapshot, now)
  const fg =
    selection === undefined || selection.kind === "auto" ? theme.text.base : lineColor(selection.account, theme)
  return <text fg={fg}>{line}</text>
}

/**
 * Register the usage surfaces on the TUI context and return the cleanups
 * (the three claims' unregisters plus the push subscription's off). The
 * sidebar block shows the PLAN budgets of every configured account, which are
 * session-independent, so the slot's { sessionID } input is deliberately
 * unused; the prompt footer's input is accepted and unused the same way.
 *
 * Account identity comes from the SERVER's snapshot, never from TUI-side
 * options delivery alone: the TUI client loads plugin options from cli.json,
 * not the opencode.json the plugin is configured in, so context.options can
 * arrive EMPTY (the root cause of the live silent black hole - the old
 * zero-account early return fired before anything could contradict it). The
 * single pull therefore runs BEFORE any zero-account decision: when options
 * delivered accounts the claims register immediately (the seeded all-pending
 * lines render before the pull lands, exactly as before); when options came
 * through empty the pulled SNAPSHOT decides - accounts present claim the
 * surfaces seeded from the snapshot itself, a zero-account snapshot stays
 * silent (the honest empty state, via the snapshot), and a failed pull claims
 * anyway so the honest pull-error line renders (an options-delivery fault
 * plus a pull failure must not be silent).
 */
export function registerUsageSurfaces(context: Context): Array<() => void> {
  const config = resolveConfig(context.options)
  const unregisters: Array<() => void> = []
  const rpc = context.client.rpc(USAGE_RPC)
  // The live view, seeded all-pending from the config accounts when options
  // delivered them (an empty seed when they did not - the pull fills it from
  // the snapshot's own accounts and auto flag).
  const [snapshot, setSnapshot] = context.storage.memory<UsageMemoryState>("usage-snapshot", {
    initial: seedSnapshot({ accounts: config.accounts, auto: config.auto !== undefined }),
  })
  // The three append claims plus the push subscription, shared by both paths.
  const claimSurfaces = () => {
    const selected = (): UsageSelection | undefined => selectedUsage(context.ui.model.current()?.modelID, snapshot)
    unregisters.push(
      context.ui.slot({ append: "sidebar.content", render: () => renderSidebarBlock(snapshot, context.theme) }),
      context.ui.slot({
        append: "home.footer.status",
        render: () => renderStatusLine(selected(), snapshot, context.theme),
      }),
      context.ui.slot({
        append: "prompt.footer.status",
        render: () => renderStatusLine(selected(), snapshot, context.theme),
      }),
      rpc.events.on("updated", (payload) => setSnapshot((draft) => assignSnapshot(draft, payload.data))),
    )
  }
  const pullFailure = (error: unknown) =>
    setSnapshot((draft) => {
      draft.pullError = pullErrorCause(error)
    })
  if (config.accounts.length > 0) {
    claimSurfaces()
    void rpc.snapshot({}).then((data) => setSnapshot((draft) => assignSnapshot(draft, data)), pullFailure)
    return unregisters
  }
  // Empty options: the pull runs first and the SERVER's snapshot decides.
  void rpc.snapshot({}).then(
    (data) => {
      setSnapshot((draft) => assignSnapshot(draft, data))
      // The honest zero-account silence, preserved via the snapshot itself: a
      // snapshot with no accounts claims nothing.
      if (data.accounts.length > 0) claimSurfaces()
    },
    (error: unknown) => {
      // Never silent: the claims render the honest pull-error line with its
      // real cause, even with empty options.
      pullFailure(error)
      claimSurfaces()
    },
  )
  return unregisters
}
