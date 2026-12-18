# T3 parity reference assets

Source: https://github.com/pingdotgg/t3code/tree/59c38681cac474c9e627559c501ee8d7d59e6ed5 (MIT; LICENSE alongside this file).

This is an **incomplete P1 import**, not a completed parity gate. The canonical execution ledger is `docs/internals/ai-chat-t3-port-map.md`.

## Reproduce

From the MemoFlow repository root, after installing upstream dependencies:

```sh
flock -n "$XDG_RUNTIME_DIR/memoflow-heavy.lock" node packages/ai-ui/tests/t3-parity/adapters/export-reference.mjs /home/baker/projects/t3code
pnpm exec vitest run --config packages/ai-ui/vitest.config.ts packages/ai-ui/tests/t3-parity/adapters/compare.test.mjs --maxWorkers=1
flock -n "$XDG_RUNTIME_DIR/memoflow-heavy.lock" pnpm exec vitest run --project ai packages/ai/src/server/t3-engine/drivers/codex/driver.spec.ts -t 'retains Codex reasoning parts' --maxWorkers=1
```

The exporter verifies upstream HEAD, obtains test source with `git show` at the pinned SHA, instruments temporary sibling test files, runs the original assertions and removes those files. It never edits upstream tracked files. No MemoFlow output supplies expected values. A nonzero upstream exit invalidates exports from that invocation.

`expected/` holds all captured projection invocations from four original test cases, including expanded/collapsed inputs. Sets use `{ "$set": [...] }`. These are original projection results, **not yet consumed by a MemoFlow projection test**. The empty `fixtures/` directory reserves UI input assets; adapter input and expected files have one authority under `packages/ai/src/server/t3-engine/__fixtures__/`.

## Privacy and normalization

Adapter exports select public summary parts by decoding the original item identity's `summary` stream marker. No content-stream text is exported. Run/turn/item identity, ordinal, text, status and streaming flag remain unnormalized in diagnostic goldens. No dynamic-ID, clock, locale, row-order or whitespace normalization is currently implemented by `compare.mjs`; it compares exact structures and reports the first divergent field. It is not yet a cross-framework semantic normalizer.

The driver assertion currently compares public text and terminal status, uniqueness of ordinals, and ordering before the command. It does not yet assert complete part identity or part indices; this is a remaining P1 gap. The two replay fixtures adapt the public subset of `CodexAdapterV2.test.ts`'s `retains Codex reasoning parts when the turn is %s`: omit content-stream events, content arrays and the raw-only delta-only item; replace native thread/turn IDs with the existing transport harness IDs; replace the outbound handshake with the existing MemoFlow fake child-process handshake. Public incoming deltas, summary indices, command fields and relative event order are retained. These are inline-test-derived fixtures, not byte copies of recorded NDJSON and not real provider traces.

The four negative tests mutate captured reference structures only. They prove detection by the exact comparator, not mutation coverage of production folds, driver indices or Vue labels. No production mutation is committed.

Browser, Vue translations, complete upstream-case classification, original NDJSON imports, runtime replay, desktop harness integration and CI gate remain incomplete. No exception or business difference is inferred from those omissions.
