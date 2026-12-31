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
//
// The sidebar's usage-data COLLAPSE rides the established opencode TUI collapse
// pattern: the block gains a header line (the pure sidebarHeaderLine wording,
// the down arrow expanded, the right arrow plus the account count collapsed)
// whose <text> element carries an onMouseDown toggle; the state is a durable
// storage.store value (default EXPANDED, so no mouse events means today's
// behavior), read through the pure normalizer at every render and written only
// through the store's mutator behind a fail-open toggle; collapsing
// short-circuits the detail rows (a user-initiated VISIBILITY choice that
// wraps the honest states, never replaces them - expanding returns them
// byte-identically), and the two footer claims are untouched by the collapse.
//
// The usage-surface VISIBILITY settings ride the same durable storage.store
// surface: the two keys the toggle commands write server-side
// (sidebar-usage-visible, statusbar-usage-visible, default visible) are read
// at registration, and a hidden setting skips its claim entirely (honestly
// absent, never an empty render) while the RPC pull and push keep flowing - a
// later registration with the setting visible again claims the surface back
// unchanged.
import type { Context } from "@opencode/plugin/tui/plugin"
import type { ResolvedTheme } from "@opencode/theme/tui"
import type { JSX } from "@opentui/solid"
import { resolveConfig } from "@aiprimitivesstudio/mistral-vibe-runtime/config"
import {
  USAGE_RPC,
  aggregateLine,
  aggregateRemaining,
  normalizeCollapsed,
  normalizeVisible,
  seedSnapshot,
  selectedUsage,
  sidebarAccountLine,
  sidebarHeaderLine,
  statusLine,
  toggleCollapsed,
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

/**
 * The persisted sidebar collapse state. A type alias (not an interface)
 * because it crosses the durable-storage Json boundary, which requires the
 * implicit index signature only object-literal types carry.
 */
type UsageSidebarCollapse = { collapsed: boolean }

/**
 * The persisted usage-surface visibility state (the toggle commands' two
 * durable keys). The same Json-boundary type alias as the collapse state.
 */
type UsageVisibility = { visible: boolean }

/** The line color by state: error and limited lines in the error token, pending in the dim token, figures in the base text token. */
function lineColor(account: UsageAccount, theme: ResolvedTheme) {
  if (account.usageLimited !== undefined || account.error !== undefined) return theme.text.feedback.error.base
  if (account.percentRemaining === undefined) return theme.text.muted
  return theme.text.base
}

/**
 * The sidebar block: the COLLAPSE HEADER first (the pure sidebarHeaderLine
 * wording in the base token, carrying the mouse-down toggle - a surface
 * without mouse events simply never invokes it and stays expanded, today's
 * behavior), then, only when expanded, the detail rows: the pull-error line,
 * TWO lines per account (the identity line, then the figures line - the pure
 * functions decide the split, this layer only wires), then the auto aggregate
 * blocks in the same two-line shape (map and ternaries only). Collapsing is a
 * user-initiated VISIBILITY choice that wraps the honest states (including the
 * pull-error line); expanding returns them byte-identically - the collapse
 * never replaces, masks or mutates them.
 */
function renderSidebarBlock(
  snapshot: UsageMemoryState,
  theme: ResolvedTheme,
  collapsed: boolean,
  onToggleCollapse: () => void,
): JSX.Element {
  const now = Date.now()
  return (
    <box>
      <text fg={theme.text.base} onMouseDown={onToggleCollapse}>
        {sidebarHeaderLine(collapsed, snapshot.accounts.length)}
      </text>
      {collapsed
        ? null
        : [
            snapshot.pullError !== undefined ? (
              <text fg={theme.text.feedback.error.base}>Mistral Vibe usage unavailable: {snapshot.pullError}</text>
            ) : null,
            snapshot.accounts.map((account) =>
              sidebarAccountLine(account, now).map((line) => <text fg={lineColor(account, theme)}>{line}</text>),
            ),
            snapshot.auto
              ? aggregateRemaining(snapshot.accounts).map((group) =>
                  aggregateLine(group, now).map((line) => <text fg={theme.text.base}>{line}</text>),
                )
              : null,
          ]}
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
  // The sidebar's collapse state, created ONCE at the top (before any
  // zero-account decision) through the established opencode TUI collapse
  // pattern: the durable storage.store surface, default EXPANDED, so the
  // choice survives plugin reloads and TUI restarts. The state is read
  // through the pure normalizer at every render and written only through the
  // store's mutator, never held in the render.
  const [collapseState, mutateCollapse] = context.storage.store<UsageSidebarCollapse>("usage-sidebar-collapsed", {
    initial: { collapsed: false },
  })
  // The two usage-surface VISIBILITY settings, created through the same
  // durable storage.store surface (the server-side toggle commands write
  // these keys through the shared plugin storage - the same cross-process
  // seam the credential-death store rides). The initial { visible: true }
  // only applies when the key was never written: today's behavior is the
  // visible surface, and a hidden surface is always the user's own explicit
  // choice. The decision is read at REGISTRATION (a hidden setting skips the
  // claim - honestly absent, never an empty render), so a toggle lands at
  // the next registerUsageSurfaces call (a TUI restart or plugin reload);
  // the RPC pull and push flow regardless.
  const [sidebarVisible] = context.storage.store<UsageVisibility>("sidebar-usage-visible", {
    initial: { visible: true },
  })
  const [statusbarVisible] = context.storage.store<UsageVisibility>("statusbar-usage-visible", {
    initial: { visible: true },
  })
  // The fail-open toggle: a synchronous throw from the store's mutator is
  // caught and a rejected promise swallowed, so a failing durable write never
  // crashes the mouse handler - the render keeps the previous state (the
  // state on disk).
  const onToggleCollapse = () => {
    try {
      void Promise.resolve(
        mutateCollapse((draft) => {
          // The pure helpers take the WHOLE store value (the normalizer reads
          // the object shape, so a corrupted or empty store fails open to
          // expanded and toggles onto collapsed).
          draft.collapsed = toggleCollapsed(draft)
        }),
      ).catch(() => {})
    } catch {
      // Fail open: the previous collapse state stays.
    }
  }
  // The live view, seeded all-pending from the config accounts when options
  // delivered them (an empty seed when they did not - the pull fills it from
  // the snapshot's own accounts and auto flag).
  const [snapshot, setSnapshot] = context.storage.memory<UsageMemoryState>("usage-snapshot", {
    initial: seedSnapshot({ accounts: config.accounts, auto: config.auto !== undefined }),
  })
  // The three append claims plus the push subscription, shared by both paths.
  // The push subscription lands REGARDLESS of the visibility settings (the
  // data flows; only the display hides), and each claim is made only when its
  // setting reads visible: a hidden surface is honestly absent - the claim is
  // skipped, never registered to render empty - and a later registration with
  // the setting visible again claims it back unchanged.
  const claimSurfaces = () => {
    const selected = (): UsageSelection | undefined => selectedUsage(context.ui.model.current()?.modelID, snapshot)
    unregisters.push(rpc.events.on("updated", (payload) => setSnapshot((draft) => assignSnapshot(draft, payload.data))))
    if (normalizeVisible(sidebarVisible))
      unregisters.push(
        context.ui.slot({
          append: "sidebar.content",
          render: () =>
            renderSidebarBlock(snapshot, context.theme, normalizeCollapsed(collapseState), onToggleCollapse),
        }),
      )
    if (normalizeVisible(statusbarVisible))
      unregisters.push(
        context.ui.slot({
          append: "home.footer.status",
          render: () => renderStatusLine(selected(), snapshot, context.theme),
        }),
        context.ui.slot({
          append: "prompt.footer.status",
          render: () => renderStatusLine(selected(), snapshot, context.theme),
        }),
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
