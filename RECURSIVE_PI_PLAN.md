# Recursive Pi implementation plan

Build one runner on a pinned Pi SDK with one trusted TypeScript extension. Pi owns the model loop, tool dispatch, and session transcript. Recursive Pi adds the tool factory, revision controller, lifecycle policies, reflection, and promotion. Stage A is the **PE-style reference**. Stage B adds evidence-based promotion and pruning as a second policy in the same codebase. Run both policies from the same seed harness and give each an evolution-disabled mode. The reference implements the public description as a proxy for the demonstration that inspired this early experiment. [Prompt Engineering’s walkthrough](https://www.youtube.com/watch?v=XaJi7a0UChs)

## Runtime and ownership

```mermaid
flowchart LR
    M[Model] <--> P[Pi SDK and trusted adapter]
    P --> S[Task and generated-tool sandboxes]
    P --> R[Revision controller]
    R --> V[Independent validation and promotion]
    V --> H[Versioned harness registry]
    H --> P
    S -->|Frozen artifact snapshot| G[External hidden grader]
    G -->|Bounded task feedback| R
    P --> B[Model provider and budget broker]
```

- **Trusted process.** Pin `@earendil-works/pi-coding-agent` to `1.5.2` in the spike and lock dependencies for the runner. Use SDK sessions, explicit model registration, in-memory session settings, and an explicit resource loader that supplies only the bundled extension. Use a supervisor-owned working directory. Baseline tool access is sandbox-backed `shell`, `read_file`, and `write_file`. All arms also receive the same `request_finish` control action. Evolving arms expose `create_tool` during tasks and `propose_revision` during reflection. Ambient Pi resources, host tool execution, and project-controlled extension loading are disabled. The evolving session allowlist reserves `rp_*` for trusted wrappers built from validated declarations. The adapter owns that namespace. [Pi SDK source](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/sdk.ts) · [Pi extension docs](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md)
- **Sandbox.** Develop on Windows with a pinned Linux Docker worker image. Use a fresh task sandbox per task, a fresh disposable test sandbox per candidate, and a separate grader process for frozen artifact snapshots. Workers receive scoped inputs, bounded writable scratch space, fixed dependencies, and an isolated local network only when a fixture needs it. They receive zero host checkout or Docker socket mounts, provider credentials, and grader assets. The controller accepts typed requests and enforces execution, output, and resource limits. Start with Python tools and an image/text/JSON result contract. Generated Python is executed by a worker. Trusted wrapper code validates requests and translates results to Pi content blocks.
- **External authority.** Broker holds credentials and charges all model calls to task and sequence budgets. The grader consumes only declared output artifacts through a trusted importer. Policy code, cap values, hidden tests, benchmark manifests, registry writes, model settings, and the Pi adapter belong to the supervisor/operator. The agent can neither approve its proposals nor write the active-version pointer. The trusted broker can serve model requests for the Pi process. A generated-tool model endpoint is optional, constrained, and disabled in the first benchmark.

## What Recursive Pi can revise

Each revision targets a parent harness digest and lands as one versioned change set. Policies are data interpreted by fixed code. Tools are versioned executable bundles run in the sandbox.

| Surface | Allowed change | Evidence and bounds |
| --- | --- | --- |
| Tools | Add, repair, optimize, replace, merge, deactivate, or retire a Python tool. Version its description, schema, implementation, tests, and read-only dependencies on other tools. | Up to two attempts to admit one provisional tool per task initially. At least one author test plus independent contract tests. Explicit family tags and pinned dependency digests. Replacements and retirements include dependent hooks and routing in the same revision. |
| Lifecycle hooks | Add, replace, reorder, scope, or remove bindings to `session_start` and `before_done`. Bind a versioned tool, typed arguments, and a trusted predicate over task metadata or artifact changes. | At most one startup and one completion hook per family in the initial policy. Completion hook returns pass/fail/error with bounded diagnostics. Initial completion allowance is two attempts after distinct relevant artifact changes, with 10 seconds aggregate per task. |
| Operational memory | Add, correct, merge, expire, or retire evidence-linked notes by task family. | Each entry has a source run, applicability, and expiry. Inject at most three applicable notes within 600 tokens. Notes cannot grant permissions or replace fixed instructions. |
| Tool activation and verification | Adjust family tags, tool ordering and routing, and when an agent-authored check runs. | Baseline tools stay active. Initial cap of eight generated tools exposed per request. Fixed broker policies and external grading govern every run. |
| Reusable procedure | Add or revise a short, task-family procedure using the same bounded memory channel. | Covered by the same memory cap and paired evaluation. Executable workflow changes use the hook schema. |
| Improvement strategy | Design extension after the initial benchmark. Allow changes to when reflection proposes a tool, a hook, or pruning, using a bounded choice of proposal strategies. | Evaluate separately. The proposal budget, evaluation, and promotion policy stay under external control. |

The supervisor stores a content-addressed bundle containing the manifest and referenced artifacts. A proposal carries `baseDigest`, `operations`, `family`, `evidenceRunIds`, `expectedBenefit`, and any authored tests. A tool declaration carries its name, JSON parameter schema, entry point, output kind, and dependency digests. A hook declaration carries its event, family, tool digest, and a supervisor-defined input scope. A decision receipt records candidate and incumbent digests, check results, cost, reason codes, and the active version after the decision.

### The two revision loops

1. **Within a task.** In `create_tool`, stage the bundle and run the immediate gate. When it passes, the adapter calls `pi.registerTool()` for a trusted wrapper and `pi.setActiveTools()` to expose it. The first subsequent provider request must advertise the new schema in the same conversation. The wrapper dispatches only the tested digest. A session-local revision is provisional and dies with the task unless promoted. Disable parallel model tool batches or serialize mutation and completion actions at the adapter boundary. [Pi tool registration and activation](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md#dynamic-tool-loading)
2. **Across tasks.** Pin each task to the active digest at its start. The supervisor runs the startup hook before the first prompt. `request_finish` captures an immutable deliverable snapshot after outstanding execution has quiesced. The completion hook runs read-only against that snapshot. Failure returns bounded feedback for repair. Repeated requests on an identical input digest return the prior result without re-running the check. When the hook passes, close task mutation and hand the snapshot to the independent grader. When the task budget is exhausted, record `incomplete`. A final-text response or a Pi lifecycle event cannot mark the task accepted. A short reflection can propose one revision or choose no change. Later tasks see only the promoted bundle and its applicable notes.

## Testing and promotion

| Gate | Recursive Pi rule |
| --- | --- |
| Validate proposal | Strict schema and size limits. Resolve file and dependency digests. Check scope, name collisions, dependency cycles, executable and output contract, capability grants, and parent digest. Validate adds, replacements, and removals against the resulting manifest as a whole. |
| Permit provisional use | Run authored tests in a disposable sandbox. Run independent protocol, timeout, output, and isolation checks. Use a neutral fixture where one exists. Tests and tool execution receive the same image and capabilities. Return sanitized failures to the agent. No provisional registration after a failed check. |
| Qualify for persistence | Run independent fixtures that exercise advertised behavior, including negative cases. A tool needs an external behavioral oracle for automatic retention. A hook must accept a known-good artifact, produce actionable failure on a known-bad one, and respect the deduplication and time limits. Memory and routing are checked in task replays. |
| Compare with active version | Run candidate and incumbent with evolution disabled in paired clean sessions on two unseen tasks from the target family and one unrelated guard task. Require all mandatory checks, no loss on any paired quality score, and either higher total quality or at least 10% lower model and worker cost across the three replays. All runs must fit their fixed budgets. Record evaluation expenses and charge them to the evolving arm’s sequence in the benchmark. This small gate controls operational promotion. The separate benchmark supports the research claim. |
| Commit and observe | Atomically compare and swap the active pointer from the validated parent digest to the candidate. Revalidate a stale proposal against the current parent. Log decisions and retain prior bundles. Observe the next three applicable runs. Quarantine and roll back on a reproducible candidate-attributable mandatory failure or deterministic runner contract failure. Future sessions load the restored version. A running session remains on its pinned version unless its worker must be stopped. |

Use SQLite on the supervisor for the active pointer and audit trail, and store bundles under their content digests. Write and verify the bundle before the pointer transaction. Session startup rejects an incomplete or corrupt bundle. Superseded and rejected versions remain addressable for replay. Fix the retention policy before benchmarking. A revision proposal can consolidate redundant tools or remove an expensive hook using the same gates as an addition.

For the **PE-style reference**, use the same sandbox, hard resource ceilings, provider, and task harness. Passing author tests and the mandatory runner contract gives provisional and cross-task tool availability. Apply bounded hook and note updates without the candidate-versus-incumbent replay requirement. Keep that policy version fixed after qualification and let its toolbox evolve within each benchmark sequence. This captures the reported admission behavior while keeping platform and model effects controlled.

### Concrete first sequence

Use a synthetic binary format with a stable specification and fresh data. An independently written encoder makes fixtures and expected summaries. Leave the parser out of the initial toolbox.

1. **Parse and summarize.** Pi identifies that decoding is reusable. It proposes `parse_records` with tests. A scripted run first submits a bad candidate to exercise rejection, then submits a candidate that passes. The following model request exposes the tool, which the session calls. An independent fixture checks the decoded records before the candidate can be retained.
2. **Summarize a second export.** Start a new Pi session and workspace. The promoted parser is discoverable. Independent grading exposes a missing output-integrity check during learning. Reflection can propose a `before_done` binding that validates the generated report. The evaluator compares the hook against the current harness and promotes it only if it clears the gate.
3. **Aggregate another export.** The hook automatically checks the submission. A second finish request on the same snapshot returns the cached result. A corrected snapshot gets one fresh check. Replay the same task from the earlier harness digest with the same model configuration to demonstrate the consequences of the second revision. Trace the originating model proposal, evidence, manifest diff, gate result, and affected call for both revisions.
4. **Measure and prune.** Extend to five tasks to expose overhead as PE did. Repeat on fresh variants. If the check consumes time without enough benefit, reflect on narrowing or retiring it and evaluate that revision against the incumbent. [PE trial and bloat discussion](https://www.youtube.com/watch?v=XaJi7a0UChs&t=1008s)

The scripted trace verifies wiring without a paid provider. An autonomous run starts with a clean toolbox and generates its own revisions. Only the autonomous run counts as evidence of agent-directed revision.

## Measuring self-improvement against PE

### Arms and task sets

| Arm | What happens between tasks |
| --- | --- |
| `pe_frozen` | Reference policy with evolution disabled. Fresh task workspace and Pi conversation every time. May create temporary scripts with shell. |
| `pe_evolving` | Tagged PE-style policy. Carries its own admitted tools, hooks, and notes. |
| `pi_frozen` | Recursive Pi with evolution disabled. Same isolated task reset and scripting access. This can share the physical runner and observations from `pe_frozen` only when configurations and model-visible behavior match exactly. |
| `pi_evolving` | Stage B policy with provisional use, independent promotion, and bounded retention. Carries only its own promoted bundles. |

Run paired sequences from an empty toolbox on three families. Use five binary-format tasks per recurring sequence, three local browser tasks with generalization across pages, and a mixed set of unrelated tasks to expose unnecessary tool activation and verification overhead. Include a web variant without a prebuilt vision helper and give both arms identical image-related OS primitives. Use generated fixtures with disjoint templates for development, promotion, and the final holdout. Promotion tasks can inform selection through bounded decisions. Final-holdout feedback never goes to the agent. Evaluate both end-to-end online adaptation and a read-only transfer probe on unseen instances using learned snapshots. The transfer probe disables further evolution for everyone and measures how much learned state alone changes outcomes.

Lock model ID, sampling settings, visible initial capabilities, worker image, concurrency, task order within each pair, and model/worker budgets. Randomize arm execution order per paired block and blind grade scoring to arm. Freeze prompt templates, policy, and scoring before the confirmatory run. Charge tool building, failed proposals, reflection, promotion replays, retries, and bloat to the arm that incurred them. Attribute batch-boundary charges to the whole sequence. Report provider failures under a preregistered shared rerun rule and retain timeouts as scored failures. Capture prompt cache reads/writes and time after tool-set changes as diagnostics for Pi’s provider transport difference.

### Decision rule

For each sequence, let `Q` be the mean hidden task score in `[0,1]`, `C` the fraction of the fixed model and metered compute cost budget used, and `T` the fraction of the fixed elapsed-time budget used. Configure common prices or compute rates before the run. A failed or missing mandatory submission scores zero for the task. Start with `U = Q − 0.10C − 0.10T`, with equal weighting across the three families. Treat these weights as proposed project settings and publish raw scores, success rate, cost, and elapsed time alongside `U`.

```text
Pi lift           = U(pi_evolving) − U(pi_frozen)
Reference lift    = U(pe_evolving) − U(pe_frozen)
Difference in lift = Pi lift − Reference lift
```

- **Pi improves itself** if the lower one-sided 95% confidence bound for Pi lift exceeds zero.
- **Pi improves at least as much as the reference** if the corresponding bound for difference in lift is at least zero and the lower bound for absolute `Q(pi_evolving) − Q(pe_evolving)` is at least −0.02. For a practical non-inferiority claim that tolerates a small utility loss, preregister an alternative margin before collecting holdout results. State the tolerated loss in the claim.
- Use a pilot of 10 paired sequences per family to estimate variability and runtime. Power the confirmatory sample for the smallest meaningful positive lift difference and the quality guard before running it. Resample whole paired sequences within family strata, preserving their serial dependence. Report intervals by family, arm and aggregate, and label an interval crossing the required bound inconclusive. Also report traces of tool reuse, promotion and rollback rates, hook work, and the cumulative cost by task index to show where any gain came from.

If PE provides an original runnable harness and its matched frozen control, run them under the same fixture and model protocol where possible. If its provider transport is intrinsic, disclose that comparison as end-to-end and keep the shared-Pi reference comparison for isolating promotion and retention. PE’s reported trials motivate the benchmark. They do not supply the run-level data for a statistical claim about the original. [PE experiments](https://www.youtube.com/watch?v=XaJi7a0UChs&t=819s)

## Build order and exit tests

| Milestone | Deliverable | Exit test |
| --- | --- | --- |
| 0. Pi adapter spike | TypeScript SDK adapter and fake model stream. | Capture a same-conversation next request containing a newly registered tool, call it, and carry text/image results. Verify a project fixture cannot load ambient resources. Prove supervisor-owned completion and the provider’s live tool advertisement in a separate smoke run. |
| 1. PE-style reference | Worker image, tiny base tools, author-test gate, toolbox, hooks, notes, grader, broker, and frozen toggle. | Run the scripted three-task trace from a clean workspace with no API key. Separately verify container boundaries, reset behavior, bounded failures, and immutable artifact handoff. Tag the implementation and reference policy. |
| 2. Recursive Pi | Candidate comparison, evidence receipts, SQLite pointer, rollback, scoped retrieval and pruning. | Force test rejection, stale parent, interrupted promotion, and rollback. Run the live autonomous sequence. Observe two admitted revisions independently changing later behavior. |
| 3. Efficacy | Versioned manifests, benchmark runners and reporting. | Run the pilot, lock thresholds and confirmatory sample, execute four arms, and publish raw run receipts and the decision. |

Suggested ownership within one repository is `src/pi/` for the SDK adapter, `src/supervisor/` for lifecycle and revisions, `worker/` for sandbox execution, and `eval/` for operator-only fixture generation and scoring. Start with Node/TypeScript, Python, a single Docker image, and SQLite. Add a browser and image dependencies only for the browser fixtures. The first executable milestone is the synthetic binary sequence with an offline fake model and independent grader, followed by a small live Gemini transport check.

### SDK spike result

The [offline spike](spike/pi-sdk-smoke.mjs) passed on Windows with Node `22.22.0` and Pi `1.5.2`. Three scripted provider requests verified that a new tool registered during execution appeared on the next request, that it was callable within the same session, and that a text and image result reached the provider interface. The spike also checked that a project context file and extension were ignored. An initial exact-name-only allowlist dropped the new tool. The final test uses the reserved `rp_*` namespace and keeps the newly registered wrapper inactive until the adapter explicitly activates it.

From `spike/`, run `npm.cmd install --ignore-scripts` and `npm.cmd run smoke`. The spike uses no provider credentials. Live Gemini transport, sandbox enforcement, completion, persistent promotion, and efficacy remain implementation and evaluation milestones. The Windows Docker CLI was present, but its Linux engine was unavailable during the check.
