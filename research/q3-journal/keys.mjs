// Recompute Claude Code journal keys from a probe journal to see what each
// stage-2 key is chained on. Usage: node keys.mjs cc-probe-journal.jsonl
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
const lines = readFileSync(process.argv[2], "utf8").trim().split("\n").map(JSON.parse);
const started = lines.filter(l => l.type === "started").map(l => ({ label: l.label, key: l.key }));
const P = {
  "S1 slow": "Automated cache test step. Do not use any tools. Write the integers from 1 to 1500 separated by commas, with no other text. Then on a final new line write exactly: S1-slow",
  "S1 fast": "Automated cache test step. Do not use any tools. Reply with exactly: S1-fast",
  "S2 slow": "Automated cache test step. Do not use any tools. Reply with exactly: S2-slow",
  "S2 fast": "Automated cache test step. Do not use any tools. Reply with exactly: S2-fast",
};
const optsVariants = ['{"effort":"low","model":"haiku"}', '{"model":"haiku","effort":"low"}', '{}', ''];
const k = (prev, prompt, opts) => "v2:" + createHash("sha256").update(prev).update("\0").update(prompt).update("\0").update(opts).digest("hex");
const all = new Map(started.map(s => [s.key, s.label]));
// Try: each started key = k(prev, prompt, opts) for prev in {"", any other key}
for (const s of started) {
  let found = null;
  for (const opts of optsVariants) for (const prev of ["", ...started.map(x => x.key)]) {
    if (k(prev, P[s.label], opts) === s.key) found = { opts, prev: prev ? all.get(prev) : "(vide)" };
  }
  console.log(s.label.padEnd(8), s.key.slice(0, 16), found ? `= H(prev=${found.prev}, prompt, opts=${found.opts})` : "aucune formule trouvee");
}
