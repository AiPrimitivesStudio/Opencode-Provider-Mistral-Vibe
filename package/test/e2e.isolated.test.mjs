import assert from "node:assert/strict"
import { test } from "node:test"
import { existsSync } from "node:fs"
import { withIsolatedServer, isoFetch, openCodeBinary } from "./isolated.mjs"
import { discoverAccounts, poll } from "./helpers.mjs"

// PRE-RELEASE e2e: the working-tree plugin runs in its own throwaway opencode
// server (never the live install - the user's running sessions are not
// touched), proving the full path before any PR or release: staging,
// discovery, setup, the real credential, the real pinned runtime, the real
// bridge, a real completion. Requires the opencode CLI locally
// (OPENCODE_TEST_CLI overrides its path); skipped with a clear reason when
// the CLI is unavailable so CI (no CLI) still passes the rest of the suite.

// The two accounts come from the machine, never from hardcoded names: every
// account reads its own store and the slug is its namespace, so discovery
// keeps the suite portable and its skip states the real cause (the paths it
// searched) instead of hanging on a credential this machine does not have.
const discovery = discoverAccounts()
const [primary, secondary] = discovery.accounts
// src/config.ts's accountId: `mistral-vibe-<slug>`, an already-prefixed slug kept.
const accountID = (slug) => (slug.startsWith("mistral-vibe") ? slug : `mistral-vibe-${slug}`)
const skip =
  !process.env.OPENCODE_TEST_CLI && !existsSync(openCodeBinary())
    ? "opencode CLI not available - isolated e2e needs a local opencode"
    : discovery.ready
      ? false
      : discovery.skip
const options = { skip }

test(
  "the staged plugin registers one provider with account namespaces and answers real completions in an isolated server",
  options,
  async () => {
    await withIsolatedServer(
      {
        // Two NAMED accounts - the exact all-named multi-account config this
        // release ships: every account derives its own credential store
        // (~/.vibe/file_keyring.<slug>.json) and its own model namespace.
        // Both come from discoverAccounts(): the slug IS the config name, so
        // the namespace asserted below is the slug the store was found under.
        accounts: [{ name: primary.name }, { name: secondary.name }],
      },
      async (server) => {
        // ONE provider, constant: every model the plugin registers carries the
        // mistral-vibe providerID and EVERY id is namespace-prefixed - the
        // first account's models under its slug, the second account under its
        // own slug, the auto route under auto/. No id is ever unprefixed (the
        // all-named design). The per-account and auto PROVIDERS are gone.
        // The registration lands with the plugin's async setup (the stored
        // catalogs seed it, the probe refresh reloads it), which can trail the
        // server's first API answers - so poll for it instead of racing the
        // first fetch.
        const registered = await poll(
          async () => {
            const { json } = await isoFetch(server, "/api/model")
            return json.data.some((model) => model.providerID === "mistral-vibe") ? json.data : undefined
          },
          { label: "the staged plugin's provider registration", timeoutMs: 90_000 },
        )
        const ours = registered.filter((model) => model.providerID === "mistral-vibe")
        assert.ok(ours.length > 0, "the staged plugin's account must register its models")
        assert.ok(
          ours.every((model) => model.id.includes("/")),
          `every registered id is namespace-prefixed (all-named), got: ${ours
            .map((model) => model.id)
            .slice(0, 5)
            .join(", ")}`,
        )
        assert.ok(
          !registered.some(
            (model) =>
              model.providerID === accountID(primary.slug) ||
              model.providerID === accountID(secondary.slug) ||
              model.providerID === "mistral-vibe-auto",
          ),
          "the per-account and auto providers are gone - one provider holds the namespaces",
        )

        // The second account's live auth state is machine- and time-dependent: a missing or stale credential leaves its namespace empty, a working one lists its catalog under its slug. No second-account-specific models are asserted; the invariants that hold either way - every namespaced id sits under a configured namespace, and the auto union draws only from the configured accounts - are asserted below.

        // The per-account integrations: one /connect card per account even
        // though the provider is one. The card id is the ACCOUNT id
        // (mistral-vibe-<slug>), never the provider id - with an account named
        // "Mistral Vibe" those coincided, which is exactly what hid this.
        const connection = await isoFetch(server, `/api/integration/${accountID(primary.slug)}`)
        assert.equal(connection.status, 200, "the first account keeps its own /connect card")
        const healthy = (connection.json.data.connections ?? []).filter((entry) => !entry.status)
        assert.ok(healthy.length > 0, "the first account's connection must be healthy")
        const secondIntegration = await isoFetch(server, `/api/integration/${accountID(secondary.slug)}`)
        assert.equal(secondIntegration.status, 200, "the second account keeps its own /connect card")

        // The auto route (2+ accounts): the auto/ namespace inside the one provider, registered with the deduped union of the accounts' AUTHENTICATED catalogs, recomputed on every provider reload - poll until it carries models, since the reload that fills it fires when the first account's probe lands.
        const fresh = await poll(
          async () => {
            const { json } = await isoFetch(server, "/api/model")
            return json.data.some((model) => model.providerID === "mistral-vibe" && model.id.startsWith("auto/"))
              ? json.data
              : undefined
          },
          { label: "the auto/ namespace's union models", timeoutMs: 90_000 },
        )
        const auto = fresh.filter((model) => model.providerID === "mistral-vibe" && model.id.startsWith("auto/"))
        const autoTails = auto.map((model) => model.id.slice("auto/".length))
        const firstIds = fresh
          .filter((model) => model.providerID === "mistral-vibe" && model.id.startsWith(`${primary.slug}/`))
          .map((model) => model.id.slice(`${primary.slug}/`.length))
        const secondTails = fresh
          .filter((model) => model.providerID === "mistral-vibe" && model.id.startsWith(`${secondary.slug}/`))
          .map((model) => model.id.slice(`${secondary.slug}/`.length))
        const configuredTails = [...firstIds, ...secondTails]
        assert.ok(auto.length > 0, "the auto route must register its union with the two-account config")
        assert.equal(new Set(autoTails).size, autoTails.length, "the auto union must list no duplicate raw model ids")
        const missing = firstIds.filter((id) => !autoTails.includes(id))
        assert.deepEqual(
          missing,
          [],
          `the auto union must carry every model of the first account (missing: ${missing.join(", ")})`,
        )
        const foreign = autoTails.filter((id) => !configuredTails.includes(id))
        assert.deepEqual(
          foreign,
          [],
          `the auto union must draw only from the configured accounts (foreign: ${foreign.join(", ")})`,
        )
        const namespaces = [
          ...new Set(
            fresh
              .filter((model) => model.providerID === "mistral-vibe" && model.id.includes("/"))
              .map((model) => model.id.slice(0, model.id.indexOf("/"))),
          ),
        ]
        assert.deepEqual(
          namespaces,
          [...namespaces].filter(
            (namespace) => namespace === "auto" || namespace === primary.slug || namespace === secondary.slug,
          ),
          `only the configured namespaces appear (got: ${namespaces.join(", ")})`,
        )

        // On a poll timeout, surface the turn's observable state (message types, model ids, text snippets, the idle outcome - never usage or cost figures) so a stalled or errored completion reports its real cause.
        const sessionState = async (session) => {
          const { json } = await isoFetch(server, `/api/session/${session}/message?limit=10`)
          return (json.data ?? [])
            .map((message) => {
              if (message.type === "assistant") {
                const text = (message.content ?? [])
                  .filter((part) => part.type === "text")
                  .map((part) => part.text)
                  .join("")
                return `assistant(model=${message.model?.providerID}/${message.model?.id}, text=${JSON.stringify(text.slice(0, 80))})`
              }
              if (message.type === "idle") return `idle(outcome=${message.outcome})`
              return message.type
            })
            .join(" | ")
        }

        // A real completion through the first account's NAMESPACED model: session -> model switch -> prompt -> assistant answer - the all-named reference (<slug>/<model>) survives the whole turn.
        const created = await isoFetch(server, "/api/session", {
          method: "POST",
          body: JSON.stringify({ title: "isolated pre-release e2e" }),
          headers: { "Content-Type": "application/json" },
        })
        assert.equal(created.status, 200)
        const sessionID = created.json.data?.id
        assert.ok(sessionID, `session creation returned: ${JSON.stringify(created.json).slice(0, 200)}`)
        try {
          const model = fresh.find(
            (entry) => entry.providerID === "mistral-vibe" && entry.id.startsWith(`${primary.slug}/`),
          )
          assert.ok(model, "the first account must serve a namespaced model id")
          const switched = await isoFetch(server, `/api/session/${sessionID}/model`, {
            method: "POST",
            body: JSON.stringify({ model: { id: model.id, providerID: model.providerID } }),
            headers: { "Content-Type": "application/json" },
          })
          assert.ok(switched.status < 300, `switchModel failed (${switched.status})`)
          const prompted = await isoFetch(server, `/api/session/${sessionID}/prompt`, {
            method: "POST",
            body: JSON.stringify({ text: "Reply with exactly OK and nothing else.", agent: "build" }),
            headers: { "Content-Type": "application/json" },
          })
          assert.equal(prompted.status, 200, `prompt failed: ${JSON.stringify(prompted.json).slice(0, 200)}`)
          const answer = await poll(
            async () => {
              const { json } = await isoFetch(server, `/api/session/${sessionID}/message?limit=10`)
              const assistant = json.data.find((message) => message.type === "assistant")
              if (!assistant) return undefined
              const text = (assistant.content ?? [])
                .filter((part) => part.type === "text")
                .map((part) => part.text)
                .join("")
              return text.trim() ? { assistant, text } : undefined
            },
            { label: "isolated assistant answer", timeoutMs: 240_000 },
          ).catch(async (error) => {
            throw new Error(`${error.message}; session state: ${await sessionState(sessionID)}`)
          })
          assert.ok(answer.text.length > 0, "the isolated server must produce an assistant answer")
          assert.equal(answer.assistant.model?.providerID, "mistral-vibe")
          assert.ok(
            (answer.assistant.model?.id ?? "").startsWith(`${primary.slug}/`),
            `the account-namespaced reference must survive the turn end to end, got: ${answer.assistant.model?.id}`,
          )
        } finally {
          await isoFetch(server, `/api/session/${sessionID}`, { method: "DELETE" })
        }

        // ONE real completion through the auto route: the namespaced auto/ reference rides the ONE provider, the selector picks the serving account (whichever ranks - the assertion is only that it succeeds), proving the live chain registration -> union catalog -> parseModelRef at the single hook -> selection -> the selected account's bridge -> result.
        const createdAuto = await isoFetch(server, "/api/session", {
          method: "POST",
          body: JSON.stringify({ title: "isolated auto-route e2e" }),
          headers: { "Content-Type": "application/json" },
        })
        assert.equal(createdAuto.status, 200)
        const autoSessionID = createdAuto.json.data?.id
        assert.ok(autoSessionID, `session creation returned: ${JSON.stringify(createdAuto.json).slice(0, 200)}`)
        try {
          const autoModel = auto[0]
          const switchedAuto = await isoFetch(server, `/api/session/${autoSessionID}/model`, {
            method: "POST",
            body: JSON.stringify({ model: { id: autoModel.id, providerID: autoModel.providerID } }),
            headers: { "Content-Type": "application/json" },
          })
          assert.ok(switchedAuto.status < 300, `switchModel to the auto route failed (${switchedAuto.status})`)
          const promptedAuto = await isoFetch(server, `/api/session/${autoSessionID}/prompt`, {
            method: "POST",
            body: JSON.stringify({ text: "Reply with exactly OK and nothing else.", agent: "build" }),
            headers: { "Content-Type": "application/json" },
          })
          assert.equal(promptedAuto.status, 200, `prompt failed: ${JSON.stringify(promptedAuto.json).slice(0, 200)}`)
          const autoAnswer = await poll(
            async () => {
              const { json } = await isoFetch(server, `/api/session/${autoSessionID}/message?limit=10`)
              const assistant = json.data.find((message) => message.type === "assistant")
              if (!assistant) return undefined
              const text = (assistant.content ?? [])
                .filter((part) => part.type === "text")
                .map((part) => part.text)
                .join("")
              return text.trim() ? { assistant, text } : undefined
            },
            { label: "isolated auto-route answer", timeoutMs: 240_000 },
          ).catch(async (error) => {
            throw new Error(`${error.message}; session state: ${await sessionState(autoSessionID)}`)
          })
          assert.ok(autoAnswer.text.length > 0, "the auto route must produce an assistant answer")
          assert.equal(
            autoAnswer.assistant.model?.providerID,
            "mistral-vibe",
            "the auto reference rides the one provider",
          )
          assert.equal(autoAnswer.assistant.model?.id, autoModel.id, "the namespaced auto reference survives the turn")
          // The turn must settle without an error outcome - the finish signal.
          const autoIdle = await poll(
            async () => {
              const { json } = await isoFetch(server, `/api/session/${autoSessionID}/message?limit=10`)
              return json.data[0]?.type === "idle" ? json.data[0] : undefined
            },
            { label: "auto-route session idle", timeoutMs: 60_000 },
          )
          assert.equal(
            autoIdle.outcome,
            "succeeded",
            `the auto-route turn must succeed: ${JSON.stringify(autoIdle).slice(0, 200)}`,
          )
        } finally {
          await isoFetch(server, `/api/session/${autoSessionID}`, { method: "DELETE" })
        }
      },
    )
  },
)

test("a callback failure inside the isolated harness propagates (never masked by the cleanup)", options, async () => {
  await assert.rejects(
    withIsolatedServer({}, async () => {
      throw new Error("harness-failure-propagation-probe")
    }),
    /harness-failure-propagation-probe/,
  )
})
