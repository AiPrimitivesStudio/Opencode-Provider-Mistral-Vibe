import assert from "node:assert/strict"
import { test } from "node:test"
import { existsSync } from "node:fs"
import { withIsolatedServer, isoFetch, openCodeBinary } from "./isolated.mjs"
import { poll } from "./helpers.mjs"

// PRE-RELEASE e2e: the working-tree plugin runs in its own throwaway opencode
// server (never the live install - the user's running sessions are not
// touched), proving the full path before any PR or release: staging,
// discovery, setup, the real credential, the real pinned runtime, the real
// bridge, a real completion. Requires the opencode CLI locally
// (OPENCODE_TEST_CLI overrides its path); skipped with a clear reason when
// the CLI is unavailable so CI (no CLI) still passes the rest of the suite.

const skip = !process.env.OPENCODE_TEST_CLI && !existsSync(openCodeBinary())
const options = { skip: skip ? "opencode CLI not available - isolated e2e needs a local opencode" : false }

test("the staged plugin registers and answers a real completion in an isolated server", options, async () => {
  await withIsolatedServer(
    {
      // Two accounts: the default (the real login) plus an un-onboarded one -
      // the exact multi-account config this release ships.
      accounts: [{ name: "Mistral Vibe", main: true }, { name: "Alpha" }],
    },
    async (server) => {
      const models = await isoFetch(server, "/api/model")
      assert.equal(models.status, 200)
      const ours = models.json.data.filter((model) => model.providerID === "mistral-vibe")
      assert.ok(ours.length > 0, "the staged plugin's default account must register its models")

      // The Work account's live auth state is machine- and time-dependent: a missing or stale credential leaves its provider pruned from the model list, a working one lists its catalog. No Work-specific models are asserted; the invariant that holds either way - the auto union draws only from the configured accounts - is asserted with the derived auto provider below.

      const connection = await isoFetch(server, "/api/integration/mistral-vibe")
      assert.equal(connection.status, 200)
      const healthy = (connection.json.data.connections ?? []).filter((entry) => !entry.status)
      assert.ok(healthy.length > 0, "the default account's connection must be healthy")

      // The derived auto provider (2+ accounts): registered with the deduped union of the accounts' AUTHENTICATED catalogs, recomputed on every provider reload - poll until it carries models, since the reload that fills it fires when the first account's probe lands.
      const modelList = await poll(
        async () => {
          const { json } = await isoFetch(server, "/api/model")
          return json.data.some((model) => model.providerID === "mistral-vibe-auto") ? json.data : undefined
        },
        { label: "the derived mistral-vibe-auto provider's union models", timeoutMs: 90_000 },
      )
      const auto = modelList.filter((model) => model.providerID === "mistral-vibe-auto")
      const autoIds = auto.map((model) => model.id)
      const defaultIds = modelList.filter((model) => model.providerID === "mistral-vibe").map((model) => model.id)
      const workIds = modelList.filter((model) => model.providerID === "mistral-vibe-alpha").map((model) => model.id)
      assert.ok(auto.length > 0, "the derived auto provider must register with the two-account config")
      assert.equal(new Set(autoIds).size, autoIds.length, "the auto union must list no duplicate model ids")
      const missing = defaultIds.filter((id) => !autoIds.includes(id))
      assert.deepEqual(
        missing,
        [],
        `the auto union must carry every model of the default provider (missing: ${missing.join(", ")})`,
      )
      const foreign = autoIds.filter((id) => !defaultIds.includes(id) && !workIds.includes(id))
      assert.deepEqual(
        foreign,
        [],
        `the auto union must draw only from the configured accounts (foreign: ${foreign.join(", ")})`,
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

      // A real completion through the staged plugin: session -> model switch
      // -> prompt -> assistant answer on the default account.
      const created = await isoFetch(server, "/api/session", {
        method: "POST",
        body: JSON.stringify({ title: "isolated pre-release e2e" }),
        headers: { "Content-Type": "application/json" },
      })
      assert.equal(created.status, 200)
      const sessionID = created.json.data?.id
      assert.ok(sessionID, `session creation returned: ${JSON.stringify(created.json).slice(0, 200)}`)
      try {
        const model = ours[0]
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
      } finally {
        await isoFetch(server, `/api/session/${sessionID}`, { method: "DELETE" })
      }

      // ONE real completion through the auto provider: the selector picks the serving account (whichever ranks - the assertion is only that it succeeds), proving the live chain registration -> union catalog -> selection -> the selected account's bridge -> result.
      const createdAuto = await isoFetch(server, "/api/session", {
        method: "POST",
        body: JSON.stringify({ title: "isolated auto-provider e2e" }),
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
        assert.ok(switchedAuto.status < 300, `switchModel to the auto provider failed (${switchedAuto.status})`)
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
          { label: "isolated auto-provider answer", timeoutMs: 240_000 },
        ).catch(async (error) => {
          throw new Error(`${error.message}; session state: ${await sessionState(autoSessionID)}`)
        })
        assert.ok(autoAnswer.text.length > 0, "the auto provider must produce an assistant answer")
        assert.equal(autoAnswer.assistant.model?.providerID, "mistral-vibe-auto")
        assert.equal(autoAnswer.assistant.model?.id, autoModel.id)
        // The turn must settle without an error outcome - the finish signal.
        const autoIdle = await poll(
          async () => {
            const { json } = await isoFetch(server, `/api/session/${autoSessionID}/message?limit=10`)
            return json.data[0]?.type === "idle" ? json.data[0] : undefined
          },
          { label: "auto-provider session idle", timeoutMs: 60_000 },
        )
        assert.equal(
          autoIdle.outcome,
          "succeeded",
          `the auto-provider turn must succeed: ${JSON.stringify(autoIdle).slice(0, 200)}`,
        )
      } finally {
        await isoFetch(server, `/api/session/${autoSessionID}`, { method: "DELETE" })
      }
    },
  )
})

test("a callback failure inside the isolated harness propagates (never masked by the cleanup)", options, async () => {
  await assert.rejects(
    withIsolatedServer({}, async () => {
      throw new Error("harness-failure-propagation-probe")
    }),
    /harness-failure-propagation-probe/,
  )
})
