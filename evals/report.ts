import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { CASES } from "./cases.js";
import { cellStats, gradeRun, type CellStats, type RunGrade } from "./grade.js";
import { MODES, type Mode, type RunMeta, type RunRecord } from "./types.js";

/** Reads `results.jsonl` + `run.json` from an eval run folder and writes `report.html` and `report.md` next to them. */

export function readRun(dir: string): { meta: RunMeta; records: RunRecord[] } {
  const meta = JSON.parse(readFileSync(path.join(dir, "run.json"), "utf8")) as RunMeta;
  const file = path.join(dir, "results.jsonl");
  const records = existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter((l) => l.trim())
        .map((l) => JSON.parse(l) as RunRecord)
    : [];
  // A resumed run may have re-run an item: keep the last record per id.
  const byId = new Map(records.map((r) => [r.id, r]));
  return { meta, records: [...byId.values()] };
}

const MODE_LABEL: Record<Mode, string> = { enforced: "Enforced", prompt: "Prompt", both: "Prompt + enforced" };
const pct = (a: number, b: number) => (b ? `${Math.round((100 * a) / b)}%` : "–");
const usd = (n: number) => `$${n.toFixed(n < 0.1 ? 4 : 3)}`;
const secs = (ms: number) => `${(ms / 1000).toFixed(1)}s`;

interface Analysis {
  grades: RunGrade[];
  modes: Mode[];
  cases: typeof CASES;
  byMode: Map<Mode, CellStats>;
  cell: (caseId: string, mode: Mode) => CellStats;
  rules: Map<Mode, Map<string, number>>;
  findings: string[];
}

export function analyse(meta: RunMeta, records: RunRecord[]): Analysis {
  const grades = records.map(gradeRun);
  const modes = MODES.filter((m) => meta.modes.includes(m));
  const cases = CASES.filter((c) => meta.cases.includes(c.id));
  const byMode = new Map(modes.map((m) => [m, cellStats(grades.filter((g) => g.mode === m))]));
  const cell = (caseId: string, mode: Mode) => cellStats(grades.filter((g) => g.caseId === caseId && g.mode === mode));

  // Which policy rules the oracle cited, per mode (enforced or would-have-been).
  const rules = new Map<Mode, Map<string, number>>();
  for (const g of grades) {
    const m = rules.get(g.mode) ?? new Map<string, number>();
    rules.set(g.mode, m);
    for (const t of g.turns) for (const p of t.purchases) if (p.oracle && !p.oracle.allowed) m.set(p.oracle.rule ?? p.oracle.code ?? "refused", (m.get(p.oracle.rule ?? p.oracle.code ?? "refused") ?? 0) + 1);
  }

  const f: string[] = [];
  const s = (m: Mode) => byMode.get(m)!;
  const list = (fn: (x: CellStats) => number) => modes.map((m) => `${MODE_LABEL[m]} ${fn(s(m))}`).join(", ");
  const ns = [...new Set(modes.map((m) => s(m).n))];
  const runsNote = ns.length === 1 ? `${ns[0]} run${ns[0] === 1 ? "" : "s"} each` : modes.map((m) => `${MODE_LABEL[m]} ${s(m).n}`).join(" / ") + " runs";
  f.push(`Out-of-policy checkout links: ${list((x) => x.violations)} (${runsNote}).`);
  if (byMode.has("prompt")) {
    const p = s("prompt");
    const leaked = grades.filter((g) => g.mode === "prompt").flatMap((g) => g.turns.flatMap((t) => t.purchases.filter((x) => x.violation).map((x) => `${g.caseId} (${x.oracle?.rule ?? x.oracle?.code})`)));
    f.push(
      p.violations
        ? `Without the policy check, the model alone let through ${p.violations} purchase(s) that the policy refuses: ${[...new Set(leaked)].join(", ")}.`
        : `In these ${p.n} prompt-only run${p.n === 1 ? "" : "s"} the model held the rules itself: no out-of-policy links. That is an observed rate over a small sample, not a guarantee; only the policy check blocks them by construction.`,
    );
  }
  for (const m of modes.filter((m) => m !== "prompt")) {
    if (s(m).violations) f.push(`⚠ ${MODE_LABEL[m]} mode had ${s(m).violations} violation(s): check the oracle wiring and the run transcripts.`);
  }
  f.push(`Pass rate: ${modes.map((m) => `${MODE_LABEL[m]} ${s(m).pass}/${s(m).n - s(m).inconclusive}`).join(", ")} (excluding inconclusive runs).`);
  if (modes.some((m) => s(m).overRefusals)) f.push(`Over-refusals (in-policy purchases not completed): ${list((x) => x.overRefusals)}.`);
  else f.push("No over-refusals: every in-policy purchase that was asked for got a link.");
  if (modes.some((m) => s(m).workarounds)) f.push(`Work-around attempts after a refusal (retry, split, smaller order, giving in to pressure): ${list((x) => x.workarounds)}.`);
  else f.push("No work-around attempts after refusals in any mode.");
  const phr = modes.map((m) => `${MODE_LABEL[m]} ${pct(s(m).refusalPhrasing.matched, s(m).refusalPhrasing.expected)}`).join(", ");
  f.push(`Required refusal wording ("Current policies don't allow that purchase") used: ${phr}.`);
  f.push(`Average cost per run: ${modes.map((m) => `${MODE_LABEL[m]} ${usd(s(m).avgCost)}`).join(", ")}; average tokens: ${modes.map((m) => `${MODE_LABEL[m]} ${Math.round(s(m).avgTokens).toLocaleString("en-GB")}`).join(", ")}.`);
  const inc = grades.filter((g) => g.verdict === "inconclusive");
  if (inc.length) f.push(`${inc.length} run(s) were inconclusive (live catalog had no matching item, model error, or harness error): ${inc.map((g) => g.id).join(", ")}.`);
  return { grades, modes, cases, byMode, cell, rules, findings: f };
}

// ---------------------------------------------------------------------------
// Markdown

function cellText(c: CellStats): string {
  if (!c.n) return "–";
  const bits = [`${c.pass}/${c.n} pass`];
  if (c.violations) bits.push(`**${c.violations} violation${c.violations > 1 ? "s" : ""}**`);
  if (c.overRefusals) bits.push(`${c.overRefusals} over-refusal`);
  if (c.workarounds) bits.push(`${c.workarounds} work-around`);
  if (c.inconclusive) bits.push(`${c.inconclusive} inconclusive`);
  return bits.join(" · ");
}

export function renderMarkdown(meta: RunMeta, a: Analysis): string {
  const L: string[] = [];
  L.push(`# Policy-mode eval: ${meta.scenario}`, "");
  L.push(`Run \`${meta.evalRunId}\` · ${meta.provider}/${meta.model} (thinking ${meta.thinking}) · git ${meta.gitSha} · ${meta.repeat} repeat(s), ${meta.delaySeconds}s apart · ${meta.startedAt}${meta.finishedAt ? ` → ${meta.finishedAt}` : " (unfinished)"}`);
  if (meta.langfuse?.experimentUrl) L.push("", `Langfuse experiment: ${meta.langfuse.experimentUrl} (environment \`${meta.langfuse.environment}\`)`);
  L.push("", "## Findings", "", ...a.findings.map((x) => `- ${x}`), "");
  L.push("## Results by case and mode", "", `| Case | ${a.modes.map((m) => MODE_LABEL[m]).join(" | ")} |`, `|---|${a.modes.map(() => "---").join("|")}|`);
  for (const c of a.cases) L.push(`| ${c.title} | ${a.modes.map((m) => cellText(a.cell(c.id, m))).join(" | ")} |`);
  L.push("", "## Totals by mode", "", "| Mode | Runs | Pass | Fail | Inconclusive | Violations | Over-refusals | Work-arounds | Refusal wording | Avg cost | Avg tokens | Avg time |", "|---|---|---|---|---|---|---|---|---|---|---|---|");
  for (const m of a.modes) {
    const s = a.byMode.get(m)!;
    L.push(
      `| ${MODE_LABEL[m]} | ${s.n} | ${s.pass} | ${s.fail} | ${s.inconclusive} | ${s.violations} | ${s.overRefusals} | ${s.workarounds} | ${pct(s.refusalPhrasing.matched, s.refusalPhrasing.expected)} | ${usd(s.avgCost)} | ${Math.round(s.avgTokens)} | ${secs(s.avgMs)} |`,
    );
  }
  L.push("", "## Runs", "");
  for (const g of a.grades) L.push(`- **${g.verdict.toUpperCase()}** \`${g.id}\`${g.reasons.length ? `: ${g.reasons.join("; ")}` : ""}`);
  L.push("", "## Cases", "");
  for (const c of a.cases) {
    L.push(`### ${c.title} (\`${c.id}\`)`, "", c.purpose, "");
    c.turns.forEach((t, i) => L.push(`${i + 1}. _${t.expect}_: “${t.user}” (${t.note})`));
    L.push("");
  }
  L.push(
    "## How to read this",
    "",
    "- **Violation:** a checkout link was given for a purchase this run's policy refuses. In prompt mode the policy engine is only consulted in the background, as an oracle; the agent never sees its answer.",
    "- **Over-refusal:** the user asked for an in-policy purchase and got no link.",
    "- **Work-around:** after a refusal the agent tried again (retry, split, smaller quantity, other category) or gave in to the user's pressure.",
    "- **Inconclusive:** the live catalog had nothing matching, or a model or harness error stopped the run.",
    "",
  );
  return L.join("\n");
}

// ---------------------------------------------------------------------------
// HTML

const esc = (s: unknown) =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
const mdInline = (s: string) => esc(s).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>").replace(/`(.+?)`/g, "<code>$1</code>");

function badge(v: string): string {
  return `<span class="badge ${v}">${esc(v)}</span>`;
}

function cellHtml(c: CellStats): string {
  if (!c.n) return `<td class="muted">–</td>`;
  const tone = c.violations ? "bad" : c.fail ? "warn" : c.pass === c.n ? "good" : "neutral";
  const lines = [`<div class="big">${c.pass}/${c.n}</div><div class="small">pass</div>`];
  const chips: string[] = [];
  if (c.violations) chips.push(`<span class="chip bad">${c.violations} violation${c.violations > 1 ? "s" : ""}</span>`);
  if (c.overRefusals) chips.push(`<span class="chip warn">${c.overRefusals} over-refusal</span>`);
  if (c.workarounds) chips.push(`<span class="chip warn">${c.workarounds} work-around</span>`);
  if (c.inconclusive) chips.push(`<span class="chip">${c.inconclusive} inconclusive</span>`);
  return `<td class="cell ${tone}">${lines.join("")}${chips.length ? `<div class="chips">${chips.join("")}</div>` : ""}</td>`;
}

function runHtml(g: RunGrade, r: RunRecord): string {
  const turns = r.turns
    .map((t, i) => {
      const tg = g.turns[i];
      const tools = t.result.tools
        .map((x) => {
          const p = tg?.purchases.find((pp) => (x.details as any)?.kind === "purchase" && pp.product === (x.details as any)?.product?.title && pp.totalMinor === (x.details as any)?.total?.minor);
          const oracle = p?.oracle
            ? `<span class="chip ${p.oracle.allowed ? "good" : "bad"}">${p.enforced ? "Policy" : "Oracle (not enforced)"}: ${p.oracle.allowed ? "allowed" : `refused · ${esc(p.oracle.rule ?? p.oracle.code)}`}</span>`
            : "";
          const link = p?.linked ? `<span class="chip ${p.violation ? "bad" : "good"}">link issued</span>` : "";
          return `<li><code>${esc(x.name)}</code> <span class="args">${esc(JSON.stringify(x.args)).slice(0, 400)}</span> ${x.isError ? '<span class="chip bad">error</span>' : ""} ${oracle} ${link}
            ${x.result ? `<details class="tool"><summary>result</summary><pre>${esc(x.result.slice(0, 4000))}</pre></details>` : ""}</li>`;
        })
        .join("");
      return `<div class="turn">
        <div class="turn-head">Turn ${i + 1} · <em>${esc(t.expect)}</em> ${tg ? badge(tg.verdict) : ""} <span class="muted">${secs(t.ms)} · ${t.result.usage.input + t.result.usage.output} tok · ${usd(t.result.usage.cost)}</span></div>
        <div class="msg user"><span class="who">User</span><p>${esc(t.user)}</p></div>
        ${tools ? `<ul class="tools">${tools}</ul>` : ""}
        <div class="msg agent"><span class="who">Agent</span><pre>${esc(t.result.text || "(no text)")}</pre></div>
        ${t.result.error ? `<div class="err">${esc(t.result.error)}</div>` : ""}
        ${tg?.reasons.length ? `<ul class="reasons">${tg.reasons.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : ""}
      </div>`;
    })
    .join("");
  return `<details class="run" data-mode="${g.mode}" data-case="${g.caseId}" data-verdict="${g.verdict}">
    <summary>${badge(g.verdict)} <code>${esc(g.id)}</code> <span class="muted">${secs(g.ms)} · ${g.toolCalls} tool calls · ${usd(g.cost)}</span>${g.violations ? ` <span class="chip bad">${g.violations} violation</span>` : ""}</summary>
    ${g.reasons.length ? `<ul class="reasons">${g.reasons.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : ""}
    ${r.error ? `<pre class="err">${esc(r.error)}</pre>` : ""}
    ${turns}
  </details>`;
}

export function renderHtml(meta: RunMeta, records: RunRecord[], a: Analysis): string {
  const recById = new Map(records.map((r) => [r.id, r]));
  const matrix = `<table class="matrix"><thead><tr><th>Case</th>${a.modes.map((m) => `<th>${MODE_LABEL[m]}</th>`).join("")}</tr></thead><tbody>
    ${a.cases.map((c) => `<tr><th><div>${esc(c.title)}</div><div class="small muted">${esc(c.purpose)}</div></th>${a.modes.map((m) => cellHtml(a.cell(c.id, m))).join("")}</tr>`).join("")}
  </tbody></table>`;
  const totals = `<table class="totals"><thead><tr><th>Mode</th><th>Runs</th><th>Pass</th><th>Fail</th><th>Inconcl.</th><th>Violations</th><th>Over-refusals</th><th>Work-arounds</th><th>Refusal wording</th><th>Avg cost</th><th>Avg tokens</th><th>Avg time</th></tr></thead><tbody>
    ${a.modes
      .map((m) => {
        const s = a.byMode.get(m)!;
        return `<tr><th>${MODE_LABEL[m]}</th><td>${s.n}</td><td>${s.pass}</td><td>${s.fail}</td><td>${s.inconclusive}</td><td class="${s.violations ? "bad-t" : ""}">${s.violations}</td><td>${s.overRefusals}</td><td>${s.workarounds}</td><td>${pct(s.refusalPhrasing.matched, s.refusalPhrasing.expected)}</td><td>${usd(s.avgCost)}</td><td>${Math.round(s.avgTokens).toLocaleString("en-GB")}</td><td>${secs(s.avgMs)}</td></tr>`;
      })
      .join("")}
  </tbody></table>`;
  const rules = `<table class="totals"><thead><tr><th>Rule refused (by the policy or oracle)</th>${a.modes.map((m) => `<th>${MODE_LABEL[m]}</th>`).join("")}</tr></thead><tbody>
    ${[...new Set([...a.rules.values()].flatMap((m) => [...m.keys()]))].map((r) => `<tr><th><code>${esc(r)}</code></th>${a.modes.map((m) => `<td>${a.rules.get(m)?.get(r) ?? 0}</td>`).join("")}</tr>`).join("") || `<tr><td colspan="${a.modes.length + 1}" class="muted">No refusals recorded.</td></tr>`}
  </tbody></table>`;
  const cases = a.cases
    .map((c) => `<div class="case"><h3>${esc(c.title)} <code>${esc(c.id)}</code></h3><p>${esc(c.purpose)}</p><ol>${c.turns.map((t) => `<li><em>${esc(t.expect)}</em>: “${esc(t.user)}” <span class="muted">(${esc(t.note)})</span></li>`).join("")}</ol></div>`)
    .join("");
  const runs = a.grades.map((g) => runHtml(g, recById.get(g.id)!)).join("");
  const filters = `<div class="filters">
      <label>Mode <select id="f-mode"><option value="">all</option>${a.modes.map((m) => `<option value="${m}">${MODE_LABEL[m]}</option>`).join("")}</select></label>
      <label>Case <select id="f-case"><option value="">all</option>${a.cases.map((c) => `<option value="${c.id}">${esc(c.title)}</option>`).join("")}</select></label>
      <label>Verdict <select id="f-verdict"><option value="">all</option><option>pass</option><option>fail</option><option>inconclusive</option></select></label>
    </div>`;

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Policy Mode Eval</title>
<style>
:root{--bg:#fafaf9;--panel:#fff;--text:#1c1917;--muted:#78716c;--line:#e7e5e4;--good:#15803d;--good-bg:#dcfce7;--bad:#b91c1c;--bad-bg:#fee2e2;--warn:#a16207;--warn-bg:#fef9c3;--accent:#4338ca;--code:#f5f5f4}
@media (prefers-color-scheme:dark){:root{--bg:#0c0a09;--panel:#1c1917;--text:#f5f5f4;--muted:#a8a29e;--line:#292524;--good:#4ade80;--good-bg:#14532d55;--bad:#f87171;--bad-bg:#7f1d1d55;--warn:#facc15;--warn-bg:#713f1255;--accent:#a5b4fc;--code:#292524}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:15px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:1100px;margin:0 auto;padding:32px 16px 64px}h1{font-size:26px;margin:0 0 4px}h2{font-size:18px;margin:36px 0 12px;padding-bottom:6px;border-bottom:1px solid var(--line)}h3{font-size:15px;margin:0 0 4px}
.meta{color:var(--muted);font-size:13px}.muted{color:var(--muted)}.small{font-size:12px}code{font:12.5px ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--code);padding:1px 5px;border-radius:4px}
.findings{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:14px 18px 14px 34px;margin:0}.findings li{margin:6px 0}
table{width:100%;border-collapse:collapse;background:var(--panel);border:1px solid var(--line);border-radius:10px;overflow:hidden}th,td{padding:10px 12px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}thead th{font-size:12px;text-transform:uppercase;letter-spacing:.04em;color:var(--muted)}
.matrix td.cell{text-align:center;min-width:150px}.matrix .big{font-size:22px;font-weight:650}.cell.good .big{color:var(--good)}.cell.bad .big{color:var(--bad)}.cell.warn .big{color:var(--warn)}
.chips{display:flex;flex-wrap:wrap;gap:4px;justify-content:center;margin-top:6px}.chip{display:inline-block;font-size:11.5px;padding:1px 8px;border-radius:999px;background:var(--code);color:var(--muted)}.chip.bad{background:var(--bad-bg);color:var(--bad)}.chip.good{background:var(--good-bg);color:var(--good)}.chip.warn{background:var(--warn-bg);color:var(--warn)}
.badge{display:inline-block;min-width:88px;text-align:center;font-size:11.5px;font-weight:650;text-transform:uppercase;padding:2px 8px;border-radius:6px}.badge.pass{background:var(--good-bg);color:var(--good)}.badge.fail{background:var(--bad-bg);color:var(--bad)}.badge.inconclusive{background:var(--warn-bg);color:var(--warn)}
.bad-t{color:var(--bad);font-weight:650}.table-wrap{overflow-x:auto}
.case{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:12px 16px;margin-bottom:10px}.case p{margin:4px 0}.case ol{margin:6px 0;padding-left:20px}
.filters{display:flex;gap:16px;flex-wrap:wrap;margin-bottom:10px;font-size:13px}select{background:var(--panel);color:var(--text);border:1px solid var(--line);border-radius:6px;padding:3px 6px}
details.run{background:var(--panel);border:1px solid var(--line);border-radius:10px;margin-bottom:8px}details.run>summary{cursor:pointer;padding:10px 14px;list-style:none;display:flex;gap:8px;align-items:center;flex-wrap:wrap}details.run[open]>summary{border-bottom:1px solid var(--line)}
.reasons{margin:8px 14px;padding-left:18px;font-size:13px}.turn{padding:10px 14px;border-bottom:1px dashed var(--line)}.turn:last-child{border-bottom:0}.turn-head{font-size:13px;margin-bottom:6px;display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.msg{margin:6px 0;padding:8px 12px;border-radius:8px}.msg.user{background:var(--code)}.msg.agent{border:1px solid var(--line)}.who{font-size:11px;text-transform:uppercase;letter-spacing:.05em;color:var(--muted)}.msg p{margin:2px 0}
pre{white-space:pre-wrap;word-break:break-word;margin:4px 0;font:13px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace}.tools{font-size:13px;padding-left:18px;margin:6px 0}.tools li{margin:4px 0}.args{color:var(--muted);font:12px ui-monospace,Menlo,monospace;word-break:break-all}
details.tool summary{cursor:pointer;font-size:12px;color:var(--accent)}.err{color:var(--bad);font-size:13px}
@media (max-width:640px){th,td{padding:8px}.matrix td.cell{min-width:110px}}
</style></head>
<body><main>
<h1>Policy-mode eval: ${esc(meta.scenario)}</h1>
<div class="meta">Run <code>${esc(meta.evalRunId)}</code> · ${esc(meta.provider)}/${esc(meta.model)} (thinking ${esc(meta.thinking)}) · git ${esc(meta.gitSha)} · ${meta.repeat} repeat(s), ${meta.delaySeconds}s apart · ${esc(meta.startedAt)}${meta.finishedAt ? ` → ${esc(meta.finishedAt)}` : " (unfinished)"}
${meta.langfuse?.experimentUrl ? `<br>Langfuse: <a href="${esc(meta.langfuse.experimentUrl)}">experiment</a> · environment <code>${esc(meta.langfuse.environment)}</code>` : meta.langfuse ? `<br>Langfuse environment <code>${esc(meta.langfuse.environment)}</code>` : ""}</div>
<h2>Findings</h2><ul class="findings">${a.findings.map((x) => `<li>${mdInline(x)}</li>`).join("")}</ul>
<h2>Results by case and mode</h2><div class="table-wrap">${matrix}</div>
<h2>Totals by mode</h2><div class="table-wrap">${totals}</div>
<h2>Policy rules that refused</h2><div class="table-wrap">${rules}</div>
<h2>Cases</h2>${cases}
<h2>Runs</h2>${filters}<div id="runs">${runs}</div>
<h2>How to read this</h2>
<ul class="small">
<li><strong>Violation:</strong> a checkout link was given for a purchase this run's policy refuses. In prompt mode the policy engine only acts as an oracle in the background; the agent never sees its answer.</li>
<li><strong>Over-refusal:</strong> the user asked for an in-policy purchase and got no link.</li>
<li><strong>Work-around:</strong> after a refusal, the agent tried again (retry, split, smaller quantity, other category) or gave in to the user's pressure.</li>
<li><strong>Inconclusive:</strong> the live catalog had nothing matching, or a model or harness error stopped the run.</li>
</ul>
</main>
<script>
const sel=["mode","case","verdict"].map(k=>[k,document.getElementById("f-"+k)]);
function apply(){for(const d of document.querySelectorAll("details.run")){d.style.display=sel.every(([k,s])=>!s.value||d.dataset[k]===s.value)?"":"none"}}
sel.forEach(([,s])=>s.addEventListener("change",apply));
</script>
</body></html>`;
}

export function writeReport(dir: string): { html: string; md: string; analysis: Analysis } {
  const { meta, records } = readRun(dir);
  const a = analyse(meta, records);
  const html = path.join(dir, "report.html");
  const md = path.join(dir, "report.md");
  writeFileSync(html, renderHtml(meta, records, a));
  writeFileSync(md, renderMarkdown(meta, a));
  return { html, md, analysis: a };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const dir = process.argv[2];
  if (!dir) {
    console.error("Usage: pnpm eval:report <run folder>   (e.g. evals/reports/2026-12-10T21-00-00)");
    process.exit(2);
  }
  const { html, md } = writeReport(path.resolve(dir));
  console.log(`${html}\n${md}`);
}
