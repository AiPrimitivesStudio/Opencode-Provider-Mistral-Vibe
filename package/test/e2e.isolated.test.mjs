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

      // The un-onboarded account has no credential store yet: its catalog is
      // empty, so its provider is pruned from the model list until the
      // onboarding harvest lands its credential (pin the current behavior;
      // the /opencode-mistral-vibe-login flow materializes it afterwards).
      const work = models.json.data.filter((model) => model.providerID === "mistral-vibe-alpha")
      assert.equal(work.length, 0, "an un-onboarded account has no models until its credential exists")

      const connection = await isoFetch(server, "/api/integration/mistral-vibe")
      assert.equal(connection.status, 200)
      const healthy = (connection.json.data.connections ?? []).filter((entry) => !entry.status)
      assert.ok(healthy.length > 0, "the default account's connection must be healthy")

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
          { label: "isolated assistant answer", timeoutMs: 120_000 },
        )
        assert.ok(answer.text.length > 0, "the isolated server must produce an assistant answer")
        assert.equal(answer.assistant.model?.providerID, "mistral-vibe")
      } finally {
        await isoFetch(server, `/api/session/${sessionID}`, { method: "DELETE" })
      }
    },
  )
})
