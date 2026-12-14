# Step Chooser Implementation Plan (step 1 of 3)

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans. Executed inline in one session.

**Goal:** Each user can add their own key for a decision model, which picks the next button when the fixed rules cannot.

**Architecture:** New package `packages/step-chooser` holds the service adapters and the encrypted key store. The browser
code lists safe buttons and takes back a number; it never sees a key. `createPrefillRuntime` joins the two.

**Tech Stack:** Node 24 TypeScript, SQLite, plain-HTML pages, Stagehand/Chrome. No new dependency.

**Spec:** `docs/superpowers/specs/2026-12-14-step-chooser-and-fill-and-continue-design.md` sections 1 and 2.

## Global Constraints

- Services: Jev, OpenAI, Gemini at fixed addresses. 50 picks per user per day. Confidence under 0.7 is "none".
- Keys: `SecretBox`, owner-bound, never returned, exported or logged; refused in support access.
- No key: today's behaviour exactly. The operator's model is never a substitute.
- Only labels, headings and question labels leave; the user's own values are blanked out of them.

## Review Focus

- A page that greets the user by name: the name must not reach the service (Task 3 test).
- The button changes between the question and the click: no click (Task 3 test).
- A service that answers text, 99, or never: treated as "none" (Task 1 test).
- A last page with Submit and an odd extra button: the AI is not asked (Task 3 test).
- A key encrypted with a lost data key: rules only, and the page offers to add it again (Task 2 test).

### Task 1: Services — `packages/step-chooser/src/decision-model.ts`, `tests/step-chooser.test.ts`
- Produces: `StepQuestion { goal: 'apply' | 'next'; heading: string; options: string[]; questions: string[] }`,
  `StepChooser = (question: StepQuestion) => Promise<number | null>` (index into options),
  `DECISION_SERVICES`, `createDecisionModel({ service, apiKey, model, fetchImpl }): StepChooser` (throws on service errors).
- [x] Tests: request shape and key header per service; low confidence, out-of-range and non-JSON give null.

### Task 2: Keys — `decision-key-service.ts`, migration `036_decision_keys.sql`, `routes/decision-model.ts`, account page
- Produces: `DecisionKeyService.status/save/remove/chooserFor(userId, tenantId)`, `rotateDecisionKeys(database, box)`.
- `GET/PUT/DELETE /api/v1/decision-model`, signed-in session only. PUT tests the key and saves it only if it works.
- Agent `navigator` ("Step chooser") switches it off.
- [x] Tests: encrypted at rest, bound to owner, daily limit, switch, rotation, export, support access.

### Task 3: Navigation — `stagehand-navigate.ts`, `prefill-rehearsal.ts`, `prefill-service.ts`, `prefill-runtime.ts`
- `openApplication(page, { choose })`, `nextStep(page, { choose })`; `NavigationResult.pickedByAi?: string`.
- [x] Chrome tests: odd button chosen; unsafe buttons never offered; changed button not clicked; no POST ever.

### Task 4: Privacy text, docs, full checks
