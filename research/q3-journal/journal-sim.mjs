// Simulation of resume policies for a dynamic-workflow journal.
//   global   : key chained in global issue order, first miss => every later
//              call runs live (fish 0.1.0, Claude Code 2.1.187 per internals.md).
//   lineage  : key chained along the call's branch (pipeline item, parallel
//              thunk), first miss => every later call runs live. Model of
//              Claude Code 2.1.347: the key is measured, the invalidation rule
//              is taken from the tool description.
//   proposal : identity = scope path + content hash + occurrence. Cached
//              results are served in ORIGINAL start order; a writer that must
//              run (changed, new, unfinished, removed) sets a barrier at its
//              original position; read-only calls set none.
// Safety oracle (same for all policies): a cached result is exposed to a side
// effect if a writer that started before it in the original run was not
// itself reused unchanged, or if a new writer inserted before it was issued
// before the result was served.
// No dependencies. Usage: node journal-sim.mjs
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";

const H = (s) => createHash("sha256").update(s).digest("hex");
const latencyOf = (seed, prompt) => 2 + (parseInt(H(`${seed}:${prompt}`).slice(0, 4), 16) % 40);
const resultOf = (prompt) => `R${H(prompt).slice(0, 8)}`;

class Run {
  constructor({ policy, journal = null, seed, edit = (p) => p }) {
    Object.assign(this, { policy, old: journal, seed, edit });
    this.als = new AsyncLocalStorage();
    this.root = this.newScope("root", { prev: "root" });
    this.entries = [];
    this.racyScopes = new Set();
    this.trace = [];
    this.clock = 0;
    this.epoch = 0;
    this.prev = "";
    this.diverged = false;
    this.live = 0;
    this.seq = 0;
    this.barrier = Number.POSITIVE_INFINITY;
    this.decided = new Set();
    this.waiters = [];
    this.inFlight = 0;
    this.quiescenceArmed = false;
    if (journal) {
      this.seq = Math.max(-1, ...journal.entries.map((e) => e.seq)) + 1;
      this.byCc = new Map(journal.entries.filter((e) => e.done).map((e) => [e.ccKey, e]));
      this.byLin = new Map(journal.entries.filter((e) => e.done).map((e) => [e.linKey, e]));
      this.byId = new Map(journal.entries.map((e) => [e.identity, e]));
      this.bySlot = new Map(journal.entries.map((e) => [e.slot, e]));
    }
  }
  newScope(path, lineage) {
    return { path, n: 0, occ: new Map(), inFlight: 0, lastIssueEpoch: -1, lineage };
  }
  scope() {
    return this.als.getStore() ?? this.root;
  }

  // ---- proposal bookkeeping ----
  undecidedBelow(seq) {
    return this.old.entries.some((e) => e.seq < seq && !this.decided.has(e.seq));
  }
  minUndecided() {
    let m = Number.POSITIVE_INFINITY;
    for (const e of this.old.entries) if (!this.decided.has(e.seq)) m = Math.min(m, e.seq);
    return m;
  }
  setBarrier(seq) {
    if (seq < this.barrier) this.barrier = seq;
    this.wake();
  }
  decide(e) {
    this.decided.add(e.seq);
    this.wake();
  }
  wake() {
    const ws = this.waiters;
    this.waiters = [];
    for (const w of ws) w();
  }
  armQuiescence() {
    if (this.quiescenceArmed) return;
    this.quiescenceArmed = true;
    setImmediate(() => {
      this.quiescenceArmed = false;
      if (this.inFlight > 0 || this.waiters.length === 0) return;
      // Nothing can progress: the earliest undecided entry will never come
      // back. It was removed from the script (or is unreachable now).
      const m = this.old.entries.filter((e) => !this.decided.has(e.seq)).sort((a, b) => a.seq - b.seq)[0];
      if (!m) return;
      if (m.writes) this.barrier = Math.min(this.barrier, m.seq);
      this.decide(m);
    });
  }
  async mayServe(e) {
    for (;;) {
      if (e.seq >= this.barrier) return false;
      if (!this.undecidedBelow(e.seq)) return true;
      await new Promise((r) => {
        this.waiters.push(r);
        this.armQuiescence();
      });
    }
  }

  async agent(rawPrompt, opts = {}) {
    const prompt = this.edit(rawPrompt);
    if (prompt === null) return null; // call removed from the script
    const writes = opts.writes !== false; // unknown => writer (conservative)
    const sc = this.scope();
    const slot = `${sc.path}/a${sc.n++}`;
    const content = H(`${prompt}\0${JSON.stringify({ writes })}`).slice(0, 16);
    const k = sc.occ.get(content) ?? 0;
    sc.occ.set(content, k + 1);
    const identity = `${sc.path}|${content}#${k}`;
    if (sc.inFlight > 0 && sc.lastIssueEpoch !== this.epoch) this.racyScopes.add(sc.path);
    sc.lastIssueEpoch = this.epoch;
    const ccKey = H(`${this.prev}\0${prompt}\0${writes}`);
    this.prev = ccKey;
    const linKey = H(`${sc.lineage.prev}\0${prompt}\0${writes}`);
    sc.lineage.prev = linKey;

    const match = this.old ? this.byId.get(identity) : undefined;
    const cp = this.old && !match && !this.old.racyScopes.has(sc.path) ? this.bySlot.get(slot) : undefined;
    const ev = { issued: this.clock++, writes, matchSeq: match?.seq ?? null, cpSeq: cp?.seq ?? null };
    this.trace.push(ev);

    let hit = null;
    if (this.old && this.policy === "global") {
      if (!this.diverged && this.byCc.has(ccKey)) hit = this.byCc.get(ccKey);
      else this.diverged = true;
    }
    if (this.old && this.policy === "lineage") {
      if (!this.diverged && this.byLin.has(linKey)) hit = this.byLin.get(linKey);
      else this.diverged = true;
    }
    if (this.old && this.policy === "proposal") {
      if (match && !this.decided.has(match.seq)) {
        if (match.done && (await this.mayServe(match))) hit = match;
        else if (writes) this.barrier = Math.min(this.barrier, match.seq);
        this.decide(match);
      } else if (writes) {
        // Changed or inserted writer: it lands where its slot stood in the
        // original run, or as early as anything still undecided.
        this.setBarrier(cp ? cp.seq : this.minUndecided());
      }
    }

    if (hit) {
      ev.kind = "hit";
      ev.seq = hit.seq;
      ev.served = this.clock++;
      this.entries.push({ ...hit });
      await Promise.resolve();
      return hit.result;
    }
    ev.kind = "live";
    this.live++;
    const entry = { seq: this.seq++, slot, identity, ccKey, linKey, prompt, writes, done: false };
    this.entries.push(entry);
    sc.inFlight++;
    this.inFlight++;
    await new Promise((r) => setTimeout(r, latencyOf(this.seed, prompt)));
    sc.inFlight--;
    this.inFlight--;
    this.epoch++;
    entry.done = true;
    entry.result = resultOf(prompt);
    if (this.waiters.length) this.armQuiescence();
    return entry.result;
  }

  async parallel(thunks) {
    const parent = this.scope();
    const id = `${parent.path}/par${parent.n++}`;
    return Promise.all(
      thunks.map((th, i) =>
        this.als.run(this.newScope(`${id}[${i}]`, { prev: H(`${parent.lineage.prev}\0${id}[${i}]`) }), th),
      ),
    );
  }

  async pipeline(items, ...stages) {
    const parent = this.scope();
    const id = `${parent.path}/pipe${parent.n++}`;
    return Promise.all(
      items.map(async (item, i) => {
        let v = item;
        const lineage = { prev: H(`${parent.lineage.prev}\0${id}[${i}]`) };
        for (let s = 0; s < stages.length; s++) {
          const prev = v;
          v = await this.als.run(this.newScope(`${id}[${i}].s${s}`, lineage), () => stages[s](prev, item, i));
        }
        return v;
      }),
    );
  }

  journal() {
    return { entries: this.entries, racyScopes: this.racyScopes };
  }
}

function exposedHits(run, old) {
  const reused = new Set(run.trace.filter((e) => e.kind === "hit").map((e) => e.seq));
  const oldWriters = old.entries.filter((e) => e.writes);
  const newWriters = run.trace.filter((e) => e.kind === "live" && e.writes && e.matchSeq === null);
  let bad = 0;
  for (const h of run.trace.filter((e) => e.kind === "hit")) {
    const staleWriter = oldWriters.some((w) => w.seq < h.seq && !reused.has(w.seq));
    const insertedBefore = newWriters.some((n) => n.issued < h.served && (n.cpSeq === null || n.cpSeq < h.seq));
    if (staleWriter || insertedBefore) bad++;
  }
  return bad;
}

// ---- Workflow shapes (writes:false = read-only agent) ----
const ITEMS = ["a", "b", "c", "d", "e", "f"];
const SHAPES = {
  "parallel 1 etape": (rt) => rt.parallel(ITEMS.map((x) => () => rt.agent(`audit ${x}`, { writes: false }))),
  "pipeline 2 etapes": (rt) =>
    rt.pipeline(ITEMS, (x) => rt.agent(`audit ${x}`, { writes: false }), (r, x) => rt.agent(`fix ${x} ${r}`)),
  "pipeline 3 etapes": (rt) =>
    rt.pipeline(
      ITEMS,
      (x) => rt.agent(`audit ${x}`, { writes: false }),
      (r, x) => rt.agent(`fix ${x} ${r}`),
      (r, x) => rt.agent(`verify ${x} ${r}`, { writes: false }),
    ),
  "parallel de pipelines": (rt) =>
    rt.parallel(
      ["front", "back"].map((g) => () =>
        rt.pipeline(ITEMS.slice(0, 3), (x) => rt.agent(`scan ${g} ${x}`, { writes: false }), (r) => rt.agent(`patch ${g} ${r}`)),
      ),
    ),
  "boucle jusqu'a sec": async (rt) => {
    const seen = new Set();
    let dry = 0;
    for (let round = 0; dry < 2 && round < 8; round++) {
      const found = await rt.parallel([0, 1, 2].map((f) => () => rt.agent(`find round ${round} finder ${f}`, { writes: false })));
      const fresh = found.filter((r) => r && parseInt(r[1], 16) % 2 === 0 && round < 4 && !seen.has(r));
      if (!fresh.length) {
        dry++;
        continue;
      }
      dry = 0;
      for (const r of fresh) seen.add(r);
      await rt.pipeline(fresh, (r) => rt.agent(`confirm ${r}`, { writes: false }));
    }
    return [...seen];
  },
  "concurrence a la main": (rt) =>
    Promise.all(ITEMS.map(async (x) => rt.agent(`fix ${x} ${await rt.agent(`audit ${x}`, { writes: false })}`))),
  "sequence lecteurs/ecrivains": async (rt) => {
    const plan = await rt.agent("plan migration", { writes: false });
    const a = await rt.agent(`migrate part 1 ${plan}`);
    if (rt.extra) await rt.agent("lint everything", { writes: rt.extra === "writer" });
    const b = await rt.agent(`review part 1 ${a}`, { writes: false });
    const c = await rt.agent(`migrate part 2 ${plan}`);
    return rt.agent(`final check ${b} ${c}`, { writes: false });
  },
};

const POLICIES = ["global", "lineage", "proposal"];
async function experiment(name, shape, { edit, extra } = {}) {
  const runs = Object.fromEntries(POLICIES.map((p) => [p, []]));
  const bad = Object.fromEntries(POLICIES.map((p) => [p, 0]));
  let total = 0;
  for (let seed = 1; seed <= 30; seed++) {
    const first = new Run({ policy: "record", seed });
    await shape(first);
    total = first.live;
    for (const policy of POLICIES) {
      const rt = new Run({ policy, journal: first.journal(), seed: seed + 1000, edit });
      rt.extra = extra;
      await shape(rt);
      runs[policy].push(rt.live);
      bad[policy] += exposedHits(rt, first.journal());
    }
  }
  const avg = (a) => (a.reduce((x, y) => x + y, 0) / a.length).toFixed(1).padStart(4);
  const col = (p) => `${avg(runs[p])} relances, ${String(bad[p]).padStart(3)} exposees`;
  console.log(`${name.padEnd(28)} ${String(total).padStart(2)} agents | global ${col("global")} | lignee ${col("lineage")} | proposition ${col("proposal")}`);
}

console.log("\n== 1. Reprise a l'identique d'un run termine (30 minutages differents) ==");
for (const [name, shape] of Object.entries(SHAPES)) await experiment(name, shape);

console.log("\n== 2. On modifie un agent lecteur ==");
const editReader = (p) => (p === "audit c" ? "audit c (v2)" : p);
for (const name of ["pipeline 2 etapes", "pipeline 3 etapes", "concurrence a la main"])
  await experiment(name, SHAPES[name], { edit: editReader });
await experiment("sequence (review part 1)", SHAPES["sequence lecteurs/ecrivains"], {
  edit: (p) => (p.startsWith("review part 1") ? `${p} v2` : p),
});

console.log("\n== 3. On modifie un agent ecrivain ==");
const editFixC = (p) => (p.startsWith("fix c") ? `${p} v2` : p);
await experiment("pipeline 2 etapes (fix c)", SHAPES["pipeline 2 etapes"], { edit: editFixC });
await experiment("pipeline 3 etapes (fix c)", SHAPES["pipeline 3 etapes"], { edit: editFixC });
await experiment("concurrence main (fix c)", SHAPES["concurrence a la main"], { edit: editFixC });
await experiment("sequence (migrate part 1)", SHAPES["sequence lecteurs/ecrivains"], {
  edit: (p) => (p.startsWith("migrate part 1") ? `${p} v2` : p),
});

console.log("\n== 4. On ajoute ou retire un agent ==");
await experiment("ajout d'un ecrivain", SHAPES["sequence lecteurs/ecrivains"], { extra: "writer" });
await experiment("ajout d'un lecteur", SHAPES["sequence lecteurs/ecrivains"], { extra: "reader" });
await experiment("retrait d'un ecrivain", SHAPES["sequence lecteurs/ecrivains"], {
  edit: (p) => (p.startsWith("migrate part 1") ? null : p),
});
