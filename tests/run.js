// Run with:  node tests/run.js
// Checks the parsing rules and the Jira search builder. No dependencies.
const fs = require("fs");
const path = require("path");
const assert = require("assert");
const P = require("../parsers.js");

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log("ok   " + name); }
  catch (e) { fail++; console.log("FAIL " + name + "\n     " + e.message); }
}

// The Jira search builder lives in app.js (browser file): take its source text.
const appSrc = fs.readFileSync(path.join(__dirname, "..", "app.js"), "utf8").replace(/\r\n/g, "\n");
const m = appSrc.match(/function jqlFromInput\(input\) \{[\s\S]*?\n\}\n/);
if (!m) throw new Error("jqlFromInput not found in app.js");
const jqlFromInput = new Function("return (" + m[0] + ")")();

test("header: a long sentence with 'priority' and 'type' is data, not a header", () => assert.strictEqual(P.looksLikeHeader(["Fix the high priority type mismatch in payoff screen", "Details of the type issue"]), false));
test("header: real header row is still a header", () => assert.strictEqual(P.looksLikeHeader(["Issue Key", "Summary", "Priority", "Issue Type"]), true));

test("jql: keys", () => assert.strictEqual(jqlFromInput("TIC03-1, tic03-2"), "key in (TIC03-1, TIC03-2) ORDER BY key ASC"));
test("jql: trailing comma", () => assert.strictEqual(jqlFromInput("TIC03-1,"), "key in (TIC03-1) ORDER BY key ASC"));
test("jql: one version", () => assert.strictEqual(jqlFromInput("7.41.1"), 'fixVersion = "7.41.1" ORDER BY key ASC'));
test("jql: version with brackets", () => assert.strictEqual(jqlFromInput("7.41.1 (Core)"), 'fixVersion = "7.41.1 (Core)" ORDER BY key ASC'));
test("jql: two versions", () => assert.strictEqual(jqlFromInput("7.41.1, 7.40.1"), 'fixVersion in ("7.41.1", "7.40.1") ORDER BY key ASC'));
test("jql: raw JQL kept", () => assert.strictEqual(jqlFromInput("project = TIC03 ORDER BY key"), "project = TIC03 ORDER BY key"));
test("jql: keys with semicolon", () => assert.strictEqual(jqlFromInput("TIC03-1; TIC03-2"), "key in (TIC03-1, TIC03-2) ORDER BY key ASC"));

test("sites token: All is not parsed here, Core and PP are", () => {
  const r = P.parseSitesToken("Core, Partner Portal");
  assert.deepStrictEqual(r.slice().sort(), ["Core", "Partner Portal"].sort());
});
test("header detection: a Jira key row is not a header", () => assert.strictEqual(P.looksLikeHeader(["Task", "TIC03-5", "Summary"]), false));
test("header detection: real header", () => assert.strictEqual(P.looksLikeHeader(["Issue Type", "Issue Key", "Summary", "Priority"]), true));
test("struck row", () => assert.strictEqual(P.isStruckRow(["~~TIC03-1~~", "x"]), true));
test("quoted cell round trip", () => {
  const rows = P.parseDelimitedRows('a\t"b ""q"" c"\td', "\t");
  assert.deepStrictEqual(rows[0], ["a", 'b "q" c', "d"]);
});
test("parseTicketPaste: bug goes to defects, flags set", () => {
  const txt = "Issue Type\tIssue Key\tSummary\tPriority\nBug\tTIC03-9\tFix crash\tHigh";
  const r = P.parseTicketPaste(txt, ["Core"]);
  const rec = Array.isArray(r) ? r[0] : null;
  assert.ok(rec, "no record");
  assert.strictEqual(rec.section, "cdd");
  assert.strictEqual(rec.priorityGiven, true);
  assert.strictEqual(rec.datafixGiven, false);
});

console.log("\n" + pass + " passed, " + fail + " failed");
process.exit(fail ? 1 : 0);
