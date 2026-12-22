# T3 Code timeline projection (upstream record)

- Upstream: https://github.com/pingdotgg/t3code
- Fixed revision: `59c38681cac474c9e627559c501ee8d7d59e6ed5`
- Ported files:
  - `apps/web/src/components/chat/MessagesTimeline.logic.ts` → `./messages-timeline.logic.ts`
  - `apps/web/src/components/chat/MessagesTimeline.logic.test.ts` → `./MessagesTimeline.logic.parity.spec.ts`
  - `apps/web/src/components/chat/MessagesTimeline.active-tools.test.ts` → `./MessagesTimeline.active-tools.parity.spec.ts`
- Source hashes (provided with #1165 P3 slice A, verified before editing):
  - logic: `d3efc1b33a8553663f839357372be7775aadca03faf7d91059ce6e9516824c69`
  - logic test: `b8d9895be4d8cd372394bcb4c2acfc74fc95891dd474a9d04ca3bf2f881b9bd6`
  - active-tools test: `dc09273e5183257b619fa898b7b1e452a38a7898ae4182dfab9bbe2c8da31720`
- License: MIT (Copyright (c) 2026 T3 Tools Inc.), reproduced below and in the repository `THIRD_PARTY_NOTICES.md`.

## Scope of this copy

This record covers only the timeline projection files listed above, all at the
fixed revision `59c38681cac474c9e627559c501ee8d7d59e6ed5`. The same directory
also holds ports from other revisions and MemoFlow-only boundary adapters (for
example `thread-find*.ts` and `thread-search.ts` from `e783df705` and
`1019012e5`, `chat-items-to-timeline.ts`, and the `messages-timeline-*.ts`
helpers); those are recorded at their own revisions in `THIRD_PARTY_NOTICES.md`
and are not described by the fixed revision above. Client-runtime ports that
previously lived under `packages/ai-ui/src/t3-parity/` were later moved to
`packages/ai-client/` (see #1718 Slice 1), so this file does not cover them.

The projection is copied as a framework-free TypeScript module, not as React
views. Input types are reduced to the fields the projection reads; T3-only
product capabilities are adapters or explicitly out of scope. The exact
function/test mapping and differences are recorded in
`docs/internals/ai-chat-t3-port-map.md` §8.

## MIT license

```text
MIT License

Copyright (c) 2026 T3 Tools Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
