/* Parsing helpers for the paste-first workflow.
 * Kept in a separate, dependency-free module so it can be unit tested in Node
 * and reused by app.js in the browser.
 */

const MONTHS = ["january","february","march","april","may","june","july","august","september","october","november","december"];

// Reads the date formats people actually type or paste. Slash/dash/dot numeric
// dates are read as US month/day/year (this is a US program, and Jira shows
// 12/22/2026); when the first number is above 12 it must be the day, so
// 22/12/2026 still works. Returns "yyyy-mm-dd" or null.
function parseDateFlexible(raw) {
  if (!raw) return null;
  let s = String(raw).toLowerCase();
  s = s.replace(/\([^)]*\)/g, " ");                                   // (EST), (Tuesday)
  s = s.replace(/\b(mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)[a-z]*\b\.?/g, " "); // weekday names
  s = s.replace(/(\d)t\d{1,2}:\d{2}[^ ]*/g, "$1");                      // ISO "T22:00:00Z"
  s = s.replace(/\b\d{1,2}:\d{2}(:\d{2})?(\.\d+)?\s*(am|pm)?\b/g, " ");   // times, ISO "T10:00:00"
  s = s.replace(/\b(utc|gmt|est|edt|cst|cdt|mst|mdt|pst|pdt|z)\b/g, " ");
  s = s.replace(/(\d+)(st|nd|rd|th)\b/g, "$1");                          // ordinals
  s = s.replace(/\bof\b/g, " ").replace(/,/g, " ").replace(/\s+/g, " ").trim();

  let m;
  // yyyy-mm-dd, yyyy/mm/dd, yyyy.mm.dd
  m = s.match(/^(\d{4})[\/.\-](\d{1,2})[\/.\-](\d{1,2})$/);
  if (m) return isoFrom(+m[1], +m[2], +m[3]);

  // mm/dd/yyyy (US), also with - or . ; dd/mm/yyyy when the first number is above 12
  m = s.match(/^(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{2}|\d{4})$/);
  if (m) {
    let mo = +m[1], d = +m[2];
    if (mo > 12 && d <= 12) { const t = mo; mo = d; d = t; }
    return isoFrom(fullYear(m[3]), mo, d);
  }

  // text months, any separator: "22 dec 2026", "dec 22 2026", "22-dec-2026", "december 22, 2026"
  s = s.replace(/[.\/\-]/g, " ").replace(/\s+/g, " ").trim();
  m = s.match(/^(\d{1,2}) ([a-z]+) (\d{2}|\d{4})$/);
  if (m) {
    const mo = monthIndex(m[2]);
    if (mo !== -1) return isoFrom(fullYear(m[3]), mo + 1, +m[1]);
  }
  m = s.match(/^([a-z]+) (\d{1,2}) (\d{2}|\d{4})$/);
  if (m) {
    const mo = monthIndex(m[1]);
    if (mo !== -1) return isoFrom(fullYear(m[3]), mo + 1, +m[2]);
  }
  return null;
}

function fullYear(y) { return y.length === 2 ? 2000 + (+y) : +y; }

function monthIndex(name) {
  name = name.toLowerCase();
  if (name === "sept") return 8;
  if (name.length < 3) return -1;
  for (let i = 0; i < MONTHS.length; i++) {
    if (MONTHS[i].startsWith(name)) return i;
  }
  return -1;
}

// Builds "yyyy-mm-dd", or null when the day/month/year can't be a real date.
function isoFrom(y, mo, d) {
  if (!(y >= 2000 && y <= 2100) || !(mo >= 1 && mo <= 12) || !(d >= 1)) return null;
  if (d > new Date(Date.UTC(y, mo, 0)).getUTCDate()) return null;
  return `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

const PACKAGE_SYNONYMS = {
  LESSOR_PORTAL: ["lessorportal", "lessor"],
  WINDOWS_SERVICE: ["windowsservice", "windowservice", "winservice"],
  WEB_API: ["webapi", "web"],
  DATABASE: ["database", "db"],
  REPORTS: ["reports", "report"],
  APPSETTINGS_CONFIG: ["appsettingsconfig", "appsettings", "appsettingconfig", "appconfig"],
};

function normalizePkgToken(tok) {
  return tok.toLowerCase().replace(/[^a-z]/g, "");
}

function matchPackageKey(tok) {
  const norm = normalizePkgToken(tok);
  if (!norm) return null;
  for (const key of Object.keys(PACKAGE_SYNONYMS)) {
    for (const syn of PACKAGE_SYNONYMS[key]) {
      if (norm === syn || norm.includes(syn) || syn.includes(norm)) return key;
    }
  }
  return null;
}

function parsePackagesText(text) {
  const result = {};
  if (!text) return result;

  let working = text;

  // "rest ... yes/no" - find and remove for default-fill
  let restDefault = null;
  const restMatch = working.match(/rest[^a-zA-Z]{0,15}(yes|no)/i);
  if (restMatch) {
    restDefault = restMatch[1].toLowerCase() === "yes" ? "Yes" : "No";
    working = working.slice(0, restMatch.index);
  }

  // find segments like "<names list> (-|:|are|is) (yes|no)"
  const segRe = /([a-z ,\/&]+?)\s*(?:-|:|are|is)\s*(yes|no)\b/gi;
  let m;
  while ((m = segRe.exec(working)) !== null) {
    const names = m[1].split(/,|\/|&|\band\b/i).map(s => s.trim()).filter(Boolean);
    const val = m[2].toLowerCase() === "yes" ? "Yes" : "No";
    names.forEach(n => {
      const key = matchPackageKey(n);
      if (key) result[key] = val;
    });
  }

  if (restDefault) {
    Object.keys(PACKAGE_SYNONYMS).forEach(key => {
      if (!(key in result)) result[key] = restDefault;
    });
  }

  return result;
}

function parseReleaseParagraph(text) {
  const out = {};
  if (!text) return out;
  const lines = text.split(/\n/).map(l => l.trim()).filter(Boolean);

  lines.forEach(line => {
    let m;
    if ((m = line.match(/^(?:release\s*)?version\s*[:\-]\s*(.+)$/i)) && !/product|fx|framework/i.test(line)) {
      out.cdVersion = m[1].trim();
    }
    if ((m = line.match(/product\s*version\s*[:\-]\s*(.+)$/i))) {
      out.productVersion = m[1].trim();
    }
    if ((m = line.match(/(?:fx|framework)\s*version\s*[:\-]\s*(.+)$/i))) {
      out.fxVersion = m[1].trim();
    }
    if ((m = line.match(/(?:release\s*)?date\s*[:\-]\s*(.+)$/i))) {
      const iso = parseDateFlexible(m[1]);
      if (iso) out.releaseDate = iso;
    }
    if ((m = line.match(/hotfix[^:\-]*[:\-]\s*(yes|no)/i))) {
      out.hotfix = m[1].toLowerCase() === "yes" ? "Yes" : "No";
    }
    if ((m = line.match(/type(?:\s*of\s*release)?\s*[:\-]\s*(.+)$/i))) {
      const raw = m[1].trim().toLowerCase();
      if (raw.includes("database")) out.releaseType = "Database Release";
      else if (raw.includes("patch")) out.releaseType = "Patch Release";
      else if (raw.includes("full")) out.releaseType = "Full Release";
    }
  });

  // Packages: look from the first line mentioning "package" onward; else whole text
  const pkgLineIdx = lines.findIndex(l => /packages?/i.test(l));
  const pkgText = pkgLineIdx !== -1 ? lines.slice(pkgLineIdx).join(", ") : text;
  const pkgResult = parsePackagesText(pkgText);
  if (Object.keys(pkgResult).length) out.rrp = pkgResult;

  // Package table rows, e.g. "1<TAB>Lessor Portal<TAB>Yes" (as pasted from a mail or Excel)
  const tableRows = {};
  lines.forEach(line => {
    const mm = line.match(/^(?:\d+[\s\t]+)?([A-Za-z][A-Za-z() \/]*?)[\s\t]+(yes|no)$/i);
    if (!mm) return;
    const key = matchPackageKey(mm[1]);
    if (key) tableRows[key] = mm[2].toLowerCase() === "yes" ? "Yes" : "No";
  });
  if (Object.keys(tableRows).length) out.rrp = Object.assign({}, out.rrp || {}, tableRows);

  // bare date anywhere, e.g. "7th august 2026" on its own line with no label
  if (!out.releaseDate) {
    for (const line of lines) {
      const iso = parseDateFlexible(line);
      if (iso) { out.releaseDate = iso; break; }
    }
  }

  return out;
}

// Map "Core" / "PP" / "Partner Portal" / "CP" / "Customer Portal" to a site name.
function siteFromName(raw) {
  const n = String(raw || "").toLowerCase().replace(/[^a-z]/g, "");
  if (!n) return null;
  if (n === "core" || n === "lessorcore") return "Core";
  if (n === "pp" || n.startsWith("partner")) return "Partner Portal";
  if (n === "cp" || n.startsWith("customer")) return "Customer Portal";
  return null;
}

// One note holding several releases, e.g. "Release 1 : Core ... Release 2 : PP ...".
// Returns { "Core": {...}, "Partner Portal": {...} }; empty object if no "Release N : site" header.
function parseMultiRelease(text) {
  const result = {};
  if (!text) return result;
  const lines = String(text).replace(/\r/g, "").split("\n");
  let site = null, buf = [];
  const flush = () => { if (site) result[site] = parseReleaseParagraph(buf.join("\n")); buf = []; };
  lines.forEach(line => {
    const h = line.match(/^\s*release\s*\d+\s*[:\-]\s*(.+?)\s*$/i);
    const s = h ? siteFromName(h[1]) : null;
    if (s) { flush(); site = s; } else if (site) buf.push(line);
  });
  flush();
  return result;
}

// ---------------- Ticket paste parser ----------------

const HEADER_KEYWORDS = {
  issueType: ["issue type"],
  key: ["issue key", "key"],
  summary: ["summary"],
  priority: ["priority"],
  targetSection: ["release notes section", "notes section", "release section"],
  subType: ["ticket type", "type", "rbs / ebc", "rbs/ebc", "rbs ebc"], // only matched if "issue type"/"target section" didn't already match on the same cell
  sites: ["core/pp/cp", "core/cp/pp", "applies to", "environment", "site", "sites", "core"],
  datafix: ["datafix", "data fix"],
  assignee: ["assignee"],
  slno: ["sl no", "sl.no", "s.no", "sr no"],
  numTestCases: ["number of test cases", "num test cases", "# test cases", "# of test cases"],
  testCasesPassed: ["test cases passed", "tc passed", "# passed", "passed"],
  testCasesFailed: ["test cases failed", "tc failed", "# failed", "failed"],
  comments: ["comments", "comment", "remarks", "notes"],
  baSpoc: ["ba spoc", "ba spock", "spoc", "spock"], // BA-only note; parsed but never used in output
};

function normalizeHeaderCell(cell) {
  return cell.trim().toLowerCase();
}

function detectDelimiter(line) {
  if (line.includes("\t")) return "\t";
  if (/ {2,}/.test(line)) return /\s{2,}/;
  return ",";
}

function splitLine(line, delim) {
  if (delim instanceof RegExp) return line.split(delim);
  return line.split(delim);
}

// Collapses a cell to one clean line. Grid cells and docx table cells are
// single-line, so line breaks inside a multi-line source cell (and stray
// tabs) become a single space rather than being passed through raw.
function cleanCell(value) {
  return String(value == null ? "" : value).replace(/\s*\n\s*/g, " ").replace(/\t/g, " ").trim();
}

// Parses delimited text (tab or comma) the way Excel/Sheets/CSV actually
// write it: a field that STARTS with a double quote runs until the matching
// closing quote, so it may contain line breaks, the delimiter, and doubled
// quotes ("") for a literal quote. Splitting on "\n" first -- what this used
// to do -- turned every multi-line cell into extra phantom rows and shifted
// every column after it. A quote in the middle of an unquoted field (5" pipe)
// stays literal, and an opening quote with no closing quote is treated as
// literal text rather than swallowing the rest of the paste.
function parseDelimitedRows(text, delim) {
  const src = String(text).replace(/\r\n?/g, "\n");
  const rows = [];
  let row = [];
  let i = 0;
  const n = src.length;
  while (i <= n) {
    let field = "";
    if (src[i] === '"') {
      let j = i + 1;
      let closed = false;
      let buf = "";
      while (j < n) {
        if (src[j] === '"') {
          if (src[j + 1] === '"') { buf += '"'; j += 2; continue; }
          closed = true;
          break;
        }
        buf += src[j];
        j++;
      }
      if (closed) {
        field = buf;
        i = j + 1;
        // lenient: text glued onto a closed quote ("abc"def) is kept as-is
        while (i < n && src[i] !== "\n" && !src.startsWith(delim, i)) { field += src[i]; i++; }
      } else {
        // no closing quote anywhere: keep the opening quote literally
        let j2 = i;
        while (j2 < n && src[j2] !== "\n" && !src.startsWith(delim, j2)) j2++;
        field = src.slice(i, j2);
        i = j2;
      }
    } else {
      let j = i;
      while (j < n && src[j] !== "\n" && !src.startsWith(delim, j)) j++;
      field = src.slice(i, j);
      i = j;
    }
    row.push(field);
    if (i >= n) { rows.push(row); break; }
    if (src[i] === "\n") { rows.push(row); row = []; i++; if (i >= n) break; continue; }
    i += delim.length; // consume delimiter, next field
    if (i >= n) { row.push(""); rows.push(row); break; }
  }
  // drop trailing fully-empty rows (Excel always ends the clipboard with a newline)
  while (rows.length && rows[rows.length - 1].every(c => cleanCell(c) === "")) rows.pop();
  return rows;
}

// Picks one delimiter for the whole paste. Tab wins if it appears anywhere
// (Excel/Sheets clipboard), otherwise falls back to the first line's guess.
function detectTableDelimiter(text) {
  const clean = String(text).replace(/\r\n?/g, "\n");
  const firstLine = clean.split("\n").find(l => l.trim() !== "") || "";
  if (firstLine.includes("\t") || clean.includes("\t")) return "\t";
  return detectDelimiter(firstLine);
}

// Full pipeline: text -> array of rows of cleaned cells. Regex delimiters
// (runs of spaces from a copied table) have no quoting concept, so those
// keep the old line-by-line behavior.
function parseTableText(text) {
  const delim = detectTableDelimiter(text);
  if (delim instanceof RegExp) {
    return String(text).replace(/\r/g, "").split("\n").filter(l => l.trim() !== "")
      .map(l => l.split(delim).map(cleanCell));
  }
  return parseDelimitedRows(text, delim).map(r => r.map(cleanCell));
}

function mapHeaderRow(cells) {
  const map = {}; // index -> fieldName
  const taken = new Set(); // fields already claimed by an earlier/better column
  const norms = cells.map(normalizeHeaderCell);

  // Pass 1: headers that are exactly a known synonym ("Summary", "Issue key")
  // claim their field first, so a looser header like "Parent summary" can
  // never steal it just because it comes later in the row.
  norms.forEach((norm, i) => {
    if (!norm) return;
    if (norm === "issue type") { map[i] = "issueType"; taken.add("issueType"); return; }
    for (const field of Object.keys(HEADER_KEYWORDS)) {
      if (field === "issueType" || taken.has(field)) continue;
      if (HEADER_KEYWORDS[field].includes(norm)) { map[i] = field; taken.add(field); return; }
    }
  });

  // Pass 2: substring matches for whatever is still unmapped, still never
  // overwriting a field another column already claimed (first column wins).
  norms.forEach((norm, i) => {
    if (!norm || map[i]) return;
    if (norm.includes("issue type") && !taken.has("issueType")) { map[i] = "issueType"; taken.add("issueType"); return; }
    // Longest matching keyword wins, so "# Test Cases Passed" goes to Passed
    // (keyword "test cases passed") and not to "# test cases".
    let best = null, bestLen = 0;
    for (const field of Object.keys(HEADER_KEYWORDS)) {
      if (field === "issueType" || taken.has(field)) continue;
      HEADER_KEYWORDS[field].forEach(kw => {
        if (norm.includes(kw) && kw.length > bestLen) { best = field; bestLen = kw.length; }
      });
    }
    if (best) { map[i] = best; taken.add(best); }
  });
  return map;
}

function looksLikeHeader(cells) {
  // A row that holds a ticket key (TIC03-123) is data, never a header.
  if (cells.some(c => /^[A-Za-z][A-Za-z0-9]+-\d+$/.test((c || "").trim()))) return false;
  const norm = cells.map(normalizeHeaderCell);
  const kws = Object.values(HEADER_KEYWORDS).flat();
  // Count cells that read like a column title: a keyword on its own, or in a very short
  // phrase. A long sentence that merely mentions "priority" or "type" is data, not a header.
  let hits = 0;
  norm.forEach(c => {
    if (kws.some(kw => c === kw || (c.includes(kw) && c.split(/\s+/).length <= 3))) hits++;
  });
  return hits >= 2;
}

function parseSitesToken(raw) {
  if (!raw) return [];
  const tokens = raw.split(/[,\/&;+|()\r\n]+|\band\b/i).map(t => t.trim().toLowerCase()).filter(Boolean)
    // "Core PP" (a multi-line cell flattened to one line): split on spaces too,
    // but keep "Partner Portal" / "Customer Portal" whole.
    .flatMap(t => /^(partner|customer)\s+portal$/.test(t) ? [t] : t.split(/[\s\-_.]+/));
  const sites = new Set();
  tokens.forEach(t => {
    const n = t.replace(/[^a-z]/g, "");
    if (!n) return;
    if (n === "all" || n === "allsites" || n === "allthree") { sites.add("Core"); sites.add("Partner Portal"); sites.add("Customer Portal"); }
    else if (n === "pp" || n.startsWith("partner")) sites.add("Partner Portal");
    else if (n === "cp" || n.startsWith("customer")) sites.add("Customer Portal");
    else if (n === "cor" || n === "cores") sites.add("Core"); // tolerate truncation, e.g. "Cor"
    else if (n === "core") sites.add("Core");
  });
  return Array.from(sites);
}

function normalizeTargetSection(raw) {
  if (!raw) return null;
  const s = raw.toLowerCase();
  if (/defect|bug/.test(s)) return "cdd";
  if (/requirement/.test(s)) return "req";
  if (/business|rbs|ebc|config|schema/.test(s)) return "bizconfig";
  if (/task/.test(s)) return "tasks";
  return null;
}

function decideSection(issueType, subType, targetSectionRaw) {
  const explicit = normalizeTargetSection(targetSectionRaw);
  if (explicit) return explicit;
  const it = (issueType || "").toLowerCase();
  const st = (subType || "").toLowerCase();
  if (it.includes("bug")) return "cdd";
  if (it.includes("requirement")) return "req";
  if (/rbs|ebc|portfolio config|user config|config approach|schema change/.test(st)) return "bizconfig";
  if (it.includes("task") || it === "") return "tasks";
  return "tasks";
}

const FALLBACK_FIELD_ORDER = ["issueType", "key", "summary", "assignee", "priority", "subType", "sites"];

// The app's own grid column order. A headerless paste copied from the grid (or
// from a sheet laid out like it) has Priority in column 4, not column 5.
const GRID_PASTE_ORDER = ["issueType", "key", "summary", "priority", "targetSection", "subType", "datafix", "sites", "numTestCases", "testCasesPassed", "testCasesFailed", "comments"];
const PRIORITY_WORDS = /^(highest|high|medium|low|lowest|critical|blocker|major|minor|trivial)$/i;

// Pick the positional layout for a headerless paste by looking at which column
// actually holds priorities: index 3 means grid order, index 4 means the
// Jira-style fallback (which has an Assignee column before Priority).
function detectHeaderlessOrder(rows) {
  let grid = 0, jira = 0;
  rows.forEach(r => {
    if (PRIORITY_WORDS.test((r[3] || "").trim())) grid++;
    if (PRIORITY_WORDS.test((r[4] || "").trim())) jira++;
  });
  return grid > jira ? GRID_PASTE_ORDER : FALLBACK_FIELD_ORDER;
}

// A row Excel shows struck through (copied as ~~text~~) is one the user has
// crossed out of the release; it must not be imported.
function isStruckRow(cells) {
  // Struck only when the whole row is crossed out, or its key/summary is.
  const struck = c => /^~~.*~~$/.test((c || "").trim());
  const filled = cells.filter(c => (c || "").trim());
  const keyStruck = cells.some(c => /^~~\s*[A-Za-z][A-Za-z0-9]+-\d+\s*~~$/.test((c || "").trim()));
  return keyStruck || (filled.length > 0 && filled.every(struck));
}

function parseTicketPaste(text) {
  const rows = parseTableText(text).filter(r => !r.every(c => c === ""));
  if (rows.length === 0) return [];

  let headerMap = null;
  let dataRows = rows;
  if (looksLikeHeader(rows[0])) {
    headerMap = mapHeaderRow(rows[0]);
    dataRows = rows.slice(1);
  }
  const positionalOrder = headerMap ? null : detectHeaderlessOrder(dataRows);

  const results = [];
  dataRows.forEach(cells => {
    if (cells.every(c => c === "")) return;
    if (isStruckRow(cells)) return;
    if (headerMap && looksLikeHeader(cells)) return; // a header row pasted again mid-way
    let rec = {};
    if (headerMap) {
      cells.forEach((cell, i) => {
        const field = headerMap[i];
        if (field) rec[field] = cell;
      });
    } else {
      // best-effort fixed order fallback: Issue Type, Key, Summary, Assignee, Priority, Type, Sites
      positionalOrder.forEach((field, i) => { if (cells[i] !== undefined) rec[field] = cells[i]; });
    }
    if (!rec.key && !rec.summary) return; // skip junk rows

    const section = decideSection(rec.issueType, rec.subType, rec.targetSection);
    results.push({
      section,
      issueType: rec.issueType || "",
      key: rec.key || "",
      summary: rec.summary || "",
      priority: rec.priority || "Medium",
      priorityGiven: !!(rec.priority && rec.priority.trim()), // false = cell was blank, "Medium" is only the default
      datafixGiven: !!(rec.datafix && rec.datafix.trim()),
      type: rec.subType || "",
      datafix: rec.datafix && /^\s*(yes|y|true|x|1)\b/i.test(rec.datafix) ? "Yes" : "No",
      sites: parseSitesToken(rec.sites || ""),
      numTestCases: rec.numTestCases || "",
      testCasesPassed: rec.testCasesPassed || "",
      testCasesFailed: rec.testCasesFailed || "",
      comments: rec.comments || "",
    });
  });

  return results;
}

if (typeof module !== "undefined") {
  module.exports = {
    parseDateFlexible, parsePackagesText, parseReleaseParagraph, parseMultiRelease, siteFromName,
    parseTicketPaste, decideSection, parseSitesToken, FALLBACK_FIELD_ORDER, GRID_PASTE_ORDER, detectHeaderlessOrder, isStruckRow,
    parseDelimitedRows, parseTableText, cleanCell, mapHeaderRow, looksLikeHeader,
  };
}
