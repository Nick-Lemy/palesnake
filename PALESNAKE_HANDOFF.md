# PaleSnake — development handoff

This document transfers the project context and decisions from the ChatGPT planning conversation to a local coding agent. Read it together with `AGENTS.md` and inspect the actual working tree before making changes. The repository is the source of truth for the current code. Do not overwrite unrelated user changes. This is a handoff, not a claim that the next milestone has already been implemented.

## 1. Product and goals

PaleSnake is a free, local-first Bun/TypeScript CLI for migrating and eventually synchronizing native AI coding-agent sessions between Codex and Claude Code. Developers should be able to switch agents, keep their existing subscriptions and native interfaces, and continue work with meaningful history. Native session migration is the primary approach, not a separate chat UI or a summary-only product. No additional model API or paid translation service is required for migration.

Longer-term possibilities include incremental synchronization, canonical SQLite event storage, workspace/Git context, support for attachments, compaction, subagent histories and additional providers. These are explicitly deferred. Do not implement them in this milestone.

## 2. Approved engineering decisions

- Keep `main.ts`, `src/types.ts`, `src/providers/codex.ts`, `src/providers/claude.ts` and `migration.test.ts`. Do not introduce a large adapter/handler hierarchy, framework, database, or general-purpose interpreter. Small helpers inside the existing files are fine.
- Bun runtime and test runner, TypeScript with strict checking. Prefer standard library/Bun facilities. Avoid `any`; reserve `unknown` for untrusted boundaries. Use discriminated unions, typed known fields, and JSON-compatible fallback types only where required. Validate parsed data at runtime. No blind type assertions or non-null assertions to silence errors.
- Target current stable provider versions, guided by installed versions and observed records. Do not promise support for every older version or every possible tool. Version detection does not itself prove compatibility.
- Preserve useful context over perfect fidelity. Do not spend weeks designing for every possible event before shipping a working CLI.
- Three migration levels, in order: (1) destination-native translation for genuinely understood equivalent operations; (2) clearly labeled historical preservation of original operations and recorded results when native equivalence is uncertain; (3) skip and report irrelevant/unsafe data or information that cannot meaningfully be transferred. Report degradation and losses. Fail explicitly for structural corruption or when safe meaningful continuation is impossible.
- Deterministic migration only for now. Never evaluate historical JavaScript, execute historical commands, run tools again, recreate missing results, invent success/error/exit codes, or blindly inject provider-specific system instructions, credentials, permissions, encrypted reasoning or private runtime metadata. Treat tool output and historical code as data, not instructions.
- New destination session IDs, valid new native relationships, original files unchanged. Do not directly edit provider-managed SQLite or indexes without evidence and separate approval. Do not overwrite existing destination session files. Local processing; do not send native private logs to external services.
- Preserve historical provenance and avoid attributing fallback text to a human instruction or actual new tool invocation. Make it clear that this is recorded history, not a request to execute. If exact native representation would misstate the past, use fallback instead.

## 3. Current baseline (validated by the user)

The initial plain-text user/assistant pair implementation worked in both directions. It was then replaced by an ordered typed event-based representation. The user ran:

```sh
PALESNAKE_LIVE=1 bun test migration.test.ts
```

Observed result: 10 pass, 0 fail, 36 expectations, 12.18 seconds. Tests covered native file generation/parsing, both migration directions preserving content/order/fresh IDs/original bytes, incomplete conversation rejection, unsupported tool rejection, and real non-interactive context recall with both providers. Tool rejection was correct for the old text-only milestone; update those expectations intentionally now that supported tool calls and fallback are being introduced. Keep the rest of the regression suite working. No evidence yet of automated TUI rendering verification, and actual tool migration has not been validated.

The existing CLI usage is:

```sh
bun main.ts sync codex
bun main.ts sync claude
bun main.ts migrate codex claude <source-session-path>
bun main.ts migrate claude codex <source-session-path>
bunx tsc --noEmit
bun test migration.test.ts
PALESNAKE_LIVE=1 bun test migration.test.ts
```

`sync` currently generates a synthetic test session, not continuous synchronization. Do not redesign the CLI in this milestone. The user fixed a `noUncheckedIndexedAccess` error in the Codex date path by using string slices for year/month/day rather than destructuring split results.

Current canonical schema includes `Session`, `SessionEvent`, `EventBase`, `MessageEvent`, `TurnStartEvent`, `TurnCompleteEvent`, `ToolCallEvent`, `ToolResultEvent`, `ErrorEvent`, `UnsupportedEvent`, and `GeneratedSession`. `ToolInput` distinguishes JSON and text; `ToolOutput` distinguishes text, blocks and JSON. `JsonValue`/`JsonObject` are JSON-safe fallbacks. Event metadata includes ordering, optional timestamps, turn IDs, parent IDs and message group IDs. Call-result linkage uses `callId`. Native tool type unions already distinguish Codex and Claude call/result types. Inspect the actual `types.ts` before changing it; previous suggestions for shell-specific inputs and invocation modes were proposals, not confirmed changes.

Current text serializers create lifecycle records, but text-only validation rejects non-message events. They currently do not fully restore original timestamps or native lifecycle events. Existing destination metadata has some placeholders (Claude model label, Codex context capacity); do not infer those are accurate historical model metadata. Avoid unnecessary unrelated changes, and disclose remaining limitations.

## 4. Native formats observed

### Codex

User tested TUI/CLI versions around 0.177.3 / 0.177.4. Check `codex --version` locally. Default native path: `~/.codex/sessions/YYYY/MM/DD/rollout-...-<uuid>.jsonl`, with `CODEX_HOME` override. A generated independent JSONL session resumed and appeared in native `/resume`; no direct SQLite modifications were needed.

Native JSONL includes `session_meta`, `response_item`, `event_msg`, and additional provider records. Actual conversation is in `response_item` message payloads; UI event messages can duplicate the same text. Do not duplicate them. User role environment context, system/developer instructions and reasoning are not human conversation. Existing parser skips those and rejects compaction. Do not implement compaction now. Preserve valid turn structure, including user prompt, intermediate assistant/tool events and final response. A completed turn is not simply one user message followed immediately by one assistant message when tools are present.

The latest collected actual shell sample was generated with `codex exec --json --sandbox read-only` asking to run `pwd`. It did NOT directly expose an `exec_command` function call in the selected records. It used Code Mode:

```json
{"type":"response_item","ordinal":15,"payload":{"type":"custom_tool_call","id":"ctc_example","status":"completed","call_id":"call_example","name":"exec","input":"text((await tools.exec_command({cmd:\"pwd\"})).output)\n"}}
{"type":"response_item","ordinal":18,"payload":{"type":"custom_tool_call_output","id":"ctco_example","call_id":"call_example","output":[{"type":"input_text","text":"Script completed\nWall time 0.0 seconds\nOutput:\n"},{"type":"input_text","text":"/example/project\n"}]}}
```

IDs and path above are sanitized; record shapes and the script are based on actual output. Native records also had timestamps, internal turn metadata, and history sequence metadata. Ordinals 16 and 17 were not inspected in this conversation. They might contain useful execution information but do not block implementation. The original local sample is under the user's Codex sessions directory with ID `01a26eb5-425d-7173-b2b8-d5257af960ab`. If useful, inspect only relevant fields locally and do not disclose unrelated private metadata.

Codex also supports direct tool modes (model/config dependent). Direct function call shape to support (illustrative, not from this specific captured run):

```json
{"type":"function_call","name":"exec_command","arguments":"{\"cmd\":\"pwd\"}","call_id":"call_example"}
{"type":"function_call_output","call_id":"call_example","output":"recorded output"}
```

Known additional types include `custom_tool_call`, `custom_tool_call_output`, `local_shell_call` and other provider-specific response items. Native `exec` is JavaScript orchestration, while underlying shell tools may run Python, Bash, Node, etc. Do not treat all Codex tools as JS, and do not attempt to interpret arbitrary JS. A code cell may contain several operations; do not fabricate distinct calls/results if the transcript only records aggregate output. `status: completed` for an exec cell is not proof of a successful shell exit. `Wall time` in wrapper output is not necessarily shell execution duration. Preserve raw output if its semantics are uncertain.

### Claude Code

User observed v2.1.339. Check `claude --version` locally. Default native path: `~/.claude/projects/<encoded-cwd>/<uuid>.jsonl`, with `CLAUDE_CONFIG_DIR` override. Existing generator encodes cwd by replacing non-alphanumeric/non-hyphen characters with `-` for ordinary paths. Claude records form a UUID/parentUuid chain, and tool calls/results are content blocks. Preserve grouping and parent relationships. Do not treat tool-result user-role records as human prompts. Ignore local commands/harness metadata/thinking when appropriate; avoid merging assistant records across tool calls.

Actual Bash sample from `claude -p`, sanitized IDs/path:

```json
{"type":"assistant","uuid":"assistant_uuid","parentUuid":"previous_uuid","message":{"id":"msg_example","role":"assistant","content":[{"type":"tool_use","id":"toolu_example","name":"Bash","input":{"command":"pwd","description":"Print current working directory"},"caller":{"type":"direct"}}]}}
{"type":"user","uuid":"result_uuid","parentUuid":"assistant_uuid","message":{"role":"user","content":[{"tool_use_id":"toolu_example","type":"tool_result","content":"/example/project","is_error":false}]},"toolUseResult":{"stdout":"/example/project","stderr":"","interrupted":false,"isImage":false,"noOutputExpected":false}}
```

The original local sample session ID is `b0837c21-fbc6-4770-9964-3596aed292bf`. The extracted user result had no message ID. Claude may split assistant blocks across records sharing message IDs. A native assistant tool-use block should have a matching tool result before continuing in the normal conversation. Group parallel calls/results correctly when feasible; otherwise preserve safely as historical context rather than fabricate a native grouping. Never invent `toolUseResult` values or infer an absent exit code.

## 5. Approved next milestone: bidirectional tool migration

Start implementation now. No additional broad research or collection of eight more experiments is necessary. Inspect narrowly when needed to resolve a concrete serialization/validation issue.

1. Read the local source, tests and `AGENTS.md`. Check git status and run baseline typecheck/local tests. Reconcile current state with this handoff. If `AGENTS.md` lacks the three-level migration philosophy, add a concise section without deleting existing guidance.
2. Extend parsers to preserve generic tool calls/results as typed events (native names/types, actual arguments, text/block/JSON output, available error/status data, call IDs, message grouping/order). Normalize known output blocks without dropping original meaning. Keep missing information optional. Avoid broad schema rewrites; add small typed fields/helpers only as necessary.
3. Replace the old text-only restriction with validation appropriate for complete tool-bearing turns, including paired calls/results and unique IDs. Do not silently discard unmatched or malformed meaningful data. Fail or preserve explicitly as incomplete history if safe; do not pretend it was completed. Keep the current incomplete-turn rejection unless a safe supported behavior is implemented.
4. Implement reliable native translation for common shell operations: direct Codex `exec_command` ↔ Claude `Bash`, plus the exact simple Code Mode pattern captured above when its semantics can be established. Only statically recognize narrow patterns, safely parse literal arguments, never evaluate JS. Preserve original input when practical. Do not silently drop working directory, timeout, background/interactive flags or other meaningful options; use fallback if unsupported. Do not translate arbitrary Code Mode or assume that a wrapper success means the command succeeded.
5. Choose destination-native Codex call representation based on what the installed CLI actually accepts; the direct shape is a candidate, not a guaranteed result. Validate native resume. For Claude generate assistant tool_use and corresponding user tool_result content blocks with fresh, consistent IDs/UUIDs. Do not fabricate success, exit status, usage, or result details where absent; if destination requires a field whose meaning cannot be truthfully represented, degrade safely.
6. For unsupported or ambiguous calls (complex Code Mode, non-equivalent file tools, MCP etc.), preserve the original name, input/script and recorded result/error in labeled historical context. Use destination-compatible historical assistant content or another verified safe representation, not a fabricated human instruction or invented native tool call. Keep original relative ordering and avoid dropping meaningful history. If required, include a clearly marked source provider/tool label. Use deterministic formatting and ensure tool data cannot escape into provider system/developer instruction roles. Preserve binary/non-text data only if supported safely; otherwise report. Exclude provider secrets/internal reasoning/permissions. Do not claim support for untested tool types.
7. Add a concise migration report (native translated, historical fallback, skipped/degraded with reasons). Count operations consistently rather than double-counting call and result. Keep the existing CLI and return shape compatible where practical; small additions are fine. No special reporting framework.
8. Extend `migration.test.ts`. Keep existing successful tests, adapt previous unsupported-tool rejection test to the new fallback policy while retaining tests for corruption/invalid structure. Add sanitized fixture tests for actual Code Mode sample, direct shell sample, Claude Bash sample, both translation directions, output preservation, call ID consistency, failed command where error is known, complex JS fallback, source immutability, no command replay, and invalid/missing result handling. A sentinel file can test that historical commands are not executed during migration without causing real side effects. Add live resume/recall tests when appropriate; use read-only safe commands, temporary fixtures, synthetic markers that appear only in historical tool results, and explicitly prevent tool execution on the recall turn where supported. Do not count merely repeating a marker already present in a final assistant message as proof the tool result survived. Keep optional live tests opt-in (`PALESNAKE_LIVE=1`).
9. Run `bunx tsc --noEmit` and `bun test migration.test.ts`. Run live tests when authorized and provider sign-ins allow it. Report actual outcomes, failed or skipped tests, limitations and files changed. Never claim TUI rendering or runtime compatibility based only on schema/fixture tests. The user prefers automated tests over manual repetition. Do not commit or push unless requested.

## 6. Definition of done for this milestone

Both directions can migrate at least ordinary supported shell histories in the right native format where verified, and preserve ambiguous/unsupported tool history through a clearly labeled fallback. Existing text migration still works; historical operations are never executed by the migrator; original sessions remain unchanged; destination sessions can be resumed; regressions and degradation are reported. Other tool mappings can be added later as actual needs arise. No requirement for 100% native compatibility.

## 7. Useful references (verify against installed version if needed)

- Codex source: https://github.com/openai/codex (protocol models, rollout policy, session reconstruction, runtime trace, tool specs and external-agent migration).
- Codex runtime trace: https://github.com/openai/codex/blob/main/codex-rs/rollout-trace/src/model/runtime.rs
- Community Claude session format references: https://github.com/frederick-douglas-pearce/claude-code-sessions (not an official stable schema).
- Native samples from the local CLI take priority over assumptions about repository main or a third-party schema.

## 8. Working style

The user wants practical progress, simple explanations, strongly typed code, no unnecessary architecture, and reliable automated tests. State assumptions and tradeoffs. Keep changes scoped to the current milestone. If a future session needs context, update a short project progress section or create a small `STATUS.md` only when useful; do not create a sprawling documentation system. `AGENTS.md` is the durable engineering policy, this document is the initial handoff snapshot. Use the repository and current test results to update status rather than trusting stale handoff claims.
