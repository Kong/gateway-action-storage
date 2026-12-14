import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import yaml from "js-yaml";
import Ajv from "ajv";
import addFormats from "ajv-formats";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const schema = JSON.parse(fs.readFileSync(path.join(ROOT, "schema.json"), "utf8"));
const raw = fs.readFileSync(path.join(ROOT, "skipped.yaml"), "utf8");
const data = yaml.load(raw) ?? {};

// allErrors: true reports all violations instead of stopping at the first
const ajv = new Ajv({ allErrors: true });
addFormats(ajv);

const validate = ajv.compile(schema);

if (!validate(data)) {
  for (const err of validate.errors) {
    console.error(`Validation failed at "${err.instancePath}": ${err.message}`);
  }
  process.exit(1);
}

// Case titles the schema accepts but that do not do what they say:
// - one encodeURIComponent rejects (a lone UTF-16 surrogate, e.g. a "\uD83D" escape in a
//   double-quoted YAML string): generate.js --cases percent-encodes every title, and for this one
//   skips the whole spec instead of the case;
// - one made only of '*': it marks every test pending, but Mocha still runs the before/after
//   hooks of the spec's describes, so a broken setup still fails the run. That is a whole-spec
//   entry's job, which does not load the spec at all.
const badTitles = [];
for (const section of ["skips_all_branches", "skips"]) {
  (data[section] ?? []).forEach((entry, i) => {
    (entry.cases ?? []).forEach((title, j) => {
      const at = `/${section}/${i}/cases/${j}`;
      try {
        encodeURIComponent(title);
      } catch {
        badTitles.push({ at, why: "not valid Unicode (lone UTF-16 surrogate)" });
      }
      if (/^\*+$/.test(title)) {
        badTitles.push({
          at,
          why: `a case of only "*" skips every test but still runs the spec's before/after hooks. To skip the whole spec, remove "cases"`,
        });
      }
    });
  });
}
if (badTitles.length > 0) {
  for (const { at, why } of badTitles) {
    console.error(`Validation failed at "${at}": ${why}`);
  }
  process.exit(1);
}

// a test name must be unique within each section. An entry with cases counts as the name plus
// its cases, so one spec can have a whole-spec entry and a cases entry, or two cases entries
// with different cases (each on its own branches). The same scope twice is still a duplicate.
const hasCases = (entry) => Array.isArray(entry.cases) && entry.cases.length > 0;
// The key compares the titles as a list, so a title that holds the label's " | " separator
// cannot collide with the same text split into two titles.
const scopeKeyOf = (entry) =>
  JSON.stringify([entry.name, hasCases(entry) ? [...entry.cases].sort() : null]);
const scopeLabelOf = (entry) =>
  hasCases(entry) ? `${entry.name} (cases: ${[...entry.cases].sort().join(" | ")})` : entry.name;

for (const [section, entries] of [
  ["skips_all_branches", data.skips_all_branches ?? []],
  ["skips", data.skips ?? []],
]) {
  const seen = new Set();
  const dups = new Map();
  for (const entry of entries) {
    const key = scopeKeyOf(entry);
    if (seen.has(key)) dups.set(key, scopeLabelOf(entry));
    seen.add(key);
  }
  if (dups.size > 0) {
    console.error(`Duplicate test names in ${section}: ${[...dups.values()].join(", ")}`);
    process.exit(1);
  }
}

// A cases entry has no effect where a whole-spec entry of the same spec already skips the whole
// file: on every branch, for a whole-spec entry in skips_all_branches, or on each of its branches
// for one in skips (a branch with include_descendants needs a whole-spec entry with it too).
// Typically the whole-spec entry was narrowed to cases and not deleted. Branches compare as
// written, so an overlap that only a branch wildcard creates is not reported.
const wholeAll = new Set((data.skips_all_branches ?? []).filter((e) => !hasCases(e)).map((e) => e.name));
const wholeOnBranches = (data.skips ?? []).filter((e) => !hasCases(e));
const coveredOn = (entry, branch) =>
  wholeOnBranches.some(
    (whole) =>
      whole.name === entry.name &&
      (whole.branches ?? []).includes(branch) &&
      (whole.include_descendants === true || entry.include_descendants !== true),
  );

const deadEntries = [];
for (const [section, entries] of [
  ["skips_all_branches", data.skips_all_branches ?? []],
  ["skips", data.skips ?? []],
]) {
  entries.forEach((entry, i) => {
    if (!hasCases(entry)) return;
    let where = "";
    if (wholeAll.has(entry.name)) {
      where = "on every branch (skips_all_branches)";
    } else if (section === "skips" && (entry.branches ?? []).every((branch) => coveredOn(entry, branch))) {
      where = `on ${entry.branches.join(", ")}`;
    }
    if (where) deadEntries.push({ at: `/${section}/${i}`, name: entry.name, where });
  });
}
if (deadEntries.length > 0) {
  for (const { at, name, where } of deadEntries) {
    console.error(
      `Validation failed at "${at}": the cases entry of "${name}" has no effect, because a whole-spec entry already skips the spec ${where}. Delete one of the two entries.`,
    );
  }
  process.exit(1);
}

// a branch name must appear at most once in reset_branches
const resetBranches = data.reset_branches ?? [];
const seenBranches = new Set();
const dupBranches = new Set();
for (const branch of resetBranches) {
  if (seenBranches.has(branch)) dupBranches.add(branch);
  seenBranches.add(branch);
}
if (dupBranches.size > 0) {
  console.error(`Duplicate reset_branches found: ${[...dupBranches].join(", ")}`);
  process.exit(1);
}

console.log("skipped.yaml is valid.");
