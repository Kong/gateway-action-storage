import fs from "fs";
import path from "path";
import { execFileSync } from "child_process";
import { fileURLToPath } from "url";
import yaml from "js-yaml";

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const FILE = "skipped-tests/skipped.yaml";
const NEW_DAYS = 7;
const STALE_DAYS = 21;
// Slack rejects a section whose text is over 3000 characters (invalid_blocks), and the whole post
// fails. A list section is split into blocks under this size; the margin covers counting quirks.
const SECTION_MAX = 2900;
// One entry's line never takes more than this, so the case titles of one entry cannot fill a block.
const LINE_MAX = 1000;
const CASE_TITLE_MAX = 200;

const data = yaml.load(fs.readFileSync(path.join(REPO, FILE), "utf8")) ?? {};

// The age follows the spec, not its cases: adding or editing a case, or narrowing a whole-spec
// entry to cases, keeps the age, so a stale skip stays stale. Two entries of one spec in a
// section (whole-spec and cases, or cases on different branches) show the older age.
const keyOf = (section, entry) => `${section}:${entry.name}`;

function lastAddedTimestamps() {
  let commits;
  try {
    commits = execFileSync(
      "git",
      ["log", "--reverse", "--format=%H %ct", "--", FILE],
      { cwd: REPO, encoding: "utf8" },
    )
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [sha, ts] = line.split(" ");
        return { sha, ts: Number(ts) * 1000 };
      });
  } catch {
    return {};
  }

  const lastAdded = {};
  let present = new Set();
  for (const { sha, ts } of commits) {
    let doc;
    try {
      doc = yaml.load(
        execFileSync("git", ["show", `${sha}:${FILE}`], {
          cwd: REPO,
          encoding: "utf8",
          maxBuffer: 10 * 1024 * 1024,
        }),
      );
    } catch {
      continue;
    }
    const entries = new Set();
    if (doc && typeof doc === "object") {
      for (const section of ["skips_all_branches", "skips"]) {
        for (const entry of doc[section] ?? []) {
          entries.add(keyOf(section, entry));
        }
      }
    }
    for (const key of entries) {
      if (!present.has(key)) lastAdded[key] = ts;
    }
    present = entries;
  }
  return lastAdded;
}

const lastAdded = lastAddedTimestamps();

function withAge(section, entries) {
  return entries.map((entry) => {
    const ts = lastAdded[keyOf(section, entry)];
    const days = ts == null ? null : Math.floor((Date.now() - ts) / 86400000);
    return { ...entry, section, addedDays: days };
  });
}

const allBranch = withAge("skips_all_branches", data.skips_all_branches ?? []);
const perBranch = withAge("skips", data.skips ?? []);
const resets = data.reset_branches ?? [];

function ageTag(days) {
  if (days == null) return "_age unknown_";
  if (days <= NEW_DAYS) return `🆕 ${days}d`;
  if (days >= STALE_DAYS) return `⚠️ ${days}d`;
  return `${days}d`;
}

function esc(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

const blocks = [];

function header(text) {
  blocks.push({ type: "header", text: { type: "plain_text", text, emoji: true } });
}

function md(text) {
  blocks.push({ type: "section", text: { type: "mrkdwn", text } });
}

function divider() {
  blocks.push({ type: "divider" });
}

const clip = (s, max) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

function bullet(entry) {
  const head = `• \`${esc(entry.name)}\``;
  let tail = ` — ${esc(entry.owner)} — ${ageTag(entry.addedDays)}`;
  if (entry.section === "skips") {
    tail += ` — ${esc((entry.branches ?? []).join(", "))}`;
  }
  if (!Array.isArray(entry.cases) || entry.cases.length === 0) {
    return head + tail;
  }

  // A title goes in a code span, as the name does, so Slack shows its * _ ~ as written instead of
  // as bold, italic or strikethrough. A backtick would close the span, and mrkdwn cannot escape
  // it, so it shows as the look-alike ˋ (U+02CB).
  // Every title while the line fits in LINE_MAX, then "+N more" for the rest.
  const titles = entry.cases.map(
    (title) => `\`${esc(clip(title, CASE_TITLE_MAX)).replace(/`/g, "ˋ")}\``,
  );
  const line = (shown) =>
    `${head} › ${titles.slice(0, shown).join(", ")}${
      shown < titles.length ? `, +${titles.length - shown} more` : ""
    }${tail}`;
  let shown = titles.length;
  while (shown > 1 && line(shown).length > LINE_MAX) shown--;
  return line(shown);
}

function sortedEntries(entries) {
  return entries.sort(
    (a, b) => (b.addedDays ?? -1) - (a.addedDays ?? -1) || a.name.localeCompare(b.name),
  );
}

// A section with its title on the first block and the lines split over as many blocks as they
// need, each under SECTION_MAX. A single line over SECTION_MAX is clipped, as the last resort.
function mdList(title, lines) {
  let text = title;
  for (const raw of lines) {
    const next = clip(raw, SECTION_MAX);
    if (text.length + 1 + next.length > SECTION_MAX) {
      md(text);
      text = next;
    } else {
      text += `\n${next}`;
    }
  }
  md(text);
}

const date = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Shanghai",
  dateStyle: "short",
}).format(new Date());

const newCount = [...allBranch, ...perBranch].filter(
  (e) => e.addedDays != null && e.addedDays <= NEW_DAYS,
).length;
const staleCount = [...allBranch, ...perBranch].filter(
  (e) => e.addedDays != null && e.addedDays >= STALE_DAYS,
).length;

header(`Skipped tests digest — ${date}`);

let summary = `${allBranch.length} skipped on all branches · ${perBranch.length} on specific branches · ${resets.length} reset branches`;
if (newCount > 0 || staleCount > 0) {
  const bits = [];
  if (newCount > 0) bits.push(`🆕 ${newCount} new`);
  if (staleCount > 0) bits.push(`⚠️ ${staleCount} older than ${STALE_DAYS} days`);
  summary += `\n${bits.join(" · ")} — <!here> let's clean these up`;
}
md(summary);

if (allBranch.length > 0) {
  divider();
  mdList(`*Skipped on all branches (${allBranch.length})*`, sortedEntries(allBranch).map(bullet));
}

if (perBranch.length > 0) {
  divider();
  mdList(`*Skipped on specific branches (${perBranch.length})*`, sortedEntries(perBranch).map(bullet));
}

if (resets.length > 0) {
  divider();
  md(
    `*Reset branches (${resets.length})* — runs with no skips applied\n${resets
      .map((b) => `\`${esc(b)}\``)
      .join(" · ")}`,
  );
}

// generate.js renders a cases entry as its bare name for a kong-ee branch whose filter predates
// cases, so there the entry skips the whole spec, not only the cases the bullet lists.
const footer = [];
if ([...allBranch, ...perBranch].some((e) => Array.isArray(e.cases) && e.cases.length > 0)) {
  footer.push(
    "Cases entries (›) skip the whole spec on kong-ee branches without the case filter (<https://github.com/Kong/kong-ee/pull/26790|kong-ee#26790>).",
  );
}
footer.push(
  `See <https://github.com/Kong/gateway-action-storage/blob/main/skipped-tests/skipped.yaml|skipped.yaml> for details`,
);

divider();
blocks.push({
  type: "context",
  elements: [{ type: "mrkdwn", text: footer.join("\n") }],
});

const empty = allBranch.length === 0 && perBranch.length === 0 && resets.length === 0;
const text = empty
  ? "Skipped tests digest — no skipped tests 🎉"
  : `Skipped tests digest — ${allBranch.length + perBranch.length} skips, ${staleCount} stale, ${newCount} new`;

console.log(JSON.stringify({ text, blocks: empty ? [blocks[0]] : blocks }, null, 2));
