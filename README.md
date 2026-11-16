# Recursive Pi

**A first experiment with a recursive harness.** This repository explores whether a task agent can retain a useful revision to its own tool bundle and reuse it in a later session. Prompt Engineering's video [Recursive Harness: Self-Improving Agents Without Training](https://www.youtube.com/watch?v=XaJi7a0UChs) inspired the experiment.

Explore the [interactive walkthrough](https://az9713.github.io/recursive-pi/RECURSIVE_PI_WALKTHROUGH.html) and the [implementation guide](https://az9713.github.io/recursive-pi/RECURSIVE_PI_CODE_GUIDE.html). The walkthrough animates the nested loops, the exact bundle diff, and the two follow-up sessions.

Recursive Pi runs on the Pi SDK. A task can introduce a tested Python tool and call it in the same Pi session. Reflection can propose a durable revision for later sessions. The supervisor stores each candidate by content digest and records the decision in a SQLite registry. Task workers and generated checks run in disposable Docker containers. An external grader receives only the frozen deliverables.

## First result

In one guided Gemini 3.8 Flash run, Stage B promoted a model-authored summary tool after six paired replay sessions across three fixtures. The same tool ran in a fresh session on a new file. Both follow-up arms fully passed. The learned arm used **$0.01453605** versus **$0.03067515** in tariff-calculated provider cost, a **52.6% reduction on that task**. Discovery, reflection, and promotion together cost **$0.24674310** in provider usage. The earlier four-block transfer attempt met zero of the required three promotion-and-reuse blocks. Unguided discovery, end-to-end savings after learning costs, and parity with the original Prompt Engineering harness remain open. [Published evidence](evidence/rpi1-guided-run/README.md)

The [implementation plan](RECURSIVE_PI_PLAN.md) describes the revision surfaces, promotion policy, and PE-style comparison. The two evolving policies share a runner. `pe_evolving` admits author-tested tools after the runner contract passes. `pi_evolving` adds independent validation and paired replays. Each has a frozen counterpart.

## Install and run

Use Node.js 22.19 or later and a running Linux Docker engine. On Windows, use Docker Desktop’s Linux containers. The scripted demo uses a faux model and requires no provider credentials.

```powershell
npm.cmd ci --ignore-scripts
docker build -t recursive-pi-worker:1 worker
docker build -f worker/Dockerfile.browser --target browser-tools -t recursive-pi-web-worker:1 .
docker build -f worker/Dockerfile.browser -t recursive-pi-browser:1 .
npm.cmd test
npm.cmd run demo
```

The demo prints its output directory. It exercises a rejected parser, correction, same-session invocation, retention through two independent promotions, and a completion-hook rejection. The third task repeats the rejected submission unchanged, repairs it, and receives a passing external grade.

```powershell
node eval/runtime-verification.mjs <demo-directory>
```

The verifier checks session IDs, revision ancestry, command outcomes, cache behavior, and the digests of saved artifact snapshots. The JSON files contain synthetic benchmark artifacts. Live providers are optional for the integration demo and required for efficacy experiments.

[Published evidence](evidence/rpi1-guided-run/README.md) describes the selected run records included with this repository.

## Live providers

The loopback Ollama route uses an existing local server. The Google route requires a configured Gemini API key or a trusted Pi auth store. The same route serves the task, reflection, and paired replays. Secret material stays in the trusted process.

```powershell
npm.cmd run demo -- --provider ollama --model qwen3:4b-instruct-2507-q4_K_M
npm.cmd run demo -- --provider ollama --model gemma4:e4b --guided yes --arm pe_evolving
```

The guided demo names the capability to build and asks the model to author its implementation and tests. Run it separately from any benchmark. The default live demo leaves tool creation and revision to the model. A model can solve a task with a temporary script or choose to make no revision.

## Pilot, holdout, and transfer

Run the development pilot before choosing the confirmatory sample size. Every family and block runs the four arms in deterministic shuffled order. The manifest records source, Docker image, and local model digests. The runner writes one receipt per completed arm and can resume a partial pilot with the original arguments and `--resume yes`.

Use `node operator/verify-benchmark.mjs .recursive-pi/pilot` to check the saved manifest and receipt sequence while the pilot runs. Once a final report appears, the same command recomputes it from the receipts. A transfer audit takes the original learned report as a second argument.

```powershell
npm.cmd run benchmark -- --provider ollama --model gemma4:e4b --blocks 10 --split dev --out .recursive-pi/pilot
```

For a confirmatory run, select the block count using the pilot and write a lock input with the chosen justification. The lock input has this shape.

```json
{
  "preregistration": {
    "minimumBlocksPerFamily": 10,
    "sampleSizeJustification": "Replace with the registered pilot-based calculation."
  }
}
```

Run `benchmark` with `--split holdout --blocks <count> --lock <input.json> --prepare yes --out <directory>`. Record the printed digest as `manifestDigest` in the lock input, then run with the same model, seed, block count, and lock, omitting `--prepare yes`. The placeholder count above is illustrative. A transfer run uses `--split transfer --learned <benchmark.json>` and reads the learned snapshot from the matching family, block, and arm with evolution disabled.

To use the completed pilot's calculated sample size, run `node operator/verify-benchmark.mjs .recursive-pi/pilot --holdout-lock .recursive-pi/holdout-lock.json`. It verifies the final pilot report, writes a new lock with the holdout digest, and prints the block count and seed. Run the holdout with that lock and the pilot's model, passing the printed count and seed. The lock command performs no inference.

Promotion expenses and provider and worker time are counted. Provider limits are checked between calls, so the final in-flight request can exceed a spend cap. The worker hook uses a wall-clock deadline and retries cleanup on Docker timeouts. Underlying daemon failures can delay cleanup. The current Stage B behavioral oracles cover the binary parser contract and binary completion checks. A novel tool outside an operator-supported contract can run provisionally after its runner checks and requires an appropriate independent oracle for automatic retention.

The scripted run and the live transport check answer different implementation questions. The statistical benchmark estimates cost-adjusted improvement against our PE-style reference. PE’s original system would require a separately matched comparison.
