import { existsSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { forEachChild, parse as parseShell } from "unbash";
import { isAlias, isMap, isScalar, isSeq, LineCounter, parseDocument, visit } from "yaml";
import { z } from "zod";

/** @import { SyntaxNode } from "unbash" */
/** @import { Document, Scalar } from "yaml" */

const MAX_HEREDOC_LINES = 15;
const PINNED_STANDARDS = [
  {
    slug: "agent-baseline",
    version: "v1.8",
    url: "https://fitchhub.com/standards/agent-baseline/v1.8.md",
  },
  {
    slug: "oxlint-oxfmt",
    version: "v6.4",
    url: "https://fitchhub.com/standards/oxlint-oxfmt/v6.4.md",
  },
];
const SHA_PIN_RE = /@[0-9a-f]{40}$/u;
const IMAGE_PIN_RE = /@sha256:[0-9a-f]{64}$/u;
const FIRST_PARTY_MAIN_RE = /^fitchmultz\/\.github\/\.github\/workflows\/[^/\s]+\.ya?ml@main$/u;
const WORKFLOW_EXPRESSION_RE = /\$\{\{.*?\}\}/gsu;

const standardsRecordSchema = z.object({
  standards: z.array(
    z.object({
      slug: z.string(),
      version: z.string(),
      url: z.string(),
    }),
  ),
  waivers: z.array(
    z.object({
      id: z.string(),
      rule: z.string(),
      scope: z.string(),
    }),
  ),
});

/**
 * @param {string} root
 */
export function readStandardsRecord(root) {
  const recordPath = join(root, ".fitchhub/standards-record.json");
  if (!existsSync(recordPath)) {
    throw new Error("Missing .fitchhub/standards-record.json");
  }
  return standardsRecordSchema.parse(JSON.parse(readFileSync(recordPath, "utf8")));
}

/**
 * @param {string} root
 */
export function verifyStandardsRecord(root) {
  const record = readStandardsRecord(root);
  for (const expected of PINNED_STANDARDS) {
    const actual = record.standards.find((entry) => entry.slug === expected.slug);
    if (
      actual === undefined ||
      actual.version !== expected.version ||
      actual.url !== expected.url
    ) {
      throw new Error(
        `Standards record must pin ${expected.slug} ${expected.version} (${expected.url})`,
      );
    }
  }
  for (const script of ["scripts/check-size.sh", "scripts/check-waivers.mjs"]) {
    if (!existsSync(join(root, script))) {
      throw new Error(`Missing required standards enforcement script: ${script}`);
    }
  }
}

/**
 * @param {string} scope
 * @param {string} file
 * @returns {boolean}
 */
function scopeCoversFile(scope, file) {
  if (scope === ".") {
    return true;
  }
  const normalized = scope.replace(/\/+$/u, "");
  return file === normalized || file.startsWith(`${normalized}/`);
}

/**
 * @param {string} source
 * @param {(position: number) => string} location
 */
function verifyHeredocLengths(source, location) {
  const script = parseShell(source);
  const failure = script.errors?.[0];
  if (failure !== undefined) {
    throw new Error(`Shell parse error in ${location(failure.pos)}: ${failure.message}`);
  }

  /** @param {SyntaxNode} node @param {(position: number) => string} locate */
  function check(node, locate) {
    if (node.type === "HereDoc") {
      const lines = node.body.text.replace(/\n$/u, "").split("\n");
      if (lines.length > MAX_HEREDOC_LINES) {
        throw new Error(
          `Inline shell heredoc in ${locate(node.pos)} has ${String(lines.length)} lines (limit ${String(MAX_HEREDOC_LINES)})`,
        );
      }
    }
    // Escaped backticks can give a nested script its own decoded source offsets.
    const locateChild =
      node.type === "Script" && node.source !== undefined ? () => locate(node.pos) : locate;
    forEachChild(node, (child) => check(child, locateChild));
  }
  check(script, location);
}

/** @param {string} source @param {number} offset */
function precedingLines(source, offset) {
  return source.slice(0, offset).split("\n").length - 1;
}

/** @param {string} location @param {string} target */
function verifyImagePin(location, target) {
  if (!IMAGE_PIN_RE.test(target)) {
    throw new Error(`Workflow ${location} must pin container image to a SHA-256 digest: ${target}`);
  }
}

/** @param {string} location @param {string} target @param {boolean} canUseMain */
function verifyActionPin(location, target, canUseMain) {
  if (target.startsWith("docker://")) {
    verifyImagePin(location, target);
  } else if (!target.startsWith("./") && !SHA_PIN_RE.test(target)) {
    if (!target.startsWith("fitchmultz/.github/")) {
      throw new Error(
        `Workflow ${location} must pin external action to a 40-character commit SHA: ${target}`,
      );
    }
    if (!FIRST_PARTY_MAIN_RE.test(target)) {
      throw new Error(
        `Workflow ${location} must pin first-party ref to a 40-character commit SHA or use a reusable workflow at @main: ${target}`,
      );
    }
    if (!canUseMain) {
      throw new Error(
        `Workflow ${location} uses unpinned first-party ref without a standing waiver: ${target}`,
      );
    }
  }
}

/**
 * @param {string} file
 * @param {string} content
 * @param {Document.Parsed} document
 * @param {readonly { id: string; scope: string }[]} waivers
 */
function canUseFirstPartyMain(file, content, document, waivers) {
  let hasSecretsOrOidc = /\$\{\{\s*secrets\./u.test(content);
  visit(document, {
    Pair(_key, { key, value }) {
      if (hasSecretsOrOidc || !isScalar(key)) {
        return;
      }
      if (key.value === "secrets") {
        hasSecretsOrOidc = true;
      } else if (key.value === "id-token") {
        const permission = isAlias(value) ? value.resolve(document) : value;
        hasSecretsOrOidc ||= isStringScalar(permission) && permission.value === "write";
      }
    },
  });
  return (
    !hasSecretsOrOidc ||
    waivers.some(
      (waiver) => scopeCoversFile(waiver.scope, file) && waiver.id === "fitchhub-workflow-main-ref",
    )
  );
}

/** @param {unknown} node @returns {node is Scalar<string>} */
function isStringScalar(node) {
  return isScalar(node) && typeof node.value === "string";
}

/**
 * @param {string} file
 * @param {string} content
 * @param {readonly { id: string; scope: string }[]} waivers
 */
function verifyWorkflow(file, content, waivers) {
  const lineCounter = new LineCounter();
  // Workflow command and image fields are text, including plain scalars such as `container: 123`.
  const document = parseDocument(content, { schema: "failsafe", lineCounter, prettyErrors: false });
  const error = document.errors[0];
  if (error !== undefined) {
    throw new Error(
      `Workflow ${file}:${String(lineCounter.linePos(error.pos[0]).line)}: ${error.message}`,
    );
  }

  /** @param {unknown} node */
  const dereference = (node) => (isAlias(node) ? node.resolve(document) : node);
  /** @param {unknown} node @param {string} key */
  const get = (node, key) => (isMap(node) ? dereference(node.get(key, true)) : undefined);
  /** @param {Scalar<string>} node */
  const lineOf = (node) => lineCounter.linePos(node.range?.[0] ?? 0).line;

  const canUseMain = canUseFirstPartyMain(file, content, document, waivers);
  /** @param {unknown} node */
  const verifyUses = (node) => {
    const uses = get(node, "uses");
    if (isStringScalar(uses)) {
      verifyActionPin(`${file}:${String(lineOf(uses))}`, uses.value, canUseMain);
    }
  };
  /** @param {unknown} node */
  const verifyImage = (node) => {
    if (isStringScalar(node)) {
      verifyImagePin(`${file}:${String(lineOf(node))}`, node.value);
    }
  };
  /** @param {unknown} node */
  const defaultShell = (node) => get(get(get(node, "defaults"), "run"), "shell");
  const workflowShell = defaultShell(document.contents);

  const jobs = get(document.contents, "jobs");
  if (!isMap(jobs)) {
    return;
  }
  for (const { value } of jobs.items) {
    const job = dereference(value);
    verifyUses(job);
    const container = get(job, "container");
    verifyImage(isMap(container) ? get(container, "image") : container);
    const services = get(job, "services");
    if (isMap(services)) {
      for (const service of services.items) {
        verifyImage(get(dereference(service.value), "image"));
      }
    }
    const steps = get(job, "steps");
    if (!isSeq(steps)) {
      continue;
    }
    const jobShell = defaultShell(job) ?? workflowShell;
    for (const item of steps.items) {
      const step = dereference(item);
      verifyUses(step);
      const run = get(step, "run");
      const shell = get(step, "shell") ?? jobShell;
      if (!isStringScalar(run) || !isBashShell(shell)) {
        continue;
      }
      // Actions expands expressions before invoking the shell. Keep source lines intact.
      const source = run.value.replaceAll(WORKFLOW_EXPRESSION_RE, (match) =>
        match.replaceAll(/[^\r\n]/gu, "_"),
      );
      const line = lineOf(run);
      verifyHeredocLengths(
        source,
        (offset) =>
          `${file}:${String(run.type === "BLOCK_LITERAL" ? line + 1 + precedingLines(source, offset) : line)}`,
      );
    }
  }
}

/** @param {unknown} shell */
function isBashShell(shell) {
  if (!isStringScalar(shell) || shell.value.includes("${{")) {
    return true;
  }
  const [command = "", ...args] = shell.value.trim().split(/\s+/u);
  /** @param {string} word */
  const isBashCommand = (word) => ["bash", "sh"].includes(posix.basename(word));
  return isBashCommand(command) || (posix.basename(command) === "env" && args.some(isBashCommand));
}

/**
 * @param {string} root
 * @param {readonly string[]} files
 */
export function verifyWorkflowPinsAndHeredocs(root, files) {
  const { waivers } = readStandardsRecord(root);
  for (const file of files) {
    if (/^\.github\/workflows\/[^/]+\.ya?ml$/u.test(file)) {
      const content = readFileSync(join(root, file), "utf8");
      verifyWorkflow(file, content, waivers);
    } else if (file.endsWith(".sh")) {
      const source = readFileSync(join(root, file), "utf8").replaceAll("\r\n", "\n");
      verifyHeredocLengths(
        source,
        (offset) => `${file}:${String(1 + precedingLines(source, offset))}`,
      );
    }
  }
}
