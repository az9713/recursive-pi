# Evidence for the guided RPI1 experiment

This is a first, small test of a recursive harness. The operator asked Gemini 3.8 Flash to author a reusable RPI1 summarizer. Stage B checked the candidate and replayed three fixtures against the candidate and parent at equal settings. The accepted bundle was then pinned for one fresh follow-up and compared with a frozen control.

- [Discovery, candidate source, and promotion](learn.json)
- [Registry export](registry-state.json) and [ordered event trace](trace.jsonl)
- [Frozen follow-up](frozen-followup.json) and [learned follow-up](learned-followup.json)
- [Recorded comparison](decision.json)
- [Earlier archived summary tool](archived-tool.json) and [independent oracle result](offline.json)

The published export consistently aliases run and session IDs and omits exact wall-clock timestamps. Bundle and artifact digests, tool-call order, elapsed durations, archived code, token accounting, and report values are preserved. The trace contains tool names and declarations. The walkthrough labels reconstructed task inputs and offline reproductions of tool outputs.

Both follow-ups fully passed with identical report values. This pair shows reuse after guided learning at lower task-level provider cost. Discovery and promotion were measured separately. End-to-end return on learning, performance under unguided discovery, and comparison to the original Prompt Engineering harness remain open.
