import assert from "node:assert/strict"
import { test } from "node:test"
import { opencodeFetch, poll } from "./helpers.mjs"

// End-to-end acceptance: through the running opencode server (the same service
// the user's sessions use), the single mistral-vibe provider must expose the
// authenticated model catalog - every account's models namespaced
// <slug>/<model> inside the ONE provider (the settled v2.0.0 design) - and
// answer a real prompt on one of those namespaced models. Account names are
// machine-specific, so every assertion discovers them dynamically: no
// account slug is ever hardcoded here.

// Pick a cheap namespaced model for the prompt: prefer the small flash
// models, fall back to whatever the server actually exposes.
const pickPromptModel = (models) =>
  models.find((model) => /\/(mistral-5-0-nano|glm-5-3-flash)$/.test(model.id)) ??
  models.find((model) => /\/(mistral-5-0-flash|mistral-small-latest)$/.test(model.id)) ??
  models[0]

test("server exposes the full authenticated mistral-vibe catalog, namespaced per account", async () => {
  const { status, json } = await opencodeFetch("/api/model")
  assert.equal(status, 200)
  const models = json.data.filter((model) => model.providerID === "mistral-vibe")
  assert.ok(models.length >= 5, `expected >=5 mistral-vibe models on the server, got ${models.length}`)
  // Every model id is namespaced <slug>/<model> - accounts live inside the
  // ONE provider, and no bare (pre-namespacing) id is ever exposed.
  for (const model of models) assert.match(model.id, /^[^/]+\/.+$/, `model id must be namespaced, got ${model.id}`)
  assert.ok(
    models.some((model) => /\/zai-glm-5-3-flash$/.test(model.id)),
    "the catalog includes the flash model under at least one account namespace",
  )
})

test("at least one mistral-vibe account connection is healthy (not needs_auth)", async () => {
  const { status, json } = await opencodeFetch("/api/integration")
  assert.equal(status, 200)
  // One integration per account: mistral-vibe-<slug> (plus opencode's own
  // stock "mistral" entry, which is not ours).
  const ours = json.data.filter(
    (integration) => integration.id === "mistral-vibe" || integration.id.startsWith("mistral-vibe-"),
  )
  assert.ok(ours.length > 0, "the mistral-vibe integrations are registered")
  const healthy = ours.flatMap((integration) => integration.connections ?? []).filter((c) => !c.status)
  assert.ok(
    healthy.length > 0,
    `expected a healthy (non needs_auth) connection, got: ${JSON.stringify(
      ours.map((i) => ({ id: i.id, connections: i.connections })),
    ).slice(0, 300)}`,
  )
})

test("a prompt through the server gets an assistant answer", async () => {
  // Fresh session so the test never touches the user's existing sessions.
  const created = await opencodeFetch("/api/session", {
    method: "POST",
    body: { title: "mistral-vibe plugin e2e test" },
  })
  assert.equal(created.status, 200, `session creation failed: ${JSON.stringify(created.json).slice(0, 200)}`)
  const sessionID = created.json.data?.id ?? created.json.data?.sessionID ?? created.json.data?.id
  assert.ok(sessionID, `could not read session id from response: ${JSON.stringify(created.json).slice(0, 300)}`)
  try {
    // A real namespaced model from the live catalog, discovered dynamically.
    const catalog = await opencodeFetch("/api/model")
    const models = catalog.json.data.filter((model) => model.providerID === "mistral-vibe")
    assert.ok(models.length > 0, "no mistral-vibe models on the server - nothing to switch to")
    const model = pickPromptModel(models)
    const switched = await opencodeFetch(`/api/session/${sessionID}/model`, {
      method: "POST",
      body: { model: { id: model.id, providerID: "mistral-vibe" } },
    })
    assert.ok(
      switched.status < 300,
      `switchModel failed (${switched.status}): ${JSON.stringify(switched.json).slice(0, 200)}`,
    )

    const prompt = await opencodeFetch(`/api/session/${sessionID}/prompt`, {
      method: "POST",
      body: { text: "Reply with exactly OK and nothing else.", agent: "build" },
    })
    assert.equal(prompt.status, 200, `prompt failed: ${JSON.stringify(prompt.json).slice(0, 300)}`)

    // Wait for the assistant turn to finish with text.
    const answer = await poll(
      async () => {
        const { json } = await opencodeFetch(`/api/session/${sessionID}/message?limit=10`)
        const messages = json.data
        const assistant = messages.find((message) => message.type === "assistant")
        if (!assistant) return undefined
        const text = (assistant.content ?? [])
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("")
        return text.trim() ? { assistant, text } : undefined
      },
      { label: "assistant answer", timeoutMs: 120_000 },
    )
    assert.ok(answer.text.length > 0, "assistant message must contain text")
    assert.equal(answer.assistant.model?.providerID, "mistral-vibe")
    assert.equal(answer.assistant.model?.id, model.id, "the answer came from the namespaced model we picked")

    // The session must settle without an error outcome.
    const idle = await poll(
      async () => {
        const { json } = await opencodeFetch(`/api/session/${sessionID}/message?limit=10`)
        const messages = json.data
        const latest = messages[0]
        return latest?.type === "idle" ? latest : undefined
      },
      { label: "session idle", timeoutMs: 60_000 },
    )
    assert.equal(idle.outcome, "succeeded", `session must end succeeded, got: ${JSON.stringify(idle).slice(0, 200)}`)
  } finally {
    await opencodeFetch(`/api/session/${sessionID}`, { method: "DELETE" })
  }
})
