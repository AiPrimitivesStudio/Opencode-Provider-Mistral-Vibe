"""Unit tests for bridge.py's account-models merge. Run by unit.bridge-models.test.mjs."""

import asyncio
import importlib.util
import logging
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
BRIDGE = os.path.normpath(os.path.join(HERE, "..", "src", "bridge.py"))

failures = []


def check(name, condition, detail=""):
    status = "PASS" if condition else "FAIL"
    print(f"{status} {name}" + ("" if condition or detail == "" else f": {detail}"))
    if not condition:
        failures.append(name)


def main():
    spec = importlib.util.spec_from_file_location("bridge_under_test_models", BRIDGE)
    bridge = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(bridge)

    from vibe.core.model_catalog.models import ModelCatalogEntry

    def catalog_entry(model_id, aliases=()):
        return ModelCatalogEntry(id=model_id, label=model_id, aliases=list(aliases))

    # 1. The denylist: known non-chat families never count as chat-capable,
    #    wherever the family token sits in the id. The denylist is a heuristic
    #    and extendable - a new non-chat family extends it by one token.
    non_chat = [
        "mistral-embed-2312",
        "mistral-ocr-latest",
        "mistral-moderation-latest",
        "codestral-fim-latest",
        "voxtral-small-latest",
        "voxtral-mini-transcribe-realtime-2602",
        "mistral-transcribe-audio-latest",
        "mistral-tts-latest",
        "embed-3",
    ]
    for model_id in non_chat:
        check(
            f"denylist excludes the non-chat family {model_id}",
            bridge.is_chat_capable_model_id(model_id) is False,
            model_id,
        )
    chat = [
        "zai-glm-5-4",
        "zai-glm-5-3-flash",
        "mistral-large-2512",
        "ministral-8b-latest",
        "magistral-small-latest",
        "codestral-2512",
        "devstral-small-latest",
        "glm-5-latest",
        "pixtral-large-latest",
    ]
    for model_id in chat:
        check(
            f"denylist keeps the chat model {model_id}",
            bridge.is_chat_capable_model_id(model_id) is True,
            model_id,
        )

    # 2. The /v1/models payload parse: distinct ids in serve order, tolerant
    #    of every malformed shape - a malformed payload never raises.
    payload = {"object": "list", "data": [{"id": "zai-glm-5-4"}, {"id": "mistral-large-2512"}, {"id": "zai-glm-5-4"}]}
    check(
        "account ids extracted in serve order, deduplicated",
        bridge.extract_account_model_ids(payload) == ["zai-glm-5-4", "mistral-large-2512"],
        bridge.extract_account_model_ids(payload),
    )
    ragged = {"data": [{"object": "model"}, {"id": 42}, {"id": "keep"}, {"id": None}]}
    check(
        "entries without a string id are skipped",
        bridge.extract_account_model_ids(ragged) == ["keep"],
        bridge.extract_account_model_ids(ragged),
    )
    check("a non-list data field yields no ids", bridge.extract_account_model_ids({"data": "nope"}) == [])
    check("a payload without data yields no ids", bridge.extract_account_model_ids({"object": "list"}) == [])
    check("a non-dict payload yields no ids", bridge.extract_account_model_ids("nope") == [])

    # 3. The merge: coverage (id AND alias AND already-offered), the denylist
    #    and the conservative CATALOG-SHAPED entries. The merged entries must
    #    appear in what apply_model_catalog receives, so the suite drives the
    #    real catalog machinery: the entry must parse as a ModelCatalogEntry,
    #    survive the cache round-trip (what the completion path re-reads) and
    #    map through the catalog layer's own payload builder into a runnable
    #    model config - the surfaced model must COMPLETE, not just list.
    catalog = [
        catalog_entry("zai-glm-5-3-flash"),
        catalog_entry("mistral-large-4-0", ["mistral-large-2512", "mistral-large-latest"]),
        catalog_entry("codestral-2512"),
    ]
    account_ids = [
        "zai-glm-5-3-flash",  # a catalog id: covered
        "mistral-large-2512",  # a catalog ALIAS: covered
        "mistral-large-latest",  # a catalog alias: covered
        "codestral-2512",  # a catalog id: covered
        "voxtral-small-latest",  # a non-chat family: excluded
        "mistral-embed-2312",  # a non-chat family: excluded
        "mistral-large-4-0",  # not in the catalog, but already offered: never duplicated
        "zai-glm-5-4",  # an uncovered chat model: MERGED
        "ministral-8b-latest",  # an uncovered chat model: MERGED
    ]
    merged = bridge.merge_account_models(catalog, account_ids, offered_ids=("mistral-large-4-0",))
    check(
        "only the uncovered chat-capable ids merge",
        [entry["id"] for entry in merged] == ["zai-glm-5-4", "ministral-8b-latest"],
        merged,
    )
    check(
        "an id that is an alias of a catalog model is NOT merged",
        all(entry["id"] != "mistral-large-2512" for entry in merged),
        merged,
    )
    first = merged[0]
    check(
        "the merged entry is the exact conservative catalog shape",
        first
        == {
            "id": "zai-glm-5-4",
            "label": "zai-glm-5-4",
            "aliases": [],
            "max_context_length": None,
            "parameters": {"reasoning": ["off"]},
            "capabilities": {"completion_chat": True, "function_calling": True, "vision": False},
        },
        first,
    )

    # The conservative facts must survive the REAL machinery the call site
    # drives: the tolerant parse, the on-disk cache round-trip and the catalog
    # layer's payload mapping (which drops entries without function calling
    # and would crash on an empty reasoning set - hence the "off" level).
    from vibe.core.model_catalog.models import parse_model_catalog_response

    parsed = parse_model_catalog_response({"models": merged})
    check(
        "the merged entries survive the real catalog parse",
        parsed is not None and [entry.id for entry in parsed.models] == ["zai-glm-5-4", "ministral-8b-latest"],
        parsed,
    )
    reread = parse_model_catalog_response(parsed.model_dump(mode="json"))
    check(
        "the merged entries survive the cache round-trip",
        reread is not None and [entry.id for entry in reread.models] == ["zai-glm-5-4", "ministral-8b-latest"],
        reread,
    )

    from vibe.core.config.layers.model_catalog import _catalog_model_payload

    payload = _catalog_model_payload(reread.models[0])
    check(
        "the merged entry maps to the exact runnable config payload",
        payload
        == {
            "name": "zai-glm-5-4",
            "provider": "mistral",
            "alias": "zai-glm-5-4",
            "display_name": "zai-glm-5-4",
            "supports_images": False,
            "max_context_length": None,
            "temperature": 0.2,
            "thinking_levels": ["off"],
            "thinking": "off",
            "auto_compact_threshold": None,
            "requires": None,
        },
        payload,
    )
    check(
        "the mapped payload is a valid ModelConfig (the entry seeds a runnable model)",
        payload is not None,
        payload,
    )

    junky = bridge.merge_account_models(catalog, [42, None, "", "zai-glm-5-4", "zai-glm-5-4"])
    check(
        "junk and duplicate ids never merge twice",
        [entry["id"] for entry in junky] == ["zai-glm-5-4"],
        junky,
    )
    check("an empty account list merges nothing", bridge.merge_account_models(catalog, []) == [])
    check(
        "an empty catalog covers nothing (every chat id merges)",
        [entry["id"] for entry in bridge.merge_account_models([], ["zai-glm-5-4"])] == ["zai-glm-5-4"],
    )

    # 4. The /v1/models fetch is fail-open: any failure logs the REAL cause
    #    (redacted) and returns [] - the catalog emits unchanged, never an
    #    error crosses the wire because the account list did not load.
    class _Capture(logging.Handler):
        def __init__(self):
            super().__init__()
            self.records = []

        def emit(self, record):
            self.records.append(record)

    original_request = bridge._account_models_request

    async def failing_request(api_base, credential):
        raise ConnectionError("getaddrinfo failed for api.mistral.ai")

    bridge._account_models_request = failing_request
    capture = _Capture()
    vibe_logger = logging.getLogger("vibe")
    vibe_logger.addHandler(capture)
    try:
        ids = asyncio.run(bridge.fetch_account_model_ids("https://api.mistral.ai/v1", "credential"))
    finally:
        bridge._account_models_request = original_request
        vibe_logger.removeHandler(capture)
    check("a failed account fetch yields no ids (fail-open)", ids == [], ids)
    messages = [record.getMessage() for record in capture.records]
    check(
        "a failed account fetch logs the real cause",
        any("getaddrinfo failed" in message for message in messages),
        messages,
    )
    check(
        "a failed account fetch names the exception type",
        any("ConnectionError" in message for message in messages),
        messages,
    )
    check(
        "a failed account fetch states the catalog emits unchanged",
        any("catalog emits unchanged" in message for message in messages),
        messages,
    )

    async def malformed_request(api_base, credential):
        return {"data": "not a list"}

    bridge._account_models_request = malformed_request
    capture_malformed = _Capture()
    vibe_logger.addHandler(capture_malformed)
    try:
        ids_malformed = asyncio.run(bridge.fetch_account_model_ids("https://api.mistral.ai/v1", "credential"))
    finally:
        bridge._account_models_request = original_request
        vibe_logger.removeHandler(capture_malformed)
    check("a malformed account payload yields no ids and no error", ids_malformed == [], ids_malformed)

    requested = []

    async def ok_request(api_base, credential):
        requested.append((api_base, credential))
        return {"object": "list", "data": [{"id": "zai-glm-5-4"}, {"id": "voxtral-mini-tts-latest"}]}

    bridge._account_models_request = ok_request
    try:
        ids_ok = asyncio.run(bridge.fetch_account_model_ids("https://api.mistral.ai/v1/", "credential"))
    finally:
        bridge._account_models_request = original_request
    check(
        "the fetch calls the request seam with the api base and credential it was given",
        requested == [("https://api.mistral.ai/v1/", "credential")],
        requested,
    )
    check(
        "the account ids pass through the tolerant parse (the denylist belongs to the merge)",
        ids_ok == ["zai-glm-5-4", "voxtral-mini-tts-latest"],
        ids_ok,
    )
    check(
        "the account list url is {api_base}/models with the trailing slash normalized",
        bridge.account_models_url("https://api.mistral.ai/v1/") == "https://api.mistral.ai/v1/models",
        bridge.account_models_url("https://api.mistral.ai/v1/"),
    )
    check(
        "an api base without a trailing slash builds the same url",
        bridge.account_models_url("https://api.mistral.ai/v1") == "https://api.mistral.ai/v1/models",
    )

    if failures:
        print(f"FAILED: {len(failures)}")
        sys.exit(1)
    print("ALL PASS")


if __name__ == "__main__":
    main()
