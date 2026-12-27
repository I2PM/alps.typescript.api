/** SiSi's results as CSV tables and as a self-contained HTML page (the same format as the Java port's Reports). */

import { cmp, fixed } from "./java.js";
import type { CategoryTime, SimulationResult, TimeStats } from "./results.js";

/** One row per subject: all times (hours), costs, chances and whether the times are known. */
export function subjectsCsv(result: SimulationResult): string {
  const header = ["subject", "simulated", "activeKnown", "responsesKnown", "firstSendsKnown"];
  for (const t of ["active", "waiting", "untilActivation", "billed", "vsmMain", "vsmSecondary", "vsmWaiting"]) {
    header.push(t + "MeanH", t + "SdH", t + "MinH", t + "MaxH");
  }
  header.push("costMean", "costMin", "costMax", "sumOfEndStateChances", "category");
  const lines = [header.join(";")];
  for (const s of result.subjects) {
    const row = [csv(s.name), bool(s.simulated), bool(s.activeDuration.known), bool(s.responsePathsKnown),
      bool(s.firstSendPathsKnown)];
    for (const t of [s.activeDuration, s.waitingDuration, s.waitingUntilActivation, s.billedDuration,
      s.vsmMainProcessing, s.vsmSecondaryProcessing, s.vsmWaiting]) {
      row.push(hours(t.meanNanos), hours(t.standardDeviationNanos), hours(t.minNanos), hours(t.maxNanos));
    }
    row.push(number(s.costs.mean), number(s.costs.min), number(s.costs.max), number(s.sumOfEndStateChances),
      csv(s.category));
    lines.push(row.join(";"));
  }
  return lines.join("\n") + "\n";
}

/** One row per end state of each subject with its chance. */
export function endStatesCsv(result: SimulationResult): string {
  const lines = ["subject;endState;chance"];
  for (const s of result.subjects) {
    for (const [state, chance] of sortedChances(s.endStateChances)) {
      lines.push(`${csv(s.name)};${csv(state)};${number(chance)}`);
    }
  }
  return lines.join("\n") + "\n";
}

/** One row per finding of the model check. */
export function findingsCsv(result: SimulationResult): string {
  const lines = ["section;severity;subject;element;message"];
  for (const f of result.findings) lines.push(`${f.section};${f.severity};${csv(f.subject)};${csv(f.elementIri)};${csv(f.message)}`);
  return lines.join("\n") + "\n";
}

/** A self-contained HTML page: overview, subjects, value stream summary, categories and the model check. */
export function html(result: SimulationResult, title: string): string {
  const out = ['<!DOCTYPE html>\n<html lang="en"><head><meta charset="utf-8"><title>', esc(title),
    "</title>\n<style>body{font-family:system-ui,sans-serif;margin:2rem;color:#222;max-width:1200px}",
    "table{border-collapse:collapse;margin:.5rem 0 1.5rem}",
    "th,td{border:1px solid #ccc;padding:.25rem .5rem;text-align:right}",
    "th{background:#f2f2f2}td.l,th.l{text-align:left}",
    ".unknown{color:#a60}.ERROR{color:#b00}.WARNING{color:#a60}.NOTE{color:#555}",
    "</style></head><body>\n", "<h1>", esc(title), "</h1>\n"];
  const st = result.settings;
  out.push(`<p>SiSi (SimpleSim) for TypeScript. Recursion depth ${st.maxRecursionDepth}, min/max at`
    + ` ${st.sigmasForMinMax} sigmas, ${st.useAbsoluteMinMax ? "absolute" : "weighted"} min/max.`
    + ' Times in hours; <span class="unknown">orange</span> times are not fully known.</p>\n');
  out.push('<h2>Subjects</h2>\n<table><tr><th class="l">Subject</th><th>Active (mean)</th><th>sd</th>'
    + "<th>min</th><th>max</th><th>Waiting</th><th>Until activation</th><th>Billed</th>"
    + "<th>Costs</th><th>End state chances</th></tr>\n");
  for (const s of result.subjects) {
    out.push(`<tr><td class="l">${esc(s.name)}</td>`);
    if (!s.simulated) {
      out.push('<td colspan="9" class="l">not simulated (see the model check)</td></tr>\n');
      continue;
    }
    const a = s.activeDuration;
    const cls = a.known ? "" : ' class="unknown"';
    for (const v of [a.meanNanos, a.standardDeviationNanos, a.minNanos, a.maxNanos]) out.push(`<td${cls}>${hours(v)}</td>`);
    out.push(cell(s.waitingDuration), cell(s.waitingUntilActivation), cell(s.billedDuration));
    out.push(`<td>${number(s.costs.mean)}</td><td>${percent(s.sumOfEndStateChances)}</td></tr>\n`);
  }
  out.push("</table>\n");
  for (const s of result.subjects) {
    if (!s.simulated) continue;
    out.push(`<h3>${esc(s.name)}</h3>\n<table><tr><th class="l">Time</th><th>mean</th><th>sd</th>`
      + "<th>min</th><th>max</th></tr>\n");
    for (const [label, t] of [["Overall active time", s.activeDuration], ["Inactive/waiting time", s.waitingDuration],
      ["Time until first activation", s.waitingUntilActivation], ["Billed time", s.billedDuration],
      ["VSM main processing time", s.vsmMainProcessing], ["VSM secondary processing time", s.vsmSecondaryProcessing],
      ["VSM internal waiting time", s.vsmWaiting]] as const) {
      out.push(row(label, t));
    }
    out.push('</table>\n<table><tr><th class="l">End state</th><th>Chance</th></tr>\n');
    for (const [state, chance] of sortedChances(s.endStateChances)) {
      out.push(`<tr><td class="l">${esc(state)}</td><td>${percent(chance)}</td></tr>\n`);
    }
    out.push("</table>\n");
    if (s.categoryTimes.length) out.push(categories(s.categoryTimes));
  }
  const v = result.valueStream;
  if (v !== undefined) {
    out.push('<h2>Value stream summary</h2>\n<table><tr><th class="l">Time</th><th>mean</th><th>min</th>'
      + "<th>max</th></tr>\n");
    for (const [label, t] of [["Message transmission (all messages)", v.messageTransmission],
      ["Main processing (all subjects)", v.mainProcessing], ["Secondary processing (all subjects)", v.secondaryProcessing],
      ["Waiting (all subjects)", v.waiting]] as const) {
      out.push(`<tr><td class="l">${esc(label)}</td><td>${hours(t.meanNanos)}</td>`
        + `<td>${hours(t.minNanos)}</td><td>${hours(t.maxNanos)}</td></tr>\n`);
    }
    for (const [label, ns] of [["Conveyance (internal)", v.conveyanceInternal],
      ["Conveyance (external)", v.conveyanceExternal], ["Information flow (internal)", v.informationFlowInternal],
      ["Information flow (external)", v.informationFlowExternal]] as const) {
      out.push(`<tr><td class="l">${label}</td><td>${hours(ns)}</td><td></td><td></td></tr>\n`);
    }
    out.push("</table>\n");
    if (v.processCategories.length) out.push("<h3>Element categories of the process</h3>\n" + categories(v.processCategories));
    if (v.messageCategories.length) {
      out.push('<h3>Message categories</h3>\n<table><tr><th class="l">Category</th><th>Messages</th>'
        + "<th>Transmission (mean)</th></tr>\n");
      for (const m of v.messageCategories) {
        out.push(`<tr><td class="l">${esc(m.name)}</td><td>${m.messages}</td><td>${hours(m.time.meanNanos)}</td></tr>\n`);
      }
      out.push("</table>\n");
    }
  }
  out.push(`<h2>Model check (${result.findings.length})</h2>\n<table><tr><th class="l">Severity</th>`
    + '<th class="l">Subject</th><th class="l">Finding</th></tr>\n');
  for (const f of result.findings) {
    out.push(`<tr class="${f.severity}"><td class="l">${f.severity}</td><td class="l">`
      + `${esc(f.subject)}</td><td class="l">${esc(f.message)}</td></tr>\n`);
  }
  out.push("</table>\n</body></html>\n");
  return out.join("");
}

/** The end state chances sorted by state ID (code unit order; the IDs are unique). */
function sortedChances(chances: ReadonlyMap<string, number>): [string, number][] {
  return [...chances].sort(([a], [b]) => cmp(a, b));
}

function categories(list: readonly CategoryTime[]): string {
  const out = ['<table><tr><th class="l">Category</th><th>Total (mean)</th><th>Do states</th><th>Send states</th>'
    + "<th>Receive states</th></tr>\n"];
  for (const c of list) {
    out.push(`<tr><td class="l">${esc(c.name)}</td><td>${hours(c.total.meanNanos)}</td>`
      + `<td>${hours(c.doStates.meanNanos)}</td><td>${hours(c.sendStates.meanNanos)}</td>`
      + `<td>${hours(c.receiveStates.meanNanos)}</td></tr>\n`);
  }
  out.push("</table>\n");
  return out.join("");
}

function row(label: string, t: TimeStats): string {
  const cls = t.known ? "" : ' class="unknown"';
  const cells = [t.meanNanos, t.standardDeviationNanos, t.minNanos, t.maxNanos].map((v) => `<td${cls}>${hours(v)}</td>`).join("");
  return `<tr><td class="l">${esc(label)}</td>${cells}</tr>\n`;
}

function cell(t: TimeStats): string {
  return `<td${t.known ? "" : ' class="unknown"'}>${hours(t.meanNanos)}</td>`;
}

function hours(nanoseconds: number): string {
  return fixed(nanoseconds / 3_600_000_000_000, 2);
}

function number(v: number): string {
  return fixed(v, 4);
}

function percent(v: number): string {
  return fixed(v * 100, 1) + "%";
}

function bool(b: boolean): string {
  return b ? "true" : "false";
}

function csv(s: string | undefined): string {
  if (!s) return "";
  // a spreadsheet would run a text that starts like this as a formula; the apostrophe makes it a text
  if ("=+-@\t\r".includes(s[0])) s = "'" + s;
  if (/[;"\n\r]/.test(s)) return '"' + s.replaceAll('"', '""') + '"';
  return s;
}

function esc(s: string | undefined): string {
  if (s === undefined) return "";
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}
