function severityRank(severity) {
  switch (severity) {
    case "critical":
      return 0;
    case "high":
      return 1;
    case "medium":
      return 2;
    default:
      return 3;
  }
}

function formatLineRange(finding) {
  if (!finding.line_start) {
    return "";
  }
  if (!finding.line_end || finding.line_end === finding.line_start) {
    return `:${finding.line_start}`;
  }
  return `:${finding.line_start}-${finding.line_end}`;
}

const REVIEW_VERDICTS = new Set(["approve", "needs-attention"]);

export function validateReviewResultShape(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return "Expected a top-level JSON object.";
  }
  if (typeof data.verdict !== "string" || !data.verdict.trim()) {
    return "Missing string `verdict`.";
  }
  if (!REVIEW_VERDICTS.has(data.verdict.trim())) {
    return `Unknown \`verdict\` ${JSON.stringify(data.verdict)}: expected "approve" or "needs-attention".`;
  }
  if (typeof data.summary !== "string" || !data.summary.trim()) {
    return "Missing string `summary`.";
  }
  if (!Array.isArray(data.findings)) {
    return "Missing array `findings`.";
  }
  if (!Array.isArray(data.next_steps)) {
    return "Missing array `next_steps`.";
  }
  return null;
}

function normalizeReviewFinding(finding, index) {
  const source = finding && typeof finding === "object" && !Array.isArray(finding) ? finding : {};
  const lineStart = Number.isInteger(source.line_start) && source.line_start > 0 ? source.line_start : null;
  const lineEnd =
    Number.isInteger(source.line_end) && source.line_end > 0 && (!lineStart || source.line_end >= lineStart)
      ? source.line_end
      : lineStart;

  return {
    severity: typeof source.severity === "string" && source.severity.trim() ? source.severity.trim() : "low",
    title: typeof source.title === "string" && source.title.trim() ? source.title.trim() : `Finding ${index + 1}`,
    body: typeof source.body === "string" && source.body.trim() ? source.body.trim() : "No details provided.",
    file: typeof source.file === "string" && source.file.trim() ? source.file.trim() : "unknown",
    line_start: lineStart,
    line_end: lineEnd,
    recommendation: typeof source.recommendation === "string" ? source.recommendation.trim() : ""
  };
}

function normalizeReviewResultData(data) {
  return {
    verdict: data.verdict.trim(),
    summary: data.summary.trim(),
    findings: data.findings.map((finding, index) => normalizeReviewFinding(finding, index)),
    next_steps: data.next_steps
      .filter((step) => typeof step === "string" && step.trim())
      .map((step) => step.trim())
  };
}

function formatJobLine(job) {
  const parts = [job.id, `${job.status || "unknown"}`];
  if (job.kindLabel) {
    parts.push(job.kindLabel);
  }
  if (job.title) {
    parts.push(job.title);
  }
  return parts.join(" | ");
}

function escapeMarkdownCell(value) {
  return String(value ?? "")
    .replace(/\|/g, "\\|")
    .replace(/\r?\n/g, " ")
    .trim();
}

function appendActiveJobsTable(lines, jobs) {
  lines.push("Active jobs:");
  lines.push("| Job | Kind | Status | Phase | Elapsed | Summary | Actions |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- |");
  for (const job of jobs) {
    const actions = [`/claude-status ${job.id}`];
    if (job.status === "queued" || job.status === "running") {
      actions.push(`/claude-cancel ${job.id}`);
    }
    lines.push(
      `| ${escapeMarkdownCell(job.id)} | ${escapeMarkdownCell(job.kindLabel)} | ${escapeMarkdownCell(job.status)} | ${escapeMarkdownCell(job.phase ?? "")} | ${escapeMarkdownCell(job.elapsed ?? "")} | ${escapeMarkdownCell(job.summary ?? "")} | ${actions.map((action) => `\`${action}\``).join("<br>")} |`
    );
  }
}

function pushJobDetails(lines, job, options = {}) {
  lines.push(`- ${formatJobLine(job)}`);
  if (job.summary) {
    lines.push(`  Summary: ${job.summary}`);
  }
  if (job.phase) {
    lines.push(`  Phase: ${job.phase}`);
  }
  if (options.showElapsed && job.elapsed) {
    lines.push(`  Elapsed: ${job.elapsed}`);
  }
  if (options.showDuration && job.duration) {
    lines.push(`  Duration: ${job.duration}`);
  }
  if (job.logFile && options.showLog) {
    lines.push(`  Log: ${job.logFile}`);
  }
  if ((job.status === "queued" || job.status === "running") && options.showResultHint) {
    lines.push(`  Wait for the result: /claude-result ${job.id} --wait`);
  }
  if ((job.status === "queued" || job.status === "running") && options.showCancelHint) {
    lines.push(`  Cancel: /claude-cancel ${job.id}`);
  }
  if (job.status !== "queued" && job.status !== "running" && options.showResultHint) {
    lines.push(`  Result: /claude-result ${job.id}`);
  }
  if (job.progressPreview?.length) {
    lines.push("  Progress:");
    for (const line of job.progressPreview) {
      lines.push(`    ${line}`);
    }
  }
}


function appendWarningsSection(lines, warnings) {
  if (!Array.isArray(warnings) || warnings.length === 0) {
    return;
  }

  lines.push("", "Claude warnings:");
  for (const warning of warnings) {
    lines.push(`- ${warning}`);
  }
}

const MAX_DENIED_LINES = 10;

function describeDeniedInput(input) {
  if (!input || typeof input !== "object") {
    return "";
  }
  const target = input.file_path ?? input.path ?? input.pattern ?? null;
  return typeof target === "string" && target ? ` ${target}` : "";
}

/** Lists the tool calls Claude Code refused during the run, one line per distinct call. */
export function formatDeniedToolCalls(deniedTools) {
  if (!Array.isArray(deniedTools) || deniedTools.length === 0) {
    return [];
  }
  const counts = new Map();
  for (const call of deniedTools) {
    const line = `${call.toolName}${describeDeniedInput(call.input)}`;
    counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  const lines = [...counts].slice(0, MAX_DENIED_LINES).map(([line, count]) => `- ${line}${count > 1 ? ` (${count} times)` : ""}`);
  if (counts.size > MAX_DENIED_LINES) {
    lines.push(`- ...and ${counts.size - MAX_DENIED_LINES} more`);
  }
  return ["Refused by Claude Code's read-only policy:", ...lines];
}

/** Formats token usage, for example "45,251 tokens (43,680 input, 1,571 output, 40,000 cached)". */
export function formatUsage(usage) {
  if (!usage || typeof usage !== "object" || !Number.isFinite(usage.total_tokens)) {
    return null;
  }
  const number = (value) => Number(value).toLocaleString("en-US");
  const parts = [`${number(usage.input_tokens ?? 0)} input`, `${number(usage.output_tokens ?? 0)} output`];
  if (usage.cache_read_tokens > 0) {
    parts.push(`${number(usage.cache_read_tokens)} cached`);
  }
  return `${number(usage.total_tokens)} tokens (${parts.join(", ")})`;
}

function appendRunDetails(lines, meta = {}) {
  const denied = formatDeniedToolCalls(meta.deniedTools);
  if (denied.length > 0) {
    lines.push("", ...denied);
  }
  const runParts = [
    ...(meta.model ? [`model ${meta.model}`] : []),
    ...(meta.effort ? [`effort ${meta.effort}`] : [])
  ];
  const usage = formatUsage(meta.usage);
  if (runParts.length > 0 || usage) {
    lines.push("", `Run: ${[...runParts, ...(usage ? [usage] : [])].join(", ")} (Claude subscription usage)`);
  }
}

export function renderSetupReport(report) {
  const lines = [
    "# Claude Setup",
    "",
    `Status: ${report.ready ? "ready" : "needs attention"}`,
    "",
    "Checks:",
    `- node: ${report.node.detail}`,
    `- claude: ${report.claude.detail}`,
    `- auth: ${report.auth.detail}`,
    `- review defaults: model ${report.defaultModel}, effort ${report.defaultEffort}`,
    ""
  ];

  if (report.nextSteps.length > 0) {
    lines.push("Next steps:");
    for (const step of report.nextSteps) {
      lines.push(`- ${step}`);
    }
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderReviewResult(parsedResult, meta) {
  if (!parsedResult.parsed && meta.failureMessage) {
    const lines = [`# Claude ${meta.reviewLabel}`, "", `Target: ${meta.targetLabel}`, "Claude run failed.", "", meta.failureMessage];
    if (parsedResult.rawOutput) {
      lines.push("", "Partial output:", "", "```text", parsedResult.rawOutput, "```");
    }
    appendWarningsSection(lines, meta.warnings);
    appendRunDetails(lines, meta);
    return `${lines.join("\n").trimEnd()}\n`;
  }

  const incompleteLines = meta.incomplete ? ["Verdict: incomplete", "", `WARNING: Do not rely on this review. ${meta.incomplete}`, ""] : [];

  if (!parsedResult.parsed) {
    const lines = [
      `# Claude ${meta.reviewLabel}`,
      "",
      `Target: ${meta.targetLabel}`,
      ...incompleteLines,
      "Claude did not return valid structured JSON.",
      "",
      `- Parse error: ${parsedResult.parseError}`
    ];

    if (parsedResult.rawOutput) {
      lines.push("", "Raw final message:", "", "```text", parsedResult.rawOutput, "```");
    }

    appendWarningsSection(lines, meta.warnings);
    appendRunDetails(lines, meta);

    return `${lines.join("\n").trimEnd()}\n`;
  }

  const validationError = validateReviewResultShape(parsedResult.parsed);
  if (validationError) {
    const lines = [
      `# Claude ${meta.reviewLabel}`,
      "",
      `Target: ${meta.targetLabel}`,
      ...incompleteLines,
      "Claude returned JSON with an unexpected review shape.",
      "",
      `- Validation error: ${validationError}`
    ];

    if (parsedResult.rawOutput) {
      lines.push("", "Raw final message:", "", "```text", parsedResult.rawOutput, "```");
    }

    appendWarningsSection(lines, meta.warnings);
    appendRunDetails(lines, meta);

    return `${lines.join("\n").trimEnd()}\n`;
  }

  const data = normalizeReviewResultData(parsedResult.parsed);
  const findings = [...data.findings].sort((left, right) => severityRank(left.severity) - severityRank(right.severity));
  const lines = [
    `# Claude ${meta.reviewLabel}`,
    "",
    `Target: ${meta.targetLabel}`,
    `Verdict: ${meta.incomplete ? `incomplete (Claude answered "${data.verdict}")` : data.verdict}`,
    ...(meta.incomplete ? ["", `WARNING: Do not rely on this verdict. ${meta.incomplete}`] : []),
    "",
    data.summary,
    ""
  ];

  if (findings.length === 0) {
    lines.push(meta.incomplete ? "No findings, but the review is incomplete." : "No material findings.");
  } else {
    lines.push("Findings:");
    for (const finding of findings) {
      const lineSuffix = formatLineRange(finding);
      lines.push(`- [${finding.severity}] ${finding.title} (${finding.file}${lineSuffix})`);
      lines.push(`  ${finding.body}`);
      if (finding.recommendation) {
        lines.push(`  Recommendation: ${finding.recommendation}`);
      }
    }
  }

  if (data.next_steps.length > 0) {
    lines.push("", "Next steps:");
    for (const step of data.next_steps) {
      lines.push(`- ${step}`);
    }
  }

  appendWarningsSection(lines, meta.warnings);
  appendRunDetails(lines, meta);

  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderStatusReport(report) {
  const lines = [
    "# Claude Status",
    ""
  ];

  if (report.running.length > 0) {
    appendActiveJobsTable(lines, report.running);
    lines.push("");
    lines.push("Live details:");
    for (const job of report.running) {
      pushJobDetails(lines, job, {
        showElapsed: true,
        showLog: true
      });
    }
    lines.push("");
  }

  if (report.latestFinished) {
    lines.push("Latest finished:");
    pushJobDetails(lines, report.latestFinished, {
      showDuration: true,
      showLog: report.latestFinished.status === "failed"
    });
    lines.push("");
  }

  if (report.recent.length > 0) {
    lines.push("Recent jobs:");
    for (const job of report.recent) {
      pushJobDetails(lines, job, {
        showDuration: true,
        showLog: job.status === "failed"
      });
    }
    lines.push("");
  } else if (report.running.length === 0 && !report.latestFinished) {
    lines.push("No jobs recorded yet.", "");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderJobStatusReport(job) {
  const lines = ["# Claude Job Status", ""];
  pushJobDetails(lines, job, {
    showElapsed: job.status === "queued" || job.status === "running",
    showDuration: job.status !== "queued" && job.status !== "running",
    showLog: true,
    showCancelHint: true,
    showResultHint: true
  });
  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderStoredJobResult(job, storedJob) {
  if (storedJob?.rendered) {
    return storedJob.rendered.endsWith("\n") ? storedJob.rendered : `${storedJob.rendered}\n`;
  }

  const lines = [`# ${job.title ?? "Claude Result"}`, "", `Job: ${job.id}`, `Status: ${job.status}`];
  if (job.summary) {
    lines.push(`Summary: ${job.summary}`);
  }
  if (job.errorMessage) {
    lines.push("", job.errorMessage);
  } else if (storedJob?.errorMessage) {
    lines.push("", storedJob.errorMessage);
  } else {
    lines.push("", "No captured result payload was stored for this job.");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderCancelReport(job) {
  const lines = [
    "# Claude Cancel",
    "",
    `Cancelled ${job.id}.`,
    ""
  ];

  if (job.title) {
    lines.push(`- Title: ${job.title}`);
  }
  if (job.summary) {
    lines.push(`- Summary: ${job.summary}`);
  }
  lines.push("- Check `/claude-status` for the updated queue.");

  return `${lines.join("\n").trimEnd()}\n`;
}
