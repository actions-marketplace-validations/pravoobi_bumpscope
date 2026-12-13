import type { Report, Severity } from "../types";
import { SEVERITY_ORDER } from "../util";
import { agentLines } from "./agent";
import { perfSummary } from "./perf";

const h = (s: unknown) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const COLOR: Record<Severity, string> = { critical: "#b3261e", high: "#d9480f", medium: "#b7791f", low: "#2b6cb0", info: "#718096", unknown: "#805ad5" };

/** Single self-contained file: inline CSS and a few lines of vanilla JS, no network. */
export function renderHtml(report: Report): string {
  const rows = report.findings
    .map(
      (f) => `<details class="f" data-sev="${f.severity}" data-pkg="${h((f.packages ?? [f.package]).join(" "))}"><summary><span class="b" style="background:${COLOR[f.severity]}">${f.severity}</span> ${h(f.title)}</summary>
<p class="m">${h(f.rule)} · ${f.confidence} confidence${f.global ? " · global" : ""}</p>
<ul>${f.evidence.map((e) => `<li><code>${h(e.type)}</code> ${h(e.text)}</li>`).join("")}</ul>
${f.agent ? `<div class="m"><b>Agent review</b> (advisory)<ul>${agentLines(f).map((l) => `<li>${h(l)}</li>`).join("")}</ul></div>` : ""}
${f.storybookLinks?.length ? `<p class="m">Storybook: ${f.storybookLinks.map((l) => `<a href="${h(l)}" rel="noopener">${h(l)}</a>`).join(", ")}</p>` : ""}
${f.affectedComponents.length ? `<p class="m">Files: ${f.affectedComponents.map((x) => `<code>${h(x)}</code>`).join(", ")}</p>` : ""}</details>`,
    )
    .join("\n");
  const routeRows = report.routes
    .map((r) => `<tr><td><span class="b" style="background:${COLOR[r.maxSeverity]}">${r.maxSeverity}</span></td><td><code>${h(r.route.path)}</code></td><td>${r.findings.length} finding(s)</td><td class="m"><code>${h(r.route.file)}</code></td></tr>`)
    .join("");
  const buttons = SEVERITY_ORDER.map((s) => `<button data-s="${s}" class="on" style="border-color:${COLOR[s]}">${s} (${report.findings.filter((f) => f.severity === s).length})</button>`).join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>bumpscope report</title>
<style>body{font:14px/1.5 system-ui,sans-serif;max-width:960px;margin:2rem auto;padding:0 1rem;color:#1a202c}
.b{color:#fff;border-radius:4px;padding:1px 6px;font-size:12px;text-transform:uppercase}
.f{border:1px solid #e2e8f0;border-radius:6px;padding:.5rem .75rem;margin:.4rem 0}.f summary{cursor:pointer}.m{color:#4a5568;margin:.3rem 0}
button{border:2px solid;background:#fff;border-radius:6px;padding:2px 8px;margin-right:6px;cursor:pointer}button:not(.on){opacity:.4}
td{padding:2px 10px 2px 0}input{padding:4px 8px;margin:.5rem 0;width:260px}code{background:#edf2f7;padding:0 3px;border-radius:3px}</style></head><body>
<h1>bumpscope</h1><p>${report.changeSet.changes.length} package change(s) on ${h(report.changeSet.packageManager)} · base <code>${h(report.changeSet.base.slice(0, 10))}</code> → head <code>${h(report.changeSet.head.slice(0, 10))}</code></p>
<p class="m">A verification focus list, not a safety verdict.${report.complete ? "" : " <b>Analysis incomplete.</b>"}</p>
${report.perf ? `<h2>Performance</h2><pre>${h(perfSummary(report).join("\n"))}</pre>` : ""}
${routeRows ? `<h2>Routes to verify</h2><table>${routeRows}</table>` : ""}
<div>${buttons}</div><input id="q" placeholder="filter by package…">
<div id="list">${rows || "<p>No evidence found within supported surface.</p>"}</div>
<h2>Coverage gaps</h2><ul>${report.coverage.notes.map((n) => `<li>${h(n)}</li>`).join("")}</ul>
<script>
const on=new Set(${JSON.stringify(SEVERITY_ORDER)});const q=document.getElementById('q');
function apply(){document.querySelectorAll('.f').forEach(e=>{e.style.display=on.has(e.dataset.sev)&&e.dataset.pkg.includes(q.value)?'':'none'})}
document.querySelectorAll('button').forEach(b=>b.onclick=()=>{const s=b.dataset.s;on.has(s)?on.delete(s):on.add(s);b.classList.toggle('on');apply()});q.oninput=apply;
</script></body></html>`;
}
