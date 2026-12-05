export const meta = {
  name: "autonomous-legacy-refactor",
  description: "Bounded Feathers refactoring with commit-specific verification and review",
  phases: [
    {title: "Discovery"}, {title: "Scratch & Freeze"},
    {title: "Refactor & Verify"}, {title: "Review & Report"}
  ]
};

const cfg = args ?? {};
const S = {type: "string"};
const list = items => ({type: "array", items});
const obj = properties => ({type: "object", properties, required: Object.keys(properties), additionalProperties: false});
const sha = value => typeof value === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
const within = (p, dir) => dir === "." || p === dir || p.startsWith(dir + "/");
const pathOK = p => typeof p === "string" && p.split("/").every(x => x && ![".", "..", ".git"].includes(x));
const summary = [];
let pending = null;

function integer(key, fallback, min, max) {
  const raw = cfg[key] ?? fallback;
  if (!["string", "number"].includes(typeof raw) || !/^\d+$/.test(String(raw))) throw Error("Invalid " + key);
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) throw Error("Invalid " + key);
  return n;
}
function room() {
  const n = typeof budget === "undefined" ? null : budget.remaining();
  return n == null || n >= 30000;
}
function stop(code, reason) {
  const e = Error(reason);
  e.code = code;
  throw e;
}

try {
  if (![cfg.targetDir, cfg.verifyCmd].every(s => typeof s === "string" && s.trim())) throw Error("targetDir and verifyCmd required");
  const cap = integer("maxCandidates", 8, 1, 20);
  const rounds = integer("maxDiscoveryRounds", 20, 1, 200);
  const minutes = integer("maxMinutes", 1440, 1, 10080);
  let deadline = null, clock = null;
  const fixes = integer("maxFixRounds", 2, 0, 3);
  const reviews = integer("maxReviewRounds", 1, 0, 2);
  const limit = integer("maxDepBreakLines", 40, 0, 1000000);
  const attempts = integer("maxRetries", 3, 1, 5);
  const backoff = integer("baseBackoffMs", 15000, 0, 120000);
  const timeout = integer("verifyTimeoutSeconds", 900, 1, 86400);
  const glob = cfg.frozenGlob ?? "*.frozen.*";
  if (typeof glob !== "string" || !glob.trim()) throw Error("Invalid frozenGlob");
  async function ask(label, task, schema, role = "think", retry = true, bookkeeping = false) {
    for (let i = 0; i < (retry ? attempts : 1); i++) {
      if (!bookkeeping && deadline !== null && clock >= deadline) stop("paused_time", label);
      if (!bookkeeping && !room()) stop("paused_budget", label);
      const useMech = role === "mech" || (i > 0 && i === attempts - 1 && (cfg.thinkEffort ?? "max") === "max");
      const opts = {label: label + (i ? " retry " + i : ""), schema,
        effort: useMech ? cfg.mechEffort ?? "high" : cfg.thinkEffort ?? "max"};
      const model = useMech ? cfg.mechModel ?? (role === "think" ? cfg.thinkModel : null) : cfg.thinkModel;
      if (model) opts.model = model;
      try {
        const result = await agent(task, opts);
        if (result == null) throw Error("empty response");
        return result;
      } catch (e) {
        if (!/timeout|timed out|\b(429|502|503|504)\b|econnreset|etimedout|epipe|socket hang up|overloaded|rate limit|empty response/i.test(String(e)) || !retry || i + 1 === attempts) throw e;
        log(label + ": retry " + (i + 1));
        if (typeof setTimeout === "function" && backoff) await new Promise(resolve => setTimeout(resolve, backoff * 2 ** i));
      }
    }
  }
  async function ctl(payload, bookkeeping = false) {
    const input = JSON.stringify(payload).replace(/'/g, "'\\''");
    const cmd = "printf '%s' '" + input + "' | python3 .claude/refactor/control.py";
    const receipt = await ask(payload.op, "At the original repository root execute exactly the command below. Return its single stdout JSON line verbatim as the string stdout. Never infer, repair, or regenerate a result.\n" + cmd,
      obj({stdout:S}), "mech", ["discover","queue","apply","verify","record"].includes(payload.op), bookkeeping);
    const result = JSON.parse(receipt.stdout);
    if (Number.isFinite(result.clock)) {
      clock = result.clock;
      if (deadline === null) deadline = clock + minutes * 60;
    }
    if (result.ok !== true) throw Error(result.error || "helper failed");
    return result.data;
  }
  phase("Discovery");
  const scan = await ctl({op:"discover",target:cfg.targetDir});
  if (!sha(scan.base) || !Array.isArray(scan.done)) throw Error("Invalid discovery receipt");
  const ids = new Set(scan.done);
  const seen = scan.paths.slice();
  const openItems = new Set(scan.openItems);
  let stopReason = "round_limit";
  async function* candidates() {
    if (reviews > 0) {
      for (const previous of scan.reviews) yield {candidate:previous, previous};
    }
    const candidate = obj({id:S,path:S,reason:S});
    for (let round = 1; round <= rounds; round++) {
      phase("Discovery");
      const found = await ask("Scan candidates", "Read only. Inspect commit " + scan.base + " under " + JSON.stringify(scan.target) +
        ". Rank bounded refactors by repeated change, coupling, and concrete benefit to callers. Respect project glossary and ADRs. Select up to " +
        cap + " independent candidates. Exclude overlapping paths " + JSON.stringify(seen) + ". Exclude " + JSON.stringify([...ids]), obj({candidates:list(candidate)}));
      if (!Array.isArray(found.candidates) || found.candidates.length > cap) throw Error("Invalid queue");
      const queue = [];
      for (const c of found.candidates) {
        if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(c.id) || c.id.length > 64 || !pathOK(c.path) || !within(c.path,scan.target)) throw Error("Invalid candidate");
        if (ids.has(c.id) || seen.some(p => within(p,c.path) || within(c.path,p))) continue;
        ids.add(c.id);
        seen.push(c.path);
        queue.push(c);
      }
      await ctl({op:"queue",base:scan.base,queue});
      if (!queue.length) {
        stopReason = found.candidates.length ? "no_progress" : "no_candidates";
        return;
      }
      for (const c of queue) yield {candidate:c, previous:null};
    }
  }
  for await (const {candidate:c, previous} of candidates()) {
    if (!room()) stop("paused_budget", c.id);
    phase(previous ? "Review & Report" : "Scratch & Freeze");
    const ctx = {id:c.id,path:c.path,base:previous?.base ?? scan.base,target:scan.target,glob:previous?.glob ?? glob};
    const branch = previous ? previous.branch : (await ctl({...ctx,op:"start"})).branch;
    const state = {...ctx,branch,head:previous?.head ?? scan.base};
    let {freeze=null, files=[], allowed=[], strategy="", spec="", notes="", fixRoundsUsed=0,
         reviewRoundsUsed=0} = previous ?? {};
    const initialReviews = reviewRoundsUsed;
    let verifiedHead = null, reviewedHead = null, blockers = null;
    const call = (op, more = {}) => ctl({...state,op,...more});
    const context = () => "Read git objects at " + state.head + " (git show / git diff). Candidate " + JSON.stringify(c.path) +
      ". Do not edit the repository, switch branches, stage or commit. " + JSON.stringify({strategy,notes,spec,allowed});
    async function patch(kind, instruction) {
      const proposed = await ask(kind + " " + c.id, context() + "\n" + instruction +
        "\nReturn a unified git diff relative to that commit, with correct hunk counts, a/ and b/ paths, and trailing newline. For scratch work use a private temporary copy.", obj({patch:S}));
      const result = await call("apply",{kind,patch:proposed.patch,limit,allowed});
      if (!sha(result.head) || result.head === state.head || !result.files?.length) throw Error("Invalid patch receipt");
      state.head = result.head;
      verifiedHead = null;
      reviewedHead = null;
      blockers = null;
      return result.files;
    }
    async function gate() {
      const r = await call("verify",{freeze,files,cmd:cfg.verifyCmd,timeout});
      if (r.head !== state.head || typeof r.passed !== "boolean") throw Error("Invalid verification receipt");
      verifiedHead = r.passed ? r.head : null;
      return r;
    }
    const reviewSchema = obj({head:S, blockers:list(obj({file:S,issue:S,evidence:S}))});
    async function review(label, task) {
      const r = await ask(label, context() + "\n" + task + " Return the exact reviewed SHA and evidenced blockers only.", reviewSchema);
      if (r.head !== state.head || !Array.isArray(r.blockers)) throw Error("Invalid review receipt");
      return r.blockers;
    }
    let status = "blocked_at_scratch", reason = "", halted = null;
    try {
      if (previous) {
        verifiedHead = previous.verifiedHead;
        status = "needs_review";
        const fresh = await gate();
        if (!fresh.passed) { status = "blocked_at_verify"; throw Error(fresh.diagnostics); }
      } else {
        const scratch = await ask("Scratch " + c.id, context() + "\nDissect a disposable copy to identify observable behavior, side effects and 1-2 test seams. Return findings and choose direct_freeze, dep_break, sprout_wrap, or skip. Explain a skip.", obj({strategy:S,notes:S,pinchPoints:list(S)}));
        strategy = scratch.strategy;
        notes = scratch.notes + "\n" + JSON.stringify(scratch.pinchPoints);
        if (!["direct_freeze","dep_break","sprout_wrap","skip"].includes(strategy)) throw Error("Unknown strategy");
        if (strategy === "skip") stop("skipped", scratch.notes);
        if (!scratch.pinchPoints?.length) throw Error("No characterization seam identified");
        if (strategy === "dep_break") {
          status = "blocked_at_dep_break";
          await patch("dep","Propose only a zero-logic dependency seam within the candidate, at most " + limit + " changed lines.");
          const depIssues = await review("Review dependency break","Compare " + state.base + ".." + state.head + " for observable behavior changes.");
          if (depIssues.length) throw Error(JSON.stringify(depIssues));
          const first = await gate();
          if (!first.passed) throw Error(first.diagnostics);
        }
        status = "blocked_at_freeze";
        files = await patch("freeze","Add only new characterization tests matching " + glob + ". Capture observed behavior at the selected seams through their public interfaces, including legacy quirks. Work one observable example at a time; use independently observed expectations and avoid internal mocks. Ensure the project runner executes them.");
        freeze = state.head;
        for (let i = 0; i < 2; i++) {
          const r = await gate();
          if (!r.passed) throw Error(r.diagnostics);
        }
        phase("Refactor & Verify");
        status = "blocked_at_spec";
        const design = await ask("Spec " + c.id,context() + "\nSupply exact allowed production file paths, a concrete refactor goal, approved seams and binary exit criteria. For sprout_wrap isolate logic in a pure helper with minimal call-site changes.",obj({allowed:list(S),spec:S}));
        allowed = design.allowed;
        spec = design.spec;
        if (!allowed?.length || !allowed.every(p => pathOK(p) && within(p,c.path)) || !spec.trim()) throw Error("Invalid spec");
        status = "blocked_at_implement";
        await patch("implement","Implement the spec in bounded TDD slices. Preserve frozen behavior.");
        status = "blocked_at_verify";
        let v = await gate();
        while (!v.passed && fixRoundsUsed < fixes) {
          fixRoundsUsed++;
          await patch("fix","Fix only this gate failure: " + v.diagnostics);
          v = await gate();
        }
        if (!v.passed) throw Error(v.diagnostics);
      }
      phase("Review & Report");
      status = "needs_review";
      while (reviewRoundsUsed - initialReviews < reviews) {
        reviewRoundsUsed++;
        blockers = await review("Review " + c.id,"Review the full diff from " + state.base + " to " + state.head +
          " including pre-freeze changes. Check contract, scope, errors, races and logic against the spec. Ignore style.");
        reviewedHead = state.head;
        if (!blockers.length && verifiedHead === reviewedHead) { status = "green"; break; }
        status = "blocked_after_review";
        await patch("resolve","Resolve only the following blockers: " + JSON.stringify(blockers));
        const after = await gate();
        if (!after.passed) throw Error(after.diagnostics);
        status = "needs_review";
      }
    } catch (e) {
      reason = String(e.message || e);
      if (e.code === "skipped") status = "skipped";
      if (["paused_budget","paused_time"].includes(e.code)) halted = e.code;
    }
    pending = {...state,strategy,status,reason,freeze,files,spec,notes,allowed,verifiedHead,reviewedHead,blockers,fixRoundsUsed,reviewRoundsUsed};
    const saved = await ctl({...state,op:"record",entry:pending,previous}, true);
    if (saved.recorded !== true || saved.head !== state.head) throw Error("Ledger write unconfirmed");
    if (["green","skipped"].includes(status)) openItems.delete(c.id);
    else openItems.add(c.id);
    summary.push(pending);
    pending = null;
    if (halted) stop(halted,c.id);
  }
  return {status:stopReason === "round_limit" ? "paused_round_limit" : openItems.size ? "finished_with_open_items" : "done",reason:stopReason,openItems:[...openItems],processed:summary.length,summary};
} catch (e) {
  return {status:["paused_time","paused_budget"].includes(e.code) ? e.code : "stopped",reason:String(e.message || e),processed:summary.length,summary,pending};
}
