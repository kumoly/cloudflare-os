# Research Gadget

A CFOS application for general research from one natural-language question. It plans a scope, searches and reads original sources, investigates one or two independent questions, checks coverage, optionally fills evidence gaps, and produces a report with source excerpts. Followups preserve earlier report versions. The previous repository-audit API and stored runs remain available for compatibility.

## Status and installation

The general workflow is under acceptance. Local tests cover orchestration; they do not prove online research quality. Do not promote this version until the real-source scenarios below pass.

Install `server.js` and `client.js` in a Workshop gadget. Configure:

- **RESEARCHERS**: an Agent Spawner with an available language model. Its resource environment should be empty: workers receive only a scoped callback, with no recursive spawner. A successful invocation means queued, not completed.
- **SEARCH**: a connection exposing `search(query): Promise<{title,url,description?}[]>`. Native Web Search is one supported interface. Search and language-model configuration are independent.
- Researchers also need a working platform `webFetch` tool to read public original pages. Investigators and reviewers use `webFetch({url})` for original HTML/text, then retain a relevant contiguous body passage. The backend can extract HTML locally without Workers AI; raw HTML/text is a fallback if conversion is unavailable. PDF/Office conversion still needs a configured document converter. Raw PDF/binary bytes are not readable evidence and must be recorded as missing unless an actual document reader succeeds. PDF, authenticated sources and dynamic pages are not acceptance-tested.

The public input is a question; optional context accepts HTTPS links and pasted text. No repository, commit, branch IDs or resource limits are required. Pasted text is user-provided context, not independently fetched evidence. Source content is untrusted data.

## Workflow and limits

The planner may make an orientation search, records a visible scope and up to eight required questions, then assigns one or two independent investigations. Each worker searches, reads original pages, records sources and submits findings. A separate reviewer is instructed to reopen key sources, preserve counterevidence, and cover every planned question. One bounded followup wave may fill resolvable gaps. Each dispatched task exposes `followupCapacity` and `finalReview`: capacity accounts for the remaining wave, dispatch budget and a reserved final-review dispatch. Submission rechecks the current capacity. An exhausted or over-capacity followup request is rejected with a corrective error, leaving the current reviewer running so it can resubmit; it is never silently published as the final report. Every reviewer must synthesize the original question and all branches into a standalone memo, including after gap filling. Final-review mode requires a full or partial memo with unresolved evidence recorded as gaps/insufficient coverage, not more assignments or a request to continue. These fields are computed from existing state, so saved jobs require no migration. Findings marked supported or contradicted require references; quoted text must exactly match a stored original passage. This validates text consistency, not semantic entailment or whether the worker honestly fetched it. Sources explicitly carry `researcher-reported webFetch` provenance; tool traces remain the independent audit trail.

Each round allows eight logical dispatches, 24 callback search calls and 25 minutes. Workers are instructed to limit queries and reads, but their built-in tool calls are not capped by this gadget. One retry per failed assignment is allowed within the dispatch budget. Running callbacks expire after six minutes even without polling. Search failures are recorded in diagnostics with a stable code, job, round and timestamp, without vendor error bodies. After repairing a connection, use `continueResearch` with a new request ID; replaying an accepted request only returns the existing round. Timeout reconciliation and retry dispatch happen when status is read; callbacks independently reject expired attempts before writing, and reopening resumes saved state. No background alarm is claimed. A timeout or stop does not cancel an already running remote agent or eliminate its cost. Late callbacks cannot change a stopped round, a superseded round or an expired attempt.

Each submission accepts at most 16 findings and 6 references per finding; workers should consolidate related findings and use coverage indexes. Reports contain a direct answer, supported/contradicted/insufficient findings, source excerpts with URLs and access times, applicability, counterviews, gaps and question coverage. Completion requires nonempty cited findings, no insufficient findings or remaining gaps, and one coverage entry per question linked by `findingIndexes` to cited findings in that report. Missing evidence links downgrade coverage to insufficient. This checks structural evidence coverage, not semantic entailment or independent factual certification. Runtime diagnostics show logical dispatches and search calls; model costs are available in Workshop, not estimated by the gadget.

## RPC

Mutation metadata is `{clientId, requestId}` generated by clients. Both IDs are required for mutations; neither is a credential. Reusing a pair with different normalized input throws. Retrying an accepted operation does not create another round. Returned status may reflect subsequent progress.

- `startResearch({message, context?: {links?: string[], text?: string}}, metadata)` returns `{researchId, status, ...}`.
- `continueResearch({researchId, message}, metadata)` creates a new round for clarification, steering, retry or followup. Old evidence and reports are preserved, changing facts must be rechecked, and old callbacks are invalidated. At the cumulative 120-source limit, starting another round is refused with instructions to start a new research; identical source submissions are still deduplicated at capacity.
- `getResearch({researchId})` returns scope, progress, jobs, report versions and diagnostics.
- `listResearch()` lists the latest 80 research records and reconciles timeouts.
- `getReport({researchId, cursor?, version?})` returns a report page and sources. Pages contain at most six findings. Cursors pin the report version. Before a first report, accepted partial findings and source metadata are available. During a followup, the previous report remains readable and carries its original round number.
- `stopResearch({researchId}, metadata)` stops subsequent dispatch and rejects late results while retaining evidence. Remote calls may continue.

The old `importSource`, structured `startResearch` (without `message`), `listRuns`, `getStatus`, `getResultPage` and `retryBranch` methods are retained for old repository investigations; the UI keeps a read-only archive view.

## References and implementation choices

Reviewed upstream source on 2026-11-21:

| Project                                                                                                                      | Relevant implementation                                                                                          | Adaptation here                                                                                                                                  |
| ---------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| [dzhng/deep-research](https://github.com/dzhng/deep-research/blob/main/src/deep-research.ts)                                 | Query goals, extraction of learnings and followup questions, bounded concurrency and recursive narrowing         | Gap-directed followups with a bounded wave; no recursive spawner; per-claim evidence instead of a report-end URL list                            |
| [Open Deep Research](https://github.com/langchain-ai/open_deep_research/blob/main/src/open_deep_research/deep_researcher.py) | Clarification, research brief, supervisor delegation, researcher tool loop, compressed notes and final synthesis | Natural-language history, explicit scope, adaptive assignments and durable reports; no LangGraph dependency. The upstream repository is archived |
| [GPT Researcher](https://github.com/assafelovic/gpt-researcher/blob/master/gpt_researcher/skills/researcher.py)              | Initial search informs planning; source-specific context gathering; visited-URL deduplication                    | Orientation search, explicit source status, identical-passage deduplication and source reuse                                                     |

These are architectural references. No upstream source code or SDK is copied or bundled. CFOS owns agent execution and external service capabilities; gadget state owns evidence, attempts, report versions and idempotency.

## Validation

Run `node --test examples/research-gadget/server.test.mjs` on Node 24. SQLite fixtures test old-run compatibility, prompt-only start, concurrent duplicate requests, conflicting keys, excerpt mismatch, mandatory question coverage, followup versions, stop, stale callbacks and reopening after lost callbacks. Additional synthetic regressions cover evidence-gated completion, callback expiry without polling, source-capacity recovery, recorded search failures and the stop button after a cached refresh. Final-review regressions also cover exhausted followup waves, dispatch-budget capacity changes, corrective resubmission without publishing an interim report, and old saved jobs. These tests do not perform real web search or fetch.

Before release, run three actual non-code cases: a topic explanation, a comparison using consistent dimensions, and a paper/claim check. Record expected subquestions before starting; sample the report's source support, omissions and inference boundaries afterward. Also verify a natural-language followup, clarification, interruption/reopen, duplicate submission and stop in Workshop. Record elapsed time, available tool counts and model costs separately. Search snippets or fixture results do not satisfy these gates.


## Readable evidence iteration

Researchers can continue a long `webFetch` response with its `nextStartChar` and
`contentHash` (passed as `expectedContentHash`), using the same URL and raw mode.
Each segment is fetched and authorized again. A changed converted body or final
URL is rejected so versions cannot be silently combined. This is bounded
re-fetching, not a saved snapshot: dynamic pages may require restarting. The
underlying fetch/conversion cap still applies; `inputTruncated` means the last
available segment is incomplete. This adds no PDF converter.

Search failures retain safe categories for recognized DuckDuckGo challenges,
rate limits, revoked accounts, network failures and changed markup. Unknown
provider failures remain unknown. The UI shows the corresponding explanation;
workers may read known links instead of repeatedly searching. There is no
implicit provider switch or claim of improved provider availability.

Report pages derive stable source labels (`S1`, `S2`, ...) from the durable source
ledger and finding labels (`F1`, `F2`, ...) from report order. These labels survive
pagination, reopening and followups without modifying old stored reports.
Source IDs remain the authority for exact-quote validation. Inline `[S<number>]`
labels must refer to sources cited by that submission's findings. Labels do not
certify semantic entailment or independently attest that the page was fetched.
