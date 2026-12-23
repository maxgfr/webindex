# For skill authors: turn worklists into a fan-out

`orchestrateRun` writes, from the current worklists of a run, `agents/<role>.md`, `RUNBOOK.md` and, for Claude
Code, `<phase>.workflow.mjs`. You own the phases, the contracts and the schemas; the engine owns the
batches and the files.

```ts
const GATHER: PhaseDefinition<Plan> = {
  name: "gather",
  worklist: "PLAN.json",
  ids: (p) => (Array.isArray(p?.subQuestions) ? p.subQuestions.map((s) => s.id) : undefined),
  prerequisite: (run, engine) => `node ${engine} plan --run-root ${run}`,
  role: "gatherer",
  title: "Gather",
  schema: GATHER_SCHEMA,
  batchSize: 1,
  collapseFloor: () => 1,
  description: (n) => `Gather evidence for the ${n} sub-question(s)`,
  applyHint: (run, engine) => [`node ${engine} merge --master ${run}`],
};

orchestrateRun(runDir, engineAbs, [GATHER, VERIFY], contracts, { phase, eco });
```

- Emit a phase after its worklist exists, not all of them at the start. `ids` returns `undefined` for a file
  that is not ready, and the prerequisite command is then named.
- `export const meta` must be a pure literal, and no line of a workflow may call `Date.now()`, `Math.random()`
  or `new Date()`. The emitter checks its own output and fails.
- `collapseFloor` is per phase: below it, no fan-out is written.
- Subagents return text; one writer folds it in. `oneWriterFooter(runAbs, { sanctioned, writingCommands })`
  writes that rule into a contract.
- Put the rule on fetched text (`SKILL.md`) in your contracts: the engine does not add it.
- Write every file through `writeArtifact`, so that `--stdout` leaves the disk untouched.
