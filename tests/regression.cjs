// Run with: node tests/regression.cjs
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const cp = require("node:child_process");
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
const source = path.resolve(__dirname, "..");
const code = fs.readFileSync(path.join(source,".claude/workflows/autonomous-legacy-refactor.js"),"utf8");
const run = new AsyncFunction("args","agent","budget","phase","log",code.replace(/^export const meta/, "const meta"));
const addTest = "diff --git a/test.frozen.py b/test.frozen.py\nnew file mode 100644\n--- /dev/null\n+++ b/test.frozen.py\n@@ -0,0 +1,2 @@\n+from src.calc import double\n+assert double(3) == 6\n";
const patch = (a,b) => "--- a/src/calc.py\n+++ b/src/calc.py\n@@ -1,2 +1,2 @@\n def double(n):\n-    return " + a + "\n+    return " + b + "\n";

async function scenario(mode) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(),"refactor-test-"));
  const originalTmp = process.env.TMPDIR;
  if (mode === "junit") {
    const link = path.join(repo,"tmp-link");
    fs.symlinkSync(os.tmpdir(),link);
    process.env.TMPDIR = link;
  }
  const git = (...args) => cp.execFileSync("git",args,{cwd:repo,encoding:"utf8"}).trim();
  try {
    git("init","-q");
    git("config","user.name","Workflow test");
    git("config","user.email","test@example.invalid");
    fs.cpSync(path.join(source,".claude"),path.join(repo,".claude"),{recursive:true});
    fs.mkdirSync(path.join(repo,"src"));
    fs.writeFileSync(path.join(repo,"src/calc.py"),"def double(n):\n    return n + n\n");
    fs.writeFileSync(path.join(repo,"verify_fixture.py"), [
      "import json, os, runpy",
      "from pathlib import Path",
      "from xml.etree import ElementTree as ET",
      "from src.calc import double",
      "assert double(0) == 0",
      "suite = ET.Element('testsuite')",
      "executed = []",
      "for file in sorted(Path('.').glob('*.frozen.py')):",
      "    runpy.run_path(str(file))",
      "    executed.append(str(file))",
      "    ET.SubElement(suite, 'testcase', file=str(file), name=file.stem)",
      "if os.environ.get('USE_JUNIT'):",
      "    ET.ElementTree(suite).write(os.environ['REFACTOR_JUNIT_FILE'])",
      "else:",
      "    Path(os.environ['REFACTOR_EXECUTED_FILE']).write_text(json.dumps(executed))"
    ].join("\n"));
    if (mode === "multi") fs.writeFileSync(path.join(repo,"src/extra.py"),"pass\n");
    git("add",".");
    git("commit","-qm","fixture");
    const base = git("rev-parse","HEAD");
    let dependencyReviews = 0;
    let reviews = 0, records = 0, remaining = 100000;
    const normalCmd = mode === "dirty checkout" ? "touch untracked-output" : mode === "missing evidence" ? "true" :
      "PYTHONDONTWRITEBYTECODE=1 python3 verify_fixture.py";
    const trigger = "grep -q 'return 0' src/calc.py";
    const cmd = mode === "verify timeout" ? trigger + ' && exec sleep 10; ' + normalCmd :
      mode === "late dirty" ? trigger + ' && touch untracked; ' + normalCmd :
      mode === "junit" ? "USE_JUNIT=1 " + normalCmd : normalCmd;
    let secondRun = false, scans = 0;
    const execute = () => run({maxDiscoveryRounds:mode === "round limit" ? 1 : 20,verifyTimeoutSeconds:mode === "verify timeout" ? 1 : 900,targetDir:"src",verifyCmd:cmd,maxDepBreakLines:mode === "dep limit" ? 1 : 40,baseBackoffMs:0,maxReviewRounds:mode === "re-review" ? 2 : mode === "no review" ? 0 : 1},async (task,{label}) => {
      if (task.startsWith("At the original")) {
        if (mode === "record fails" && label.startsWith("record")) {
          records++;
          throw Error("504");
        }
        const stdout = cp.execSync(task.split("\n").slice(1).join("\n"),{cwd:repo,encoding:"utf8"});
        if (label === "record" && ++records === 1 && mode === "ledger timeout") throw Error("504");
        if (label === "apply" && mode === "lost patch receipt" && task.includes('"kind":"implement"')) throw Error("504");
        if (mode === "budget" && label === "verify" && task.includes('"kind"') === false && task.includes('"files":["test.frozen.py"]') &&
            git("log","--all","--format=%s").includes("implement(calc)")) remaining = 0;
        if (mode === "time limit") {
          const receipt = JSON.parse(stdout);
          receipt.clock = label === "record" ? 1000 + 24 * 60 * 60 : label === "discover" ? 1000 : 1000 + 24 * 60 * 60 - 1;
          return {stdout:JSON.stringify(receipt)};
        }
        return {stdout};
      }
      if (label === "Scan candidates") {
        scans++;
        if (mode === "multi" && scans === 1) return {candidates:[{id:"calc",path:"src/calc.py",reason:"first"}]};
        if (mode === "multi" && scans === 2) return {candidates:[{id:"extra",path:"src/extra.py",reason:"second"}]};
        if (mode === "multi" && scans === 3) return {candidates:[{id:"alias",path:"src",reason:"overlap"}]};
      }
      if (label === "Scratch extra") return {strategy:"skip",notes:"no change needed",pinchPoints:[]};
      if (label === "Scan candidates" && task.endsWith('Exclude ["calc"]')) return {candidates:[]};
      if (label === "Scan candidates") return {candidates:[{id:"calc",path:mode === "sprout" ? "src/calc.py" : "src",reason:"bounded"}]};
      if (label === "Scratch calc") return {strategy:["dep limit","dep success"].includes(mode) ? "dep_break" : mode === "sprout" ? "sprout_wrap" : mode === "skip" ? "skip" : "direct_freeze",notes:"pure",pinchPoints:["double"]};
      if (label === "dep calc") return {patch:patch("n + n","2 * n")};
      if (label === "freeze calc") return {patch:addTest};
      if (label === "Spec calc") return {spec:"Preserve results",allowed:["src/calc.py"]};
      if (label === "Review dependency break") {
        dependencyReviews++;
        return {head:task.match(/objects at ([0-9a-f]+)/)[1],blockers:[]};
      }
      if (mode === "sprout" && label === "implement calc") {
        return {patch:"--- a/src/calc.py\n+++ b/src/calc.py\n@@ -1,2 +1,5 @@\n+def twice(n):\n+    return 2 * n\n+\n def double(n):\n-    return n + n\n+    return twice(n)\n"};
      }
      if (label === "implement calc") return {patch:mode === "dep success" ? patch("2 * n","n * 2") :
        patch("n + n",["verify timeout","fix recovery","exhaust fixes","late dirty"].includes(mode) ? "0" : "2 * n")};
      if (label === "fix calc") {
        const old = git("show",task.match(/objects at ([0-9a-f]+)/)[1] + ":src/calc.py").split("return ")[1];
        return {patch:patch(old, mode === "exhaust fixes" ? String(Number(old)+1) : "n * 2")};
      }
      if (label === "resolve calc") return {patch:patch("2 * n",mode === "broken resolve" ? "0" : "n * 2")};
      if (label.startsWith("Review calc")) {
        reviews++;
        if (mode === "dep success") assert.ok(task.includes("full diff from " + base));
        if (mode === "review timeout" && !secondRun) return null;
        return {head:task.match(/objects at ([0-9a-f]+)/)[1],blockers:reviews === 1 && ["last fix","re-review","broken resolve"].includes(mode) ? [{file:"src/calc.py",issue:"fixture",evidence:"fixture"}] : []};
      }
      throw Error("unexpected " + label);
    },{remaining:()=>remaining},()=>{},()=>{});
    const result = await execute();
    if (mode === "record fails") {
      assert.equal(records,3);
      assert.equal(result.status,"stopped");
      assert.equal(result.processed,0);
      assert.deepEqual(result.summary,[]);
      assert.equal(result.pending.status,"green");
      assert.equal(git("rev-parse",result.pending.branch),result.pending.head);
      assert.equal(fs.existsSync(path.join(repo,".git/autonomous-legacy-refactor/ledger.json")),false);
      console.log("PASS",mode);
      return;
    }
    if (mode === "multi") {
      assert.deepEqual(result.summary.map(e=>[e.id,e.status]),[["calc","green"],["extra","skipped"]]);
      assert.equal(result.reason,"no_progress");
      assert.equal(scans,3);
      assert.equal(git("branch","--list","refactor/*").split("\n").length,2);
      console.log("PASS",mode);
      return;
    }
    if (mode === "time limit") assert.equal(result.status,"paused_time");
    if (mode === "round limit") assert.equal(result.status,"paused_round_limit");
    const expected = {"skip":"skipped","late dirty":"blocked_at_verify","broken resolve":"blocked_after_review","exhaust fixes":"blocked_at_verify","review timeout":"needs_review","last fix":"needs_review","no review":"needs_review",
      "missing evidence":"blocked_at_freeze","dirty checkout":"blocked_at_freeze","dep limit":"blocked_at_dep_break","budget":"needs_review"}[mode] || "green";
    assert.equal(result.processed,1,JSON.stringify(result));
    assert.equal(result.summary[0].status,expected,JSON.stringify(result));
    const entry = result.summary[0];
    if (mode === "dep success") {
      assert.equal(dependencyReviews,1);
      assert.equal(reviews,1);
      assert.match(git("log","--format=%s",base+".."+entry.head),/^dep\(calc\)/m);
    }
    if (expected === "needs_review") {
      assert.equal(entry.verifiedHead, entry.head);
      assert.equal(entry.reviewedHead, null);
      assert.equal(entry.blockers, null);
    }
    if (mode === "review timeout") {
      assert.equal(reviews,3);
      const branches = git("show-ref","--heads");
      secondRun = true;
      const resumed = await execute();
      assert.equal(resumed.status,"done");
      assert.equal(resumed.processed,1);
      assert.equal(resumed.summary[0].status,"green");
      assert.equal(resumed.summary[0].reviewedHead,entry.head);
      result.summary = resumed.summary;
      assert.equal(git("show-ref","--heads"),branches);
    }
    if (["fix recovery","verify timeout"].includes(mode)) assert.equal(entry.fixRoundsUsed,1);
    if (mode === "exhaust fixes") assert.equal(entry.fixRoundsUsed,2);
    if (expected === "green") assert.equal(result.summary[0].verifiedHead,result.summary[0].reviewedHead);
    if (mode === "budget") assert.equal(result.status,"paused_budget");
    const ledger = JSON.parse(fs.readFileSync(path.join(repo,".git/autonomous-legacy-refactor/ledger.json")));
    assert.equal(ledger.length,1);
    assert.deepEqual(ledger,result.summary);
    assert.equal(git("rev-parse","HEAD"),base);
    assert.equal(git("status","--porcelain"),"");
    console.log("PASS",mode);
  } finally {
    if (originalTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = originalTmp;
    fs.rmSync(repo,{recursive:true,force:true}); }
}
(async () => {
  const config = {targetDir:"src",verifyCmd:"true",baseBackoffMs:0};
  for (const value of [0,-1,"1.5",NaN]) {
    let calls = 0;
    const r = await run({...config,maxRetries:value},()=>{calls++;},{remaining:()=>null},()=>{},()=>{});
    assert.equal(r.status,"stopped");
    assert.equal(calls,0);
    assert.match(r.reason,/maxRetries/);
  }
  for (const [failure,expectedCalls] of [["markdown",1],["permission denied",1],["504",3]]) {
    let calls = 0;
    const result = await run(config,()=>{
      calls++;
      if (failure === "markdown") return {stdout:"```json\n{}\n```"};
      throw Error(failure);
    },{remaining:()=>null},()=>{},()=>{});
    assert.equal(result.status,"stopped");
    assert.equal(result.processed,0);
    assert.equal(calls,expectedCalls);
  }
  console.log("PASS configuration and discovery failure cases");
  for (const mode of ["multi","round limit","time limit","record fails","success","review timeout","no review","last fix","re-review","ledger timeout","lost patch receipt","missing evidence","budget","dep limit","dirty checkout","fix recovery","verify timeout","exhaust fixes","broken resolve","dep success","sprout","skip","late dirty","junit"]) await scenario(mode);
})().catch(e=>{console.error(e);process.exitCode=1;});
