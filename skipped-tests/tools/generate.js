import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import yaml from "js-yaml";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const raw = fs.readFileSync(path.join(ROOT, "skipped.yaml"), "utf8");
const data = yaml.load(raw) ?? {};

// --cases: emit one `name#case` token per case of an entry. Only a consumer that knows the token
// passes the flag. Without it, an entry with cases renders as its bare name, so a branch whose
// filter predates cases skips the whole spec, as it did before cases existed.
const withCases = process.argv.slice(2).includes("--cases");

// Percent-encode a case title. After the '#' the token then holds only [A-Za-z0-9._~*%-]: no
// ',' ';' or ':' separator, no '#', and no regex metacharacter an older filter could choke on.
// '*' stays as it is, because it is the wildcard.
const encodeCase = (title) =>
  encodeURIComponent(title).replace(
    /[!'()]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );

const tokensOf = (entry) =>
  withCases && Array.isArray(entry.cases) && entry.cases.length > 0
    ? entry.cases.map((title) => `${entry.name}#${encodeCase(title)}`)
    : [entry.name];

const parts = [];

// A Set per key: a whole-spec entry and a cases entry of the same spec render as one bare name
// without --cases.
const allTokens = new Set((data.skips_all_branches ?? []).flatMap(tokensOf));
if (allTokens.size > 0) {
  parts.push(`all:${[...allTokens].join(",")}`);
}

const byBranch = Object.create(null);
for (const entry of data.skips ?? []) {
  for (const branch of entry.branches ?? []) {
    const includeDescendants = entry.include_descendants === true;
    if (includeDescendants && branch.includes("*")) {
      // Keep valid rules if invalid config bypasses schema validation.
      continue;
    }

    // The filter uses ^ as an internal marker, not as Git revision syntax.
    for (const ruleBranch of includeDescendants ? [branch, `${branch}^`] : [branch]) {
      const tokens = (byBranch[ruleBranch] ??= new Set());
      for (const token of tokensOf(entry)) tokens.add(token);
    }
  }
}
for (const [branch, tokens] of Object.entries(byBranch)) {
  parts.push(`${branch}:${[...tokens].join(",")}`);
}

for (const branch of data.reset_branches ?? []) {
  parts.push(`${branch}:reset`);
}

console.log(parts.join(";"));
