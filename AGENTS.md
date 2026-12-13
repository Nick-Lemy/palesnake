# PaleSnake — Engineering Guidelines

## Project Overview

PaleSnake is a free, local-first CLI application that enables session migration and, eventually, synchronization between AI coding agents such as Codex and Claude Code.

The objective is to allow developers to switch between coding agents while preserving conversation history, tool executions, and as much meaningful context as possible, without leaving their native interfaces or requiring additional AI subscriptions.

## Technology Stack

- TypeScript
- Bun as the runtime, package manager, and test runner.
- JSONL for reading and generating native provider sessions.
- SQLite through `bun:sqlite` when persistent synchronization becomes necessary.

Prefer built-in Bun and standard library capabilities over external dependencies.

## Engineering Principles

- Prioritize a working, reliable CLI over premature architectural complexity.
- Keep implementations simple, readable, and maintainable.
- Apply SOLID, DRY, KISS, and YAGNI principles pragmatically.
- Avoid introducing abstractions before there is a demonstrated need for them.
- Every new feature must preserve previously working functionality.
- Do not introduce major architectural changes without discussing them first.

## Type Safety

- Use explicit TypeScript interfaces and discriminated unions.
- Avoid `any`.
- Use `unknown` only at untrusted data boundaries when strictly necessary.
- Prefer strongly typed structures over generic objects.
- Use JSON-compatible types as a fallback when provider data cannot be represented more precisely.
- Avoid unnecessary type assertions.
- Validate external data at runtime before converting it into internal types.
- Do not use type assertions as a substitute for runtime validation.

## Session Architecture

PaleSnake uses a provider-independent, event-based session representation.

A session is an ordered collection of events rather than a collection of user-assistant message pairs.

Each provider is responsible for:

- Reading its native session format.
- Normalizing native records into PaleSnake events.
- Translating PaleSnake events into its native session format.
- Generating valid, independently resumable sessions.

The common event format must remain extensible without requiring significant changes to existing event types.

Preserve event order, timestamps, message relationships, turn identifiers, and tool call-result relationships whenever available.

## Provider Compatibility

- Target the latest stable versions of Codex and Claude Code.
- Legacy version compatibility is not currently a priority.
- Detect installed provider versions instead of permanently hardcoding them.
- Verify provider-specific formats against official documentation, source code, and real session samples.
- Do not assume that similarly named fields or tools have identical behavior.
- Detect incompatible session formats and report meaningful errors.

## Tool Migration

Tool migration must preserve historical operations, including:

- Tool names and identifiers.
- Invocation arguments.
- Execution results.
- Standard output and standard error.
- Execution failures.
- Relationships between calls and results.
- Parallel execution relationships.

Previously executed tools must never be automatically executed again during migration.

Translate tools into equivalent destination tools only when their semantics and argument formats are understood.

Unsupported operations must be reported rather than silently discarded or incorrectly translated.

## Context Preservation

Preserve meaningful conversation and execution history while allowing the destination harness to construct its own runtime context.

Do not blindly migrate:

- System prompts and harness instructions.
- Authentication information.
- Account and organization identifiers.
- Permission settings.
- Provider-specific encrypted reasoning.
- Temporary runtime state.

Provider-specific context should only be translated when its meaning and compatibility are understood.

## Data Integrity and Privacy

- Never overwrite an original session.
- Generate fresh destination session identifiers.
- Maintain valid relationships between generated records.
- Do not directly modify provider-managed databases unless proven necessary.
- Do not silently discard unsupported records.
- Retain unsupported information safely when appropriate.
- Never inject unsupported raw records directly into another provider.
- Do not log or expose authentication credentials or sensitive account information.
- Keep session processing local.

## Testing

Use `bun test` for automated testing.

Test both migration directions:

- Codex to Claude Code.
- Claude Code to Codex.

Verify that:

- Generated sessions can be resumed natively.
- Conversation history is preserved.
- Events appear in the correct order.
- Tool calls remain associated with their results.
- Historical tool executions are not repeated.
- The receiving model can recall migrated information.
- Original sessions remain unchanged.

Use sanitized session fixtures instead of committing real private conversations.

Run regression tests whenever parsers, serializers, or event definitions change.

## Current Development Scope

The immediate priority is a reliable CLI supporting bidirectional migration of conversations and tool executions.

Keep the existing project structure:

- `main.ts`
- `src/types.ts`
- `src/providers/codex.ts`
- `src/providers/claude.ts`

Do not introduce a larger application architecture until the current migration implementation is sufficiently validated.

Defer SQLite persistence, continuous synchronization, automatic provider switching, additional providers, graphical interfaces, and AI-assisted translation until they become necessary.

## Definition of Done

A feature is considered complete when it has been implemented, tested, and validated against actual provider behavior.

Do not claim support for a feature solely because its types or implementation exist.

Report limitations, unsupported cases, and failed tests clearly.

## Migration Philosophy and Scope Control

PaleSnake prioritizes useful context preservation over perfect compatibility between providers.

Codex and Claude Code are fundamentally different systems. Complete, lossless native translation is not a requirement.

### Migration Strategy

Apply the following strategies in order of preference:

1. Native translation: Convert events into equivalent destination-native records when their semantics and formats are understood.
2. Semantic preservation: Preserve meaningful operations, inputs, outputs, and errors as clearly identified historical context when native translation is unavailable.
3. Skip and report: Exclude information that cannot be safely or meaningfully transferred.

### Engineering Constraints

- Do not attempt to support every possible provider event before delivering working functionality.
- Prioritize common operations and real-world use cases.
- Implement the simplest reliable solution first.
- Introduce specialized types and abstractions only when they solve an existing problem.
- Prefer deterministic translation over AI-assisted translation.
- Never build a general-purpose interpreter or execution engine solely for migration.
- Never execute historical commands or scripts during migration.
- Do not invent missing information or claim unsupported operations succeeded.
- Avoid failing an entire migration because of an isolated unsupported event when meaningful context can still be preserved safely.
- Fail explicitly when session integrity cannot be guaranteed.
- Report degraded, skipped, and unsupported events transparently.
- Expand compatibility incrementally based on real session samples and demonstrated needs.

### Definition of Successful Migration

A migration is successful when:

- The destination session can be resumed natively.
- Meaningful conversation and execution history are preserved.
- The receiving agent has sufficient context to continue the work.
- Historical operations are not automatically repeated.
- The original session remains unchanged.
- Any loss or degradation of information is reported.

Perfect reproduction of provider-specific behavior, metadata, and presentation is not required.
