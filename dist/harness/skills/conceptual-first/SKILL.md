---
name: conceptual-first
description: "Resolve ownership before spreading behavior. Use when planning, implementing, refactoring, or reviewing shared rules, related components, repeated implementations, cross-cutting policies, state lifetimes, or public contracts. Skip routine local edits with established ownership and verbatim plan export."
---

# Conceptual-first implementation

Ask where a shared rule should change and what must remain independently changeable. A one-line change to a shared default can affect many consumers. For a local correction with an established owner and no wider decision, inspect, change, and verify locally.

Stay within the authorized task. In planning, describe ownership and intended checks. In review, explain the concrete consequence of a defect. A plausible alternative alone is insufficient. Reuse decisions supported by current evidence. For verbatim plan export, verify delivery without reopening design. Explain material tradeoffs in existing outputs when useful. No separate checkpoint record, artifact, or approval is required.

## Before expanding

**Resolve ownership for the next coherent slice before repeating an implementation.** Intentional separation is a valid decision.

- Identify the required behavior, failures, effects, ordering, and compatibility that matter. Search by concept as well as name. Inspect likely owners, their contracts and dependencies, affected callers, tests, and representative siblings. Broaden only while the answer could change the decision. If evidence is unavailable, state the gap and continue unaffected work.
- Share a rule when the uses should change together for the same reason, their contracts and lifetimes are compatible, and the benefit justifies the coupling. Similar syntax or a repetition count alone proves little. When policies differ, consider sharing only a stable mechanism. Avoid caller-name switches, unrelated flags, and hypothetical consumers.
- Prefer a suitable existing owner. Extend it only within its purpose. If necessary, choose the narrowest new owner that respects dependency direction and independent release boundaries. A local function may suffice. Check how native defaults, composition, and overrides actually propagate, including scope and precedence.
- Preserve state isolation when sharing implementation. For example, one validation rule can serve several entry points while each retains its required trust checks, local error handling, and request state.

## Implement and verify

When delegating related changes, communicate scope, ownership decisions, and contracts. Assign shared edits to one contributor. For generated output, change the authoritative generator or template.

Implement and check one coherent slice before expanding across siblings. If new repetition or contradictory evidence emerges, revisit the affected decision before spreading the pattern. Keep unrelated cleanup out of scope.

Verify shared behavior and affected consumers, including relevant failures, overrides, and state isolation. Keep test scenarios explicit, expected results independent of the implementation, and diagnostics specific. For mutation checks, preserve a before-state the operation cannot alter.

Review the changes together. Would one rule change require synchronized edits to independent implementations? Would a local variation force unrelated consumers to change? Correct unjustified duplication or coupling within scope. Report actual checks, material limitations, and any consequential exceptions.
