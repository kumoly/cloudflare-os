import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("./server.js", import.meta.url), "utf8");
const workersShim = `
class DurableObject { constructor(ctx,env){this.ctx=ctx;this.env=env;} }
class RpcTarget { [Symbol.dispose](){} }
const restore=Symbol.for("test.restore");
`;
const { Gadget } = await import(
  "data:text/javascript;base64," +
    Buffer.from(
      source.replace(/import .*? from "cloudflare:workers";/, workersShim),
    ).toString("base64")
);
const revision = "c".repeat(40),
  repo = "example/handbook";
function harness() {
  const db = new DatabaseSync(":memory:"),
    calls = [],
    jobs = [];
  const sql = {
    exec(query, ...args) {
      const rows = db.prepare(query).all(...args);
      return { toArray: () => rows };
    },
  };
  let service;
  const ctx = {
    storage: {
      sql,
      transactionSync(fn) {
        db.exec("BEGIN");
        try {
          const r = fn();
          db.exec("COMMIT");
          return r;
        } catch (e) {
          db.exec("ROLLBACK");
          throw e;
        }
      },
    },
    waitUntil(p) {
      jobs.push(p);
    },
    restore(key) {
      return service[Symbol.for("test.restore")](key);
    },
  };
  const env = {
    RESEARCHERS: {
      spawnCallable() {
        return {
          investigate(task, cb) {
            calls.push({ task, cb });
          },
          [Symbol.dispose]() {},
        };
      },
    },
  };
  const reopen = () => (service = new Gadget(ctx, env));
  reopen();
  return {
    get service() {
      return service;
    },
    db,
    calls,
    reopen,
    async drain() {
      while (jobs.length) await Promise.all(jobs.splice(0));
    },
  };
}
async function input(h, budget) {
  const files = [
    { path: "README.md", text: "This release supports headings.\nMore text." },
  ];
  const snap = await h.service.importSource({ repo, revision, files });
  return {
    clientId: "browser",
    requestId: "first",
    repo,
    revision,
    snapshotId: snap.snapshotId,
    question: "Does it support headings?",
    budget,
  };
}
const result = {
  summary: "Observed a heading claim.",
  items: [
    {
      claim: "Headings are documented.",
      verdict: "supported",
      refs: [{ path: "README.md", start: 1, end: 1 }],
    },
  ],
  unresolved: [],
};
test("concurrent idempotency, durable scope, partial retry and stale callback", async () => {
  const h = harness(),
    args = await input(h);
  const [a, b] = await Promise.all([
    h.service.startResearch(args),
    h.service.startResearch(args),
  ]);
  assert.equal(a.runId, b.runId);
  await assert.rejects(
    h.service.startResearch({ ...args, question: "Different?" }),
    /conflict/,
  );
  await assert.rejects(
    h.service.startResearch({
      ...args,
      requestId: "second",
      revision: "d".repeat(40),
    }),
    /mismatch/,
  );
  await h.drain();
  assert.equal(h.calls.length, 2);
  const [docs, old] = h.calls;
  assert.deepEqual(await docs.cb.read("README.md", 1, 1), [
    "1 This release supports headings.",
  ]);
  await assert.rejects(
    docs.cb.submit({
      ...result,
      items: [
        { ...result.items[0], refs: [{ path: "README.md", start: 1, end: 9 }] },
      ],
    }),
    /citation/,
  );
  await docs.cb.submit(result);
  assert.equal(await docs.cb.submit(result), "already accepted");
  await old.cb.fail("simulated interruption");
  h.reopen();
  assert.equal(h.service.getResultPage(a).items.length, 1);
  const retry = {
    runId: a.runId,
    branchId: "implementation",
    requestId: "retry-1",
  };
  h.service.retryBranch(retry);
  h.service.retryBranch(retry);
  await h.drain();
  await assert.rejects(old.cb.submit(result), /Stale/);
  assert.equal(h.calls.length, 3);
  await h.calls[2].cb.submit(result);
  await h.drain();
  assert.equal(h.calls[3].task.role, "review");
  await h.calls[3].cb.submit(result);
  const final = h.service.getResultPage(a);
  assert.equal(final.status, "complete");
  assert.equal(final.attemptsUsed, 4);
  assert.equal(final.items.length, 3);
  assert.equal(
    final.items.at(-1).refs[0].shortExcerpt,
    "This release supports headings.",
  );
});
test("deadline after lost callback keeps accepted evidence and closes attempts", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const h = harness(),
    args = await input(h, { minutes: 1, attemptSeconds: 10, maxAttempts: 3 });
  const a = await h.service.startResearch(args);
  await h.drain();
  await h.calls[0].cb.submit(result);
  t.mock.timers.tick(11000);
  assert.equal(h.service.getStatus(a).branches[1].status, "unknown");
  t.mock.timers.tick(50000);
  const page = h.service.getResultPage(a);
  assert.equal(page.status, "partial");
  assert.equal(page.items.length, 1);
  await assert.rejects(h.calls[1].cb.submit(result), /closed/);
});
test("online path enforces bound repository and resolved SHA; paging retains evidence", async () => {
  const h = harness(),
    args = await input(h);
  let mounted = [];
  h.service.env.REPO = {
    getMetadata: () => ({ fullName: repo }),
    resolveRef: () => revision,
  };
  h.service.env.GIT = {
    newWorktree(sha) {
      mounted.push(sha);
      return {
        listFiles: () => [{ path: "README.md" }],
        readFile: () => "Original evidence",
        [Symbol.dispose]() {},
      };
    },
  };
  const online = { ...args, revision: "main", snapshotId: null };
  await assert.rejects(
    h.service.startResearch({ ...online, repo: "other/project" }),
    /differs/,
  );
  const run = await h.service.startResearch(online);
  await h.drain();
  assert.deepEqual(await h.calls[0].cb.paths(), ["README.md"]);
  const report = { ...result, items: Array(5).fill(result.items[0]) };
  await h.calls[0].cb.submit(report);
  await h.calls[1].cb.submit(report);
  await h.drain();
  await h.calls[2].cb.submit(result);
  const first = h.service.getResultPage(run),
    next = h.service.getResultPage({ ...run, cursor: first.nextCursor });
  assert.equal(first.items.length + next.items.length, 11);
  assert.equal(next.nextCursor, null);
  assert.ok(mounted.every((v) => v === revision));
});
test("follow-up binds prior keys and retains both revisions for a verified comparison", async () => {
  const h = harness(),
    args = await input(h),
    a = await h.service.startResearch(args);
  await h.drain();
  await h.calls[0].cb.submit(result);
  await h.calls[1].cb.submit(result);
  await h.drain();
  await h.calls[2].cb.submit(result);
  const second = "d".repeat(40);
  const snapshot = await h.service.importSource({
    repo,
    revision: second,
    files: [{ path: "README.md", text: "Headings are still supported." }],
  });
  const b = await h.service.startResearch({
    ...args,
    requestId: "follow-up",
    revision: second,
    snapshotId: snapshot.snapshotId,
    priorClaims: [{ runId: a.runId, claimId: "review-1" }],
  });
  await h.drain();
  await h.calls[3].cb.submit(result);
  await h.calls[4].cb.submit(result);
  await h.drain();
  await assert.rejects(h.calls[5].cb.submit(result), /Every prior claim/);
  await h.calls[5].cb.submit({
    ...result,
    items: [
      {
        ...result.items[0],
        priorKey: a.runId + "/review-1",
        change: "unchanged",
      },
    ],
  });
  const page = h.service.getResultPage(b);
  assert.equal(page.prior[0].refs[0].revision, revision);
  assert.equal(page.items.at(-1).refs[0].revision, second);
});

function generalHarness() {
  const h = harness();
  h.service.env.SEARCH = {
    search: async (query) => [
      { title: query, url: "https://example.org/source" },
    ],
  };
  return h;
}
const meta = (n) => ({ clientId: "general-browser", requestId: String(n) });
const plan = {
  scope: "Understand indoor ventilation",
  questions: ["How does ventilation work?", "What are the limits?"],
  branches: ["Investigate benefits and limits"],
};
const sourceInput = {
  url: "https://example.org/source",
  title: "Original reference",
  location: "Ventilation section",
  text: "Ventilation brings fresh air. Filters require maintenance.",
  status: "read",
};
const generalReport = (id) => ({
  answer: "Ventilation brings fresh air, with maintenance requirements.",
  findings: [
    {
      claim: "Ventilation brings fresh air",
      verdict: "supported",
      refs: [{ sourceId: id, quote: "Ventilation brings fresh air." }],
    },
    {
      claim: "Filters require maintenance",
      verdict: "supported",
      refs: [{ sourceId: id, quote: "Filters require maintenance." }],
    },
  ],
  gaps: [],
  counterviews: [],
  applicability: "Building ventilation",
  coverage: [
    {
      question: 0,
      status: "answered",
      explanation: "Source describes fresh air",
      findingIndexes: [0],
    },
    {
      question: 1,
      status: "answered",
      explanation: "Source describes maintenance",
      findingIndexes: [1],
    },
  ],
});
async function planned(h) {
  const r = await h.service.startResearch(
    { message: "Explain ventilation and its limits" },
    meta(1),
  );
  await h.drain();
  await h.calls[0].cb.plan(plan);
  await h.drain();
  return r;
}
test("general prompt-only research: concurrent deduplication, source verification, review coverage, durable reopen", async () => {
  const h = generalHarness();
  const [a, b] = await Promise.all([
    h.service.startResearch({ message: "Explain ventilation" }, meta(1)),
    h.service.startResearch({ message: "Explain ventilation" }, meta(1)),
  ]);
  assert.equal(a.researchId, b.researchId);
  await h.drain();
  assert.equal(h.calls.length, 1);
  await assert.rejects(
    h.service.startResearch({ message: "Changed" }, meta(1)),
    /conflict/,
  );
  await h.calls[0].cb.plan(plan);
  await h.drain();
  const cb = h.calls[1].cb;
  const id = await cb.source(sourceInput);
  assert.equal(await cb.source(sourceInput), id);
  const bad = generalReport(id);
  bad.findings[0].refs[0].quote = "Unstated claim";
  await assert.rejects(cb.submit(bad), /Quote must match/);
  await cb.submit(generalReport(id));
  await h.drain();
  assert.equal(h.calls[2].task.role, "review");
  const missing = generalReport(id);
  missing.coverage.pop();
  await assert.rejects(h.calls[2].cb.submit(missing), /every plan question/);
  await h.calls[2].cb.submit(generalReport(id));
  await h.calls[2].cb.submit(generalReport(id));
  h.reopen();
  const p = await h.service.getReport({ researchId: a.researchId });
  assert.equal(p.report.version, 1);
  assert.equal(p.sources[0].url, sourceInput.url);
  assert.equal(
    (await h.service.getResearch({ researchId: a.researchId })).status,
    "complete",
  );
});
test("stop and natural language steering reject old callbacks and retain stored evidence", async () => {
  const h = generalHarness(),
    r = await planned(h),
    old = h.calls[1].cb;
  await old.source(sourceInput);
  await h.service.stopResearch({ researchId: r.researchId }, meta(2));
  await assert.rejects(old.source(sourceInput), /Stale/);
  await h.service.continueResearch(
    { researchId: r.researchId, message: "只看欧洲" },
    meta(3),
  );
  await h.drain();
  const state = await h.service.getResearch({ researchId: r.researchId });
  assert.equal(state.round, 2);
  assert.equal(state.sourceCount, 1);
  assert.equal(h.calls.at(-1).task.history.at(-1).message, "只看欧洲");
  await assert.rejects(old.submit(generalReport("no")), /Stale/);
  await h.service.continueResearch(
    { researchId: r.researchId, message: "只看欧洲" },
    meta(3),
  );
  assert.equal(
    (await h.service.getResearch({ researchId: r.researchId })).round,
    2,
  );
});
test("gap-driven review dispatches bounded followup and preserves prior report versions", async () => {
  const h = generalHarness(),
    r = await planned(h);
  const id = await h.calls[1].cb.source(sourceInput);
  await h.calls[1].cb.submit(generalReport(id));
  await h.drain();
  await h.calls[2].cb.submit({
    ...generalReport(id),
    followups: ["Find maintenance costs"],
  });
  await h.drain();
  assert.equal(h.calls[3].task.assignment, "Find maintenance costs");
  await h.calls[3].cb.submit(generalReport(id));
  await h.drain();
  await h.calls[4].cb.submit(generalReport(id));
  const before = await h.service.getReport({ researchId: r.researchId });
  assert.equal(before.report.version, 1);
  await h.service.continueResearch(
    { researchId: r.researchId, message: "Explain the second point" },
    meta(4),
  );
  await h.drain();
  assert.equal(
    (await h.service.getReport({ researchId: r.researchId, version: 1 })).report
      .answer,
    before.report.answer,
  );
});
test("exhausted followup wave rejects an interim answer and accepts a corrected final memo", async () => {
  const h = generalHarness(), r = await planned(h);
  const id = await h.calls[1].cb.source(sourceInput);
  await h.calls[1].cb.submit(generalReport(id));
  await h.drain();
  assert.equal(h.calls[2].task.followupCapacity, 2);
  assert.equal(h.calls[2].task.finalReview, false);
  await h.calls[2].cb.submit({ ...generalReport(id), followups: ["Verify maintenance cost"] });
  await h.drain();
  await h.calls[3].cb.submit(generalReport(id));
  await h.drain();
  const reviewer = h.calls[4];
  assert.equal(reviewer.task.followupCapacity, 0);
  assert.equal(reviewer.task.finalReview, true);
  assert.match(reviewer.task.instructions, /standalone research memo/);
  assert.match(reviewer.task.instructions, /at most 16 findings/);
  const interim = { ...generalReport(id), answer: "Another reviewer should continue checking costs.", followups: ["Check costs again"] };
  const before = h.db.prepare("SELECT state FROM research WHERE id=?").get(r.researchId).state;
  await assert.rejects(reviewer.cb.submit(interim), /Final review.*still running.*standalone/);
  // The rejected request publishes nothing and does not consume a job, wave or report version.
  assert.equal(h.db.prepare("SELECT state FROM research WHERE id=?").get(r.researchId).state, before);
  assert.equal((await h.service.getReport({ researchId: r.researchId })).report, null);
  assert.equal((await h.service.getResearch({ researchId: r.researchId })).jobs.at(-1).status, "running");
  const corrected = generalReport(id);
  corrected.answer = "Ventilation supplies fresh air; filters need maintenance. Maintenance cost is unknown from the available evidence.";
  corrected.gaps = ["Maintenance cost remains unknown"];
  corrected.coverage[1].status = "insufficient";
  corrected.coverage[1].explanation = "Maintenance is supported, but its cost is unverified";
  await reviewer.cb.submit(corrected);
  await reviewer.cb.submit(corrected);
  const report = (await h.service.getReport({ researchId: r.researchId })).report;
  assert.equal(report.answer, corrected.answer);
  assert.equal(report.version, 1);
  assert.equal((await h.service.getResearch({ researchId: r.researchId })).status, "partial");
  assert.equal(h.calls.length, 5);
});

test("followup capacity reserves final synthesis and supports old saved jobs", async () => {
  const h = generalHarness(), r = await planned(h);
  const id = await h.calls[1].cb.source(sourceInput);
  const state = JSON.parse(h.db.prepare("SELECT state FROM research WHERE id=?").get(r.researchId).state);
  // Model earlier failed dispatches; old saved jobs have no new task contract fields.
  state.used = 5;
  delete state.followups;
  h.db.prepare("UPDATE research SET state=? WHERE id=?").run(JSON.stringify(state), r.researchId);
  h.reopen();
  await h.calls[1].cb.submit(generalReport(id));
  await h.drain();
  const first = h.calls[2];
  assert.equal(first.task.followupCapacity, 1);
  assert.equal(first.task.finalReview, false);
  await assert.rejects(first.cb.submit({ ...generalReport(id), followups: ["One", "Two"] }), /Only 1 followup assignment/);
  assert.equal((await h.service.getReport({ researchId: r.researchId })).report, null);
  await first.cb.submit({ ...generalReport(id), followups: ["One"] });
  await h.drain();
  await h.calls[3].cb.submit(generalReport(id));
  await h.drain();
  assert.equal(h.calls[4].task.finalReview, true);
  assert.equal(h.calls[4].task.followupCapacity, 0);
  await h.calls[4].cb.submit(generalReport(id));
  const result = await h.service.getResearch({ researchId: r.researchId });
  assert.equal(result.diagnostics.attempts, 8);
  assert.equal(result.status, "complete");
});

test("submission rechecks capacity rather than trusting an earlier dispatched task", async () => {
  const h = generalHarness(), r = await planned(h);
  const id = await h.calls[1].cb.source(sourceInput);
  await h.calls[1].cb.submit(generalReport(id));
  await h.drain();
  const reviewer = h.calls[2];
  assert.equal(reviewer.task.followupCapacity, 2);
  const state = JSON.parse(h.db.prepare("SELECT state FROM research WHERE id=?").get(r.researchId).state);
  state.used = 7;
  h.db.prepare("UPDATE research SET state=? WHERE id=?").run(JSON.stringify(state), r.researchId);
  await assert.rejects(reviewer.cb.submit({ ...generalReport(id), followups: ["Another branch"] }), /Final review/);
  assert.equal((await h.service.getReport({ researchId: r.researchId })).report, null);
  const tooMany = generalReport(id);
  tooMany.findings = Array.from({ length: 17 }, () => tooMany.findings[0]);
  await assert.rejects(reviewer.cb.submit(tooMany), /at most 16/);
  const corrected = generalReport(id);
  corrected.findings.push(...Array.from({ length: 14 }, () => corrected.findings[0]));
  await reviewer.cb.submit(corrected);
  assert.equal((await h.service.getResearch({ researchId: r.researchId })).status, "complete");
  assert.equal(h.calls.length, 3);
});

test("lost callback resumes once after reopening and late prior attempt is rejected", async () => {
  const h = generalHarness(),
    r = await planned(h),
    old = h.calls[1].cb;
  const row = h.db
    .prepare("SELECT state FROM research WHERE id=?")
    .get(r.researchId);
  const data = JSON.parse(row.state);
  data.jobs.at(-1).started = Date.now() - 7 * 60000;
  h.db
    .prepare("UPDATE research SET state=? WHERE id=?")
    .run(JSON.stringify(data), r.researchId);
  h.reopen();
  h.service.env.SEARCH = { search: async () => [] };
  await h.service.getResearch({ researchId: r.researchId });
  await h.drain();
  assert.equal(h.calls.length, 3);
  await assert.rejects(old.progress("late"), /Inactive/);
  assert.equal(h.calls[2].task.role, "investigate");
});

test("completion requires cited findings, no gaps and evidence-linked coverage", async (t) => {
  const scenarios = [
    [
      "empty findings",
      (report) => {
        report.findings = [];
        report.coverage.forEach((c) => {
          c.findingIndexes = [];
        });
      },
    ],
    [
      "unlinked coverage",
      (report) => {
        report.coverage.forEach((c) => {
          delete c.findingIndexes;
        });
      },
    ],
    [
      "insufficient findings",
      (report) => {
        report.findings[1].verdict = "insufficient";
        report.findings[1].refs = [];
      },
    ],
    [
      "remaining gaps",
      (report) => {
        report.gaps = ["Cost remains unknown"];
      },
    ],
  ];
  for (const [name, mutate] of scenarios)
    await t.test(name, async () => {
      const h = generalHarness(),
        r = await planned(h);
      const id = await h.calls[1].cb.source(sourceInput);
      await h.calls[1].cb.submit(generalReport(id));
      await h.drain();
      const report = generalReport(id);
      mutate(report);
      await h.calls[2].cb.submit(report);
      assert.equal((await h.service.getResearch({ researchId: r.researchId })).status, "partial");
      const saved = await h.service.getReport({ researchId: r.researchId });
      assert.equal(saved.report.version, 1);
      if (name !== "remaining gaps")
        assert.ok(saved.report.coverage.some((c) => c.status === "insufficient"));
    });
});

test("review rejects invalid evidence indexes and duplicate question coverage", async () => {
  const h = generalHarness(),
    r = await planned(h);
  const id = await h.calls[1].cb.source(sourceInput);
  await h.calls[1].cb.submit(generalReport(id));
  await h.drain();
  const invalid = generalReport(id);
  invalid.coverage[0].findingIndexes = [99];
  await assert.rejects(h.calls[2].cb.submit(invalid), /Invalid coverage finding indexes/);
  const duplicate = generalReport(id);
  duplicate.coverage.push(duplicate.coverage[0]);
  await assert.rejects(h.calls[2].cb.submit(duplicate), /Cover every plan question/);
  await h.calls[2].cb.submit(generalReport(id));
  assert.equal((await h.service.getResearch({ researchId: r.researchId })).status, "complete");
});

test("attempt callback expires without a status poll, while accepted delivery stays idempotent", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const h = generalHarness(),
    r = await planned(h);
  const expired = h.calls[1].cb;
  t.mock.timers.tick(6 * 60000);
  await assert.rejects(expired.progress("late"), /attempt expired/);
  await assert.rejects(expired.source(sourceInput), /attempt expired/);
  await h.service.getResearch({ researchId: r.researchId });
  await h.drain();
  const replacement = h.calls[2].cb;
  const id = await replacement.source(sourceInput);
  await replacement.submit(generalReport(id));
  await h.drain();
  await h.calls[3].cb.submit(generalReport(id));
  t.mock.timers.tick(7 * 60000);
  await h.calls[3].cb.submit(generalReport(id));
  assert.equal((await h.service.getReport({ researchId: r.researchId })).report.version, 1);
});

test("source capacity allows deduplication but refuses a futile new round", async () => {
  const h = generalHarness(),
    r = await planned(h),
    cb = h.calls[1].cb;
  const id = await cb.source(sourceInput);
  const state = JSON.parse(
    h.db.prepare("SELECT state FROM research WHERE id=?").get(r.researchId).state,
  );
  for (let i = 1; i < 120; i++)
    state.sources.push({
      ...state.sources[0],
      id: `fixture-${i}`,
      url: `https://example.org/source-${i}`,
    });
  h.db.prepare("UPDATE research SET state=? WHERE id=?").run(JSON.stringify(state), r.researchId);
  assert.equal(await cb.source(sourceInput), id);
  await assert.rejects(
    cb.source({ ...sourceInput, url: "https://example.org/another" }),
    /start a new research/,
  );
  await assert.rejects(
    h.service.continueResearch({ researchId: r.researchId, message: "Retry" }, meta(2)),
    /start a new research/,
  );
  assert.equal((await h.service.getResearch({ researchId: r.researchId })).round, 1);
});

test("search failure records safe diagnostics and a new round can use a repaired connection", async () => {
  const h = generalHarness(),
    r = await planned(h);
  h.service.env.SEARCH.search = async () => {
    throw Error("vendor response contains private details");
  };
  await assert.rejects(
    h.calls[1].cb.search("ventilation evidence"),
    /search_failed/,
  );
  const failed = await h.service.getResearch({ researchId: r.researchId });
  assert.equal(failed.diagnostics.searchCalls, 1);
  assert.equal(failed.diagnostics.toolFailures.length, 1);
  assert.equal(failed.diagnostics.toolFailures[0].code, "search_failed");
  assert.equal(failed.diagnostics.toolFailures[0].jobId, failed.jobs[1].id);
  assert.ok(!JSON.stringify(failed).includes("private details"));
  h.service.env.SEARCH.search = async () => [{ url: "https://example.org/repaired" }];
  await h.service.continueResearch(
    { researchId: r.researchId, message: "Retry after connection repair" },
    meta(2),
  );
  await h.drain();
  assert.equal(
    (await h.calls.at(-1).cb.search("ventilation evidence"))[0].url,
    "https://example.org/repaired",
  );
  const repaired = await h.service.getResearch({ researchId: r.researchId });
  assert.equal(repaired.round, 2);
  assert.equal(repaired.diagnostics.toolFailures.length, 0);
});

test("stop stays available after a mutation and unchanged cached refresh", async () => {
  class Element {
    constructor() {
      this.children = [];
      this.value = "";
      this.disabled = false;
    }
    append(child) {
      this.children.push(child);
    }
    replaceChildren() {
      this.children = [];
    }
    addEventListener() {}
  }
  const nodes = new Map();
  const document = {
    head: new Element(),
    body: new Element(),
    createElement: () => new Element(),
    getElementById(id) {
      if (!nodes.has(id)) nodes.set(id, new Element());
      return nodes.get(id);
    },
  };
  const state = {
    researchId: "fixture-run",
    message: "Synthetic question",
    messages: [],
    status: "running",
    round: 1,
    reportVersions: [],
    jobs: [],
    sourceCount: 0,
    diagnostics: { attempts: 1, maxAttempts: 8, searchCalls: 0, costNote: "fixture" },
  };
  const gadget = {
    listResearch: async () => [state],
    getResearch: async () => state,
    getReport: async () => ({ report: null, sources: [], partialFindings: [], nextCursor: null }),
    listRuns: async () => [],
    startResearch: async () => state,
    continueResearch: async () => state,
    stopResearch: async () => {
      state.status = "stopped";
      return state;
    },
  };
  const clientSource = readFileSync(new URL("./client.js", import.meta.url), "utf8");
  const ui = await runInNewContext(`(async () => { ${clientSource}; return {act,refresh}; })()`, {
    document,
    gadget,
    crypto,
    setInterval() {},
  });
  await ui.act("startResearch", { message: "Synthetic question" });
  assert.equal(nodes.get("stop").disabled, false);
  await ui.refresh();
  assert.equal(nodes.get("stop").disabled, false);
  await ui.act("continueResearch", { researchId: state.researchId, message: "Retry" });
  assert.equal(nodes.get("stop").disabled, false);
  await ui.act("stopResearch", { researchId: state.researchId });
  assert.equal(nodes.get("stop").disabled, true);
});


test("search failure categories preserve actionable safe messages without vendor details", async () => {
  for (const [error, code] of [
    ["DuckDuckGo returned a verification challenge; search is unavailable.", "search_challenged"],
    ["DuckDuckGo rate limited search; try again later.", "search_rate_limited"],
    ["DuckDuckGo account revoked.", "search_revoked"],
    ["DuckDuckGo request failed or timed out.", "search_network"],
    ["DuckDuckGo returned an unrecognized search page.", "search_response"],
    ["unknown private vendor body", "search_failed"],
  ]) {
    const h = generalHarness(), r = await planned(h);
    h.service.env.SEARCH.search = async () => { throw Error(error + " PRIVATE-BODY"); };
    await assert.rejects(h.calls[1].cb.search("query"), e => e.message.startsWith(code) && !e.message.includes("PRIVATE-BODY"));
    const state = await h.service.getResearch({researchId:r.researchId});
    assert.equal(state.diagnostics.toolFailures[0].code, code);
    assert.ok(!JSON.stringify(state).includes("PRIVATE-BODY"));
  }
});

test("citation and finding labels remain stable across pages, reopen and followup", async () => {
  const h = generalHarness(), r = await planned(h);
  const cb = h.calls[1].cb;
  const ids = [];
  for (let i=0; i<7; i++) ids.push(await cb.source({...sourceInput, url:`https://example.org/page-${i}`}));
  await cb.submit(generalReport(ids[0]));
  await h.drain();
  const review = h.calls.at(-1).cb;
  const final = generalReport(ids[0]);
  final.findings = ids.map((sourceId, i) => ({...final.findings[0], claim:`Finding ${i}`, refs:[{sourceId,quote:"Ventilation brings fresh air."}]}));
  final.answer = "Ventilation helps [S1], with independently listed sources [S7].";
  await assert.rejects(review.submit({...final, answer:"Unsupported label [S99]."}), /Inline source label/);
  assert.equal((await h.service.getReport(r)).report, null);
  await review.submit(final);
  const first = await h.service.getReport(r);
  const second = await h.service.getReport({...r,cursor:first.nextCursor});
  assert.equal(first.report.findings[0].findingLabel,"F1");
  assert.equal(second.report.findings[0].findingLabel,"F7");
  assert.equal(second.report.findings[0].refs[0].citationLabel,"S7");
  assert.equal(second.sources[0].citationLabel,"S7");
  h.reopen();
  assert.deepEqual(await h.service.getReport(r), first);
  await h.service.continueResearch({...r,message:"More detail"},meta(2));
  await h.drain();
  assert.deepEqual(await h.service.getReport({...r,version:1}), first);
});
