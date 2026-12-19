import fs from "node:fs";
import path from "node:path";

import { isProbablyText } from "./fs.mjs";
import { formatCommandFailure, runCommand, runCommandChecked } from "./process.mjs";

const MAX_UNTRACKED_BYTES = 64 * 1024;
// Review runs cannot call git themselves (Claude gets only Read, Grep, and Glob), so review
// context always carries the diff. Above this budget the diff is cut at a file boundary and omitted files are listed.
const DEFAULT_INLINE_DIFF_MAX_BYTES = 1024 * 1024;
const DIFF_ARGS = ["--no-ext-diff", "--no-textconv", "--submodule=diff"];
// Caps for review-context sections that grow with the number of files, such as a repository with
// an unignored node_modules: without them the prompt can exceed the model's input limit.
const GIT_STATUS_MAX_BYTES = 64 * 1024;
const OMITTED_FILE_LIST_MAX_BYTES = 16 * 1024;

// Print non-ASCII paths as they are, so Claude can open them; git would show "caf\303\251.js".
const GIT_CONFIG_ARGS = ["-c", "core.quotePath=false"];

// Status, file lists, logs and stats of a large tree outgrow spawnSync's 1 MiB default; their
// output is capped later, where it is put into the prompt.
const GIT_MAX_BUFFER_BYTES = 256 * 1024 * 1024;

// Git is directly executable on Windows. Repository-derived arguments must never pass through a shell.
function git(cwd, args, options = {}) {
  return runCommand("git", [...GIT_CONFIG_ARGS, ...args], { cwd, maxBuffer: GIT_MAX_BUFFER_BYTES, ...options, shell: false });
}

function gitChecked(cwd, args, options = {}) {
  return runCommandChecked("git", [...GIT_CONFIG_ARGS, ...args], { cwd, maxBuffer: GIT_MAX_BUFFER_BYTES, ...options, shell: false });
}

// NUL-separated output keeps file names raw; without -z git quotes names such as "caf\303\251.js".
function listFilesZ(cwd, args) {
  return String(gitChecked(cwd, [...args, "-z"]).stdout).split("\0").filter(Boolean);
}

function listUniqueFiles(...groups) {
  return [...new Set(groups.flat().filter(Boolean))].sort();
}

function normalizeMaxInlineDiffBytes(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_INLINE_DIFF_MAX_BYTES;
  }
  return Math.floor(parsed);
}

function readGitOutputWithinBudget(cwd, args, budgetBytes) {
  const result = git(cwd, args, { maxBuffer: budgetBytes + 1 });
  const errorCode = result.error && "code" in result.error ? result.error.code : null;
  if (result.error && errorCode !== "ENOBUFS") {
    throw result.error;
  }
  if (!result.error && result.status !== 0) {
    throw new Error(formatCommandFailure(result));
  }
  const text = result.stdout ?? "";
  return {
    text,
    overflowed: errorCode === "ENOBUFS" || Buffer.byteLength(text, "utf8") > budgetBytes
  };
}

function truncateUtf8(text, maxBytes) {
  const buffer = Buffer.from(text, "utf8");
  if (buffer.length <= maxBytes) {
    return text;
  }
  // Drop a trailing partial multi-byte sequence.
  return buffer.subarray(0, maxBytes).toString("utf8").replace(/�$/, "");
}

/** Where `file`'s diff header starts in `text`, or -1. */
function findDiffHeader(text, file) {
  const plain = text.indexOf(` b/${file}\n`);
  return plain >= 0 ? plain : text.indexOf(` b/${file}"`);
}

/**
 * Reads several diffs into one budget. Each section names the files it covers. Returns the kept
 * text, whether anything was cut, and the files whose diff in some section is missing or cut short.
 */
function collectDiffsWithinBudget(cwd, sections, budgetBytes) {
  const kept = [];
  const omitted = new Set();
  let remaining = budgetBytes;
  let truncated = false;

  for (const section of sections) {
    if (remaining <= 0) {
      truncated = true;
      kept.push({ title: section.title, body: "(omitted: review budget exhausted)" });
      section.files.forEach((file) => omitted.add(file));
      continue;
    }
    const { text, overflowed } = readGitOutputWithinBudget(cwd, section.args, remaining);
    if (!overflowed) {
      kept.push({ title: section.title, body: text });
      remaining -= Buffer.byteLength(text, "utf8");
      continue;
    }

    truncated = true;
    const clipped = truncateUtf8(text, remaining);
    const lastFileStart = clipped.lastIndexOf("\ndiff --git ");
    const body = lastFileStart > 0 ? clipped.slice(0, lastFileStart + 1) : clipped;
    kept.push({ title: `${section.title} (truncated)`, body });
    remaining = 0;

    for (const file of section.files) {
      if (findDiffHeader(body, file) < 0) {
        omitted.add(file);
      }
    }
    if (lastFileStart <= 0) {
      // Even the first file did not fit: its diff is shown cut short, so list it too.
      const partial = section.files
        .map((file) => ({ file, at: findDiffHeader(body, file) }))
        .filter((entry) => entry.at >= 0)
        .sort((a, b) => b.at - a.at)[0];
      if (partial) {
        omitted.add(partial.file);
      }
    }
  }

  return { sections: kept, truncated, omittedFiles: [...omitted], remaining: Math.max(remaining, 0) };
}

function buildBranchComparison(cwd, baseRef) {
  const mergeBase = gitChecked(cwd, ["merge-base", "HEAD", baseRef]).stdout.trim();
  return {
    mergeBase,
    commitRange: `${mergeBase}..HEAD`,
    reviewRange: `${baseRef}...HEAD`
  };
}

export function ensureGitRepository(cwd) {
  const result = git(cwd, ["rev-parse", "--show-toplevel"]);
  const errorCode = result.error && "code" in result.error ? result.error.code : null;
  if (errorCode === "ENOENT") {
    throw new Error("git is not installed. Install Git and retry.");
  }
  if (result.status !== 0) {
    throw new Error("This command must run inside a Git repository.");
  }
  return result.stdout.trim();
}

export function getRepoRoot(cwd) {
  return gitChecked(cwd, ["rev-parse", "--show-toplevel"]).stdout.trim();
}

export function detectDefaultBranch(cwd) {
  const symbolic = git(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD"]);
  if (symbolic.status === 0) {
    const remoteHead = symbolic.stdout.trim();
    // Compare with the remote branch itself: a local branch of the same name may be missing or
    // behind, and then upstream commits would be reviewed as changes of this branch.
    const exists = git(cwd, ["show-ref", "--verify", "--quiet", remoteHead]);
    if (remoteHead.startsWith("refs/remotes/origin/") && exists.status === 0) {
      return remoteHead.replace("refs/remotes/", "");
    }
  }

  const candidates = ["main", "master", "trunk"];
  for (const candidate of candidates) {
    const local = git(cwd, ["show-ref", "--verify", "--quiet", `refs/heads/${candidate}`]);
    if (local.status === 0) {
      return candidate;
    }
    const remote = git(cwd, ["show-ref", "--verify", "--quiet", `refs/remotes/origin/${candidate}`]);
    if (remote.status === 0) {
      return `origin/${candidate}`;
    }
  }

  throw new Error("Unable to detect the repository default branch. Pass --base <ref> or use --scope working-tree.");
}

export function getCurrentBranch(cwd) {
  return gitChecked(cwd, ["branch", "--show-current"]).stdout.trim() || "HEAD";
}

export function getWorkingTreeState(cwd) {
  const staged = listFilesZ(cwd, ["diff", "--cached", "--name-only"]);
  const unstaged = listFilesZ(cwd, ["diff", "--name-only"]);
  const untracked = listFilesZ(cwd, ["ls-files", "--others", "--exclude-standard"]);

  return {
    staged,
    unstaged,
    untracked,
    isDirty: staged.length > 0 || unstaged.length > 0 || untracked.length > 0
  };
}

export function resolveReviewTarget(cwd, options = {}) {
  ensureGitRepository(cwd);

  const requestedScope = options.scope ?? "auto";
  const baseRef = options.base ?? null;
  const state = getWorkingTreeState(cwd);
  const supportedScopes = new Set(["auto", "working-tree", "branch"]);

  if (baseRef) {
    return {
      mode: "branch",
      label: `branch diff against ${baseRef}`,
      baseRef,
      explicit: true
    };
  }

  if (requestedScope === "working-tree") {
    return {
      mode: "working-tree",
      label: "working tree diff",
      explicit: true
    };
  }

  if (!supportedScopes.has(requestedScope)) {
    throw new Error(
      `Unsupported review scope "${requestedScope}". Use one of: auto, working-tree, branch, or pass --base <ref>.`
    );
  }

  if (requestedScope === "branch") {
    const detectedBase = detectDefaultBranch(cwd);
    return {
      mode: "branch",
      label: `branch diff against ${detectedBase}`,
      baseRef: detectedBase,
      explicit: true
    };
  }

  if (state.isDirty) {
    return {
      mode: "working-tree",
      label: "working tree diff",
      explicit: false
    };
  }

  const detectedBase = detectDefaultBranch(cwd);
  return {
    mode: "branch",
    label: `branch diff against ${detectedBase}`,
    baseRef: detectedBase,
    explicit: false
  };
}


function formatSection(title, body) {
  // Keep leading spaces: `git status --short` puts the index column first, and it is often blank.
  const text = String(body ?? "").replace(/^(?:[ \t]*\n)+/, "").trimEnd();
  return [`## ${title}`, "", text.trim() ? text : "(none)", ""].join("\n");
}

/**
 * Reads an untracked file for the review context. Symlinks are never followed: their target may
 * be outside the repository, which the read-only guard would refuse to read, or a device such as
 * /dev/zero. The context shows the link text instead, which is what git would commit.
 */
function formatUntrackedFile(cwd, relativePath) {
  const absolutePath = path.join(cwd, relativePath);
  let stat;
  try {
    stat = fs.lstatSync(absolutePath);
  } catch {
    return `### ${relativePath}\n(skipped: unreadable file)`;
  }
  if (stat.isSymbolicLink()) {
    let target = "";
    try {
      target = fs.readlinkSync(absolutePath);
    } catch {
      return `### ${relativePath}\n(symlink; target unreadable)`;
    }
    return `### ${relativePath}\n(symlink -> ${target})`;
  }
  if (stat.isDirectory()) {
    return `### ${relativePath}\n(skipped: directory)`;
  }
  if (!stat.isFile()) {
    return `### ${relativePath}\n(skipped: not a regular file)`;
  }
  if (stat.size > MAX_UNTRACKED_BYTES) {
    return `### ${relativePath}\n(skipped: ${stat.size} bytes exceeds ${MAX_UNTRACKED_BYTES} byte limit; read it with Read if needed)`;
  }

  let buffer;
  let fd = null;
  try {
    // O_NOFOLLOW closes the gap between lstat and open in which the file could become a symlink.
    fd = fs.openSync(absolutePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.size > MAX_UNTRACKED_BYTES) {
      return `### ${relativePath}\n(skipped: changed while it was read)`;
    }
    buffer = fs.readFileSync(fd);
  } catch {
    return `### ${relativePath}\n(skipped: unreadable file)`;
  } finally {
    if (fd !== null) {
      fs.closeSync(fd);
    }
  }
  if (!isProbablyText(buffer)) {
    return `### ${relativePath}\n(skipped: binary file)`;
  }

  return [`### ${relativePath}`, "```", buffer.toString("utf8").trimEnd(), "```"].join("\n");
}

/**
 * Inlines untracked files until the budget left over from the diffs runs out. The files after
 * that are not read and get one line together, so thousands of them cannot flood the prompt.
 */
function formatUntrackedFilesWithinBudget(cwd, files, budgetBytes) {
  const blocks = [];
  const omittedFiles = [];
  let remaining = budgetBytes;
  for (const file of files) {
    if (omittedFiles.length > 0) {
      omittedFiles.push(file);
      continue;
    }
    const block = formatUntrackedFile(cwd, file);
    const size = Buffer.byteLength(block, "utf8") + 2;
    if (size > remaining) {
      omittedFiles.push(file);
      continue;
    }
    blocks.push(block);
    remaining -= size;
  }
  if (omittedFiles.length > 0) {
    blocks.push(
      `(${omittedFiles.length} more untracked file(s) not inlined: the review budget is exhausted. They are listed under "Files Without Inline Diff"; read them with Read.)`
    );
  }
  return { body: blocks.join("\n\n"), omittedFiles };
}

/** Keeps whole lines of `text` up to `maxBytes` and notes how many lines were left out. */
function capLines(text, maxBytes, noun) {
  const lines = String(text ?? "").split("\n");
  const kept = [];
  let used = 0;
  for (const line of lines) {
    const size = Buffer.byteLength(line, "utf8") + 1;
    if (used + size > maxBytes) {
      break;
    }
    kept.push(line);
    used += size;
  }
  const dropped = lines.length - kept.length;
  return dropped > 0 ? `${kept.join("\n")}\n(${dropped} more ${noun} not shown)` : kept.join("\n");
}

function formatOmittedFiles(omittedFiles) {
  return omittedFiles.length > 0
    ? formatSection("Files Without Inline Diff", capLines(omittedFiles.join("\n"), OMITTED_FILE_LIST_MAX_BYTES, "files"))
    : "";
}

function collectWorkingTreeContext(cwd, state, budgetBytes) {
  const status = gitChecked(cwd, ["status", "--short", "--untracked-files=all"]).stdout.trimEnd();
  const changedFiles = listUniqueFiles(state.staged, state.unstaged, state.untracked);
  const diffs = collectDiffsWithinBudget(
    cwd,
    [
      { title: "Staged Diff", args: ["diff", "--cached", ...DIFF_ARGS], files: state.staged },
      { title: "Unstaged Diff", args: ["diff", ...DIFF_ARGS], files: state.unstaged }
    ],
    budgetBytes
  );
  const untracked = formatUntrackedFilesWithinBudget(cwd, state.untracked, diffs.remaining);
  const omittedFiles = [...diffs.omittedFiles, ...untracked.omittedFiles];
  const parts = [
    formatSection("Git Status", capLines(status, GIT_STATUS_MAX_BYTES, "status entries")),
    ...diffs.sections.map((section) => formatSection(section.title, section.body)),
    formatSection("Untracked Files", untracked.body),
    formatOmittedFiles(omittedFiles)
  ].filter(Boolean);

  return {
    mode: "working-tree",
    summary: `Reviewing ${state.staged.length} staged, ${state.unstaged.length} unstaged, and ${state.untracked.length} untracked file(s).`,
    content: parts.join("\n"),
    changedFiles,
    truncated: diffs.truncated || untracked.omittedFiles.length > 0,
    omittedFiles
  };
}

function collectBranchContext(cwd, baseRef, budgetBytes, comparison = buildBranchComparison(cwd, baseRef)) {
  const currentBranch = getCurrentBranch(cwd);
  const changedFiles = listFilesZ(cwd, ["diff", "--name-only", comparison.commitRange]);
  const logOutput = gitChecked(cwd, ["log", "--oneline", "--decorate", comparison.commitRange]).stdout.trim();
  const diffStat = gitChecked(cwd, ["diff", "--stat", comparison.commitRange]).stdout.trim();
  const diffs = collectDiffsWithinBudget(
    cwd,
    [{ title: "Branch Diff", args: ["diff", ...DIFF_ARGS, comparison.commitRange], files: changedFiles }],
    budgetBytes
  );

  return {
    mode: "branch",
    summary: `Reviewing branch ${currentBranch} against ${baseRef} from merge-base ${comparison.mergeBase}.`,
    content: [
      formatSection("Commit Log", logOutput),
      formatSection("Diff Stat", diffStat),
      ...diffs.sections.map((section) => formatSection(section.title, section.body)),
      formatOmittedFiles(diffs.omittedFiles)
    ]
      .filter(Boolean)
      .join("\n"),
    changedFiles,
    comparison,
    truncated: diffs.truncated,
    omittedFiles: diffs.omittedFiles
  };
}

function buildCollectionGuidance(details) {
  const base =
    "This is a read-only run: you can read and search files inside the repository with Read, Grep, and Glob, but you cannot run shell commands (git included), edit files, or use the web.";
  if (!details.truncated) {
    return `Use the repository context as primary evidence. ${base}`;
  }
  return `The diff in the repository context was truncated to fit the review budget. Files listed under "Files Without Inline Diff" changed but their diffs are omitted; read their current contents with Read before drawing conclusions about them. ${base}`;
}

export function collectReviewContext(cwd, target, options = {}) {
  const repoRoot = getRepoRoot(cwd);
  const currentBranch = getCurrentBranch(repoRoot);
  const budgetBytes = normalizeMaxInlineDiffBytes(options.maxInlineDiffBytes);
  const details =
    target.mode === "working-tree"
      ? collectWorkingTreeContext(repoRoot, getWorkingTreeState(repoRoot), budgetBytes)
      : collectBranchContext(repoRoot, target.baseRef, budgetBytes);

  return {
    cwd: repoRoot,
    repoRoot,
    branch: currentBranch,
    target,
    fileCount: details.changedFiles.length,
    inputMode: details.truncated ? "truncated-diff" : "inline-diff",
    collectionGuidance: buildCollectionGuidance(details),
    ...details
  };
}
