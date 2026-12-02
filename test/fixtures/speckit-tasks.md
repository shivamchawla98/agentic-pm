---

description: "Task list for the Command-Line Calculator (calc) feature"
---

# Tasks: Command-Line Calculator (`calc`)

**Input**: Design documents from `/specs/001-cli-calculator/`

**Prerequisites**: plan.md, spec.md, research.md, data-model.md, contracts/cli.md, quickstart.md

**Tests**: Included. FR-010 requires automated tests for every operation and every invalid-input category, and plan.md specifies a test-first order. Tests use `node:test` + `node:assert` (CommonJS) and run via `npm test`.

**Organization**: Tasks are grouped by user story so each story can be implemented and tested on its own.

## Format: `[ID] [P?] [Story] Description`

- **[P]**: Can run in parallel (different files, no dependencies on incomplete tasks)
- **[Story]**: Which user story this task belongs to (US1, US2, US3)

## Path Conventions

Single project at repository root: `bin/`, `src/`, `test/`, `package.json`. All code is CommonJS (`require`/`module.exports`), no dependencies (research.md R2).

---

## Phase 1: Setup (Shared Infrastructure)

**Purpose**: Make the existing test command actually run tests, and register the `calc` entry point.

- [ ] T001 Change the `test` script in package.json from `"node --test test/"` to `"node --test"` (research.md R1), then run `npm test` and confirm it now executes test/sum.test.js and reports the real `adds` failure (expected 4, got 0)
- [ ] T002 Add `"bin": { "calc": "bin/calc.js" }` to package.json (research.md R7); do not add a `"type"` field or any dependencies

---

## Phase 2: Foundational (Blocking Prerequisites)

**Purpose**: The pure `run(argv)` core, operand parsing, and the thin CLI wrapper that every story uses.

**⚠️ CRITICAL**: No user story work can begin until this phase is complete

- [ ] T003 Create src/calc.js exporting `OPERATIONS` (initially an empty object; each entry will have the shape of data-model.md `Operation.name`, `Operation.description`, `Operation.fn`) and `parseOperand(raw)` implementing data-model.md `Operand.raw` and `Operand.value` validation (regex check, then `Number(raw)`, then `Number.isFinite`; never `parseFloat`). `parseOperand` returns the number, or `null` when invalid
- [ ] T004 In src/calc.js implement and export `run(argv)` following the data-model.md "Invocation (argv → result)" flow: require `argv.length === 3`, look up `argv[0]` with `Object.hasOwn(OPERATIONS, argv[0])` (data-model.md `Operation.name`), parse both operands via `parseOperand`, and on success return `{ stdout: String(fn(a, b)) + "\n", stderr: "", exitCode: 0 }` (research.md R4). Return shape per data-model.md Invocation result (`exitCode: 0 | 1`). For now any invalid input returns `{ stdout: "", stderr: "", exitCode: 1 }`; US3 adds the usage text (depends on T003)
- [ ] T005 [P] Create bin/calc.js with a `#!/usr/bin/env node` shebang that calls `run(process.argv.slice(2))` from src/calc.js, writes `stdout` to `process.stdout` and `stderr` to `process.stderr` (skip empty strings), and sets `process.exitCode` (never call `process.exit()`); then `chmod +x bin/calc.js` (plan.md Implementation Notes)
- [ ] T006 [P] Create test/calc.test.js with a `parseOperand` unit-test block covering data-model.md `Operand.raw` / `Operand.value`: accepts `2`, `-4`, `1.5`, `+3`, `.5`, `5.`, `-1.5`; rejects `""`, `"  "`, `12abc`, `abc`, `NaN`, `Infinity`, `0x10`, `1e3`, `1,5`, and a digit string long enough to overflow to `Infinity`

**Checkpoint**: Foundation ready. `npm test` runs; `parseOperand` tests pass. User stories can now begin.

---

## Phase 3: User Story 1 - Add two numbers (Priority: P1) 🎯 MVP

**Goal**: `calc add <a> <b>` prints the sum and exits 0, reusing the fixed `src/sum.js`.

**Independent Test**: `node bin/calc.js add 2 3` prints exactly `5` and `echo $?` is `0`.

### Tests for User Story 1 ⚠️

> **NOTE: Write these tests FIRST, ensure they FAIL before implementation**

- [ ] T007 [P] [US1] Add `run()` unit tests for `add` to test/calc.test.js: `['add','2','3']` → stdout `"5\n"`; `['add','-4','1.5']` → `"-2.5\n"`; `['add','0','0']` → `"0\n"`; `['add','0.1','0.2']` → `"0.30000000000000004\n"`; each with `stderr === ""` and `exitCode === 0` (contracts/cli.md Success table)
- [ ] T008 [P] [US1] Create test/cli.test.js using `child_process.spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'calc.js'), ...args], { encoding: 'utf8' })` with an `add 2 3` case asserting stdout `"5\n"`, stderr `""`, status `0`

### Implementation for User Story 1

- [ ] T009 [US1] Fix src/sum.js to return `a + b` instead of `a - b` (FR-009, research.md R6); confirm the existing `adds` test in test/sum.test.js passes
- [ ] T010 [US1] Register the `add` entry in `OPERATIONS` in src/calc.js per data-model.md `Operation.name`, `Operation.description`, `Operation.fn`: `fn` is the function required from src/sum.js (no inline lambda), description `Print the sum of a and b` (exact text from contracts/cli.md usage message) (depends on T004, T009)
- [ ] T011 [US1] Run `npm test` and confirm T007 and T008 now pass

**Checkpoint**: `calc add` is fully functional and testable on its own (MVP).

---

## Phase 4: User Story 2 - Multiply two numbers (Priority: P2)

**Goal**: `calc mul <a> <b>` prints the product and exits 0.

**Independent Test**: `node bin/calc.js mul 2 3` prints exactly `6` and `echo $?` is `0`.

### Tests for User Story 2 ⚠️

- [ ] T012 [P] [US2] Add `run()` unit tests for `mul` to test/calc.test.js: `['mul','2','3']` → `"6\n"`; `['mul','-2','0.5']` → `"-1\n"`; `['mul','7','0']` → `"0\n"`; `['mul','-2','0']` → `"0\n"` (`-0` renders as `0`, research.md R4); each with `stderr === ""` and `exitCode === 0`
- [ ] T013 [P] [US2] Add a `mul 2 3` subprocess case to test/cli.test.js asserting stdout `"6\n"`, stderr `""`, status `0`

### Implementation for User Story 2

- [ ] T014 [P] [US2] Create src/mul.js exporting `(a, b) => a * b` in the same CommonJS shape as src/sum.js (research.md R6)
- [ ] T015 [US2] Register the `mul` entry in `OPERATIONS` in src/calc.js per data-model.md `Operation.name`, `Operation.description`, `Operation.fn`: `fn` is required from src/mul.js, description `Print the product of a and b` (exact text from contracts/cli.md) (depends on T014)
- [ ] T016 [US2] Run `npm test` and confirm T012 and T013 pass and US1 tests still pass

**Checkpoint**: `calc add` and `calc mul` both work independently.

---

## Phase 5: User Story 3 - Get usage help on invalid input (Priority: P3)

**Goal**: Any invalid input prints the exact usage message to stderr, nothing to stdout, and exits 1.

**Independent Test**: `node bin/calc.js`, `node bin/calc.js foo 1 2`, `node bin/calc.js add 2`, and `node bin/calc.js add 2 x` each print the usage message to stderr, nothing to stdout, and `echo $?` is `1`.

### Tests for User Story 3 ⚠️

- [ ] T017 [P] [US3] Add an exact-text test to test/calc.test.js asserting the exported `USAGE` equals the usage message in contracts/cli.md character-for-character, including the trailing newline
- [ ] T018 [P] [US3] Add `run()` invalid-input tests to test/calc.test.js, each asserting `{ stdout: "", stderr: USAGE, exitCode: 1 }`: `[]`; `['div','6','3']`; `['ADD','2','3']`; `['--help']`; `['-h']`; `['toString','1','2']`; `['__proto__','1','2']`; `['add','2']`; `['add','2','3','4']`; `['add','2','abc']`; `['add','12abc','1']`; `['add','','3']`; `['add','NaN','1']`; `['add','Infinity','1']`; `['add','0x10','1']`; `['add','1e3','1']`; `['add','1,5','1']`; `['mul','2','x']`
- [ ] T019 [P] [US3] Add subprocess invalid-input cases to test/cli.test.js for no args, `div 6 3`, `add 2`, `add 2 3 4`, `add 2 abc`, and `--help`, each asserting stdout `""`, stderr equal to the contracts/cli.md usage message, and status `1`

### Implementation for User Story 3

- [ ] T020 [US3] In src/calc.js build and export `USAGE`, generated from `OPERATIONS` (data-model.md `Operation.name`, `Operation.description`) so it lists every supported operation (FR-008): the synopsis line uses the operation names joined by `|`, followed by a blank line, `Operations:`, and one line per operation formatted as two spaces + name padded to width 6 + description, ending with a trailing newline, matching contracts/cli.md exactly
- [ ] T021 [US3] Update every INVALID branch of `run()` in src/calc.js to return `{ stdout: "", stderr: USAGE, exitCode: 1 }` (FR-007; data-model.md Invocation result) (depends on T020)
- [ ] T022 [US3] Run `npm test` and confirm T017–T019 pass and all US1/US2 tests still pass

**Checkpoint**: All user stories are independently functional.

---

## Phase 6: Polish & Cross-Cutting Concerns

**Purpose**: End-to-end validation against quickstart.md and success criteria.

- [ ] T023 Run every row of the manual check table in specs/001-cli-calculator/quickstart.md with `node bin/calc.js …`, plus `node bin/calc.js add 2 x 2>/dev/null | wc -c` → `0`, and confirm each matches
- [ ] T024 [P] Verify `ls -l bin/calc.js` shows the executable bit and `./bin/calc.js add 2 3` prints `5` directly via the shebang (research.md R7)
- [ ] T025 [P] Check that package.json still has no `dependencies`/`devDependencies` and no `"type"` field, and that no source file uses `parseFloat` or `process.exit(` (plan.md constraints)
- [ ] T026 Run the full `npm test` suite and confirm zero failures, including the original `adds` test (SC-005)

---

## Dependencies & Execution Order

### Phase Dependencies

- **Setup (Phase 1)**: No dependencies; start immediately
- **Foundational (Phase 2)**: Depends on Setup; BLOCKS all user stories
- **User Stories (Phase 3–5)**: Each depends only on Foundational
- **Polish (Phase 6)**: Depends on all user stories

### User Story Dependencies

- **US1 (P1)**: After Phase 2. No dependency on other stories
- **US2 (P2)**: After Phase 2. No dependency on US1 (only shares src/calc.js and the test files)
- **US3 (P3)**: After Phase 2. Its `USAGE` is generated from whatever is in `OPERATIONS`, so the exact-text test (T017) only passes once both US1 and US2 have registered `add` and `mul`. Implement US3 last, or expect T017 to fail until then

### Within Each User Story

- Tests are written first and must FAIL before implementation
- Operation function (`sum.js` / `mul.js`) before its `OPERATIONS` registration
- `USAGE` (T020) before wiring it into `run()` (T021)

### Same-file Notes

- T007, T012, T017, T018 all edit test/calc.test.js; T008, T013, T019 all edit test/cli.test.js. They are marked [P] relative to the other test file and to source files within the same story, but must not be edited concurrently across stories
- T003, T004, T010, T015, T020, T021 all edit src/calc.js and run sequentially

### Parallel Opportunities

- Phase 2: T005 (bin/calc.js) and T006 (test/calc.test.js) in parallel after T003/T004
- US1: T007 and T008 in parallel
- US2: T012, T013, T014 in parallel
- US3: T017/T018 (same file, one agent) in parallel with T019
- Polish: T024 and T025 in parallel

---

## Parallel Example: User Story 2

```bash
# Launch together (three different files):
Task: "Add run() unit tests for mul to test/calc.test.js"
Task: "Add a mul 2 3 subprocess case to test/cli.test.js"
Task: "Create src/mul.js exporting (a, b) => a * b"
```

## Parallel Example: User Story 1

```bash
Task: "Add run() unit tests for add to test/calc.test.js"
Task: "Create test/cli.test.js with an add 2 3 subprocess case"
```

---

## Implementation Strategy

### MVP First (User Story 1 Only)

1. Phase 1: Setup (fix `npm test`, add `bin`)
2. Phase 2: Foundational (`parseOperand`, `run`, `bin/calc.js`)
3. Phase 3: US1 (fix `sum.js`, register `add`)
4. **STOP and VALIDATE**: `node bin/calc.js add 2 3` → `5`, exit 0; `npm test` green

### Incremental Delivery

1. Setup + Foundational → foundation ready
2. US1 → `calc add` works (MVP)
3. US2 → `calc mul` works
4. US3 → invalid input prints usage and exits 1
5. Polish → quickstart and success-criteria validation

---

## Notes

- [P] tasks = different files, no dependencies on incomplete tasks
- Commit after each task or logical group
- Avoid: `parseFloat`, `process.exit()`, `in`/bracket lookup on `OPERATIONS`, inline add lambda bypassing src/sum.js
