import { existsSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { forEachChild, parse as parseShell } from "unbash";
import { isAlias, isMap, isScalar, isSeq, LineCounter, parseDocument } from "yaml";
import { z } from "zod";

/** @import { SyntaxNode } from "unbash" */
/** @import { Document, Scalar } from "yaml" */

const MAX_HEREDOC_LINES = 15;
const PINNED_STANDARDS = [
  {
    slug: "agent-baseline",
    version: "v1.9",
    url: "https://fitchhub.com/standards/agent-baseline/v1.9.md",
  },
  {
    slug: "oxlint-oxfmt",
    version: "v6.5",
    url: "https://fitchhub.com/standards/oxlint-oxfmt/v6.5.md",
  },
];
const SHA_PIN_RE = /^[0-9a-f]{40}$/u;
const IMAGE_PIN_RE = /@sha256:[0-9a-f]{64}$/u;
const SHARED_AUTOMATION_REPOSITORY = "fitchmultz/.github";
const WORKFLOW_DIRECTORY = "/.github/workflows/";
const RESOLVE_HOSTS_WORKFLOW = "resolve-hosts.yml";
const AUTOMATION_OUTPUT_RE =
  /^\$\{\{\s*needs\.([A-Za-z_][A-Za-z0-9_-]*)\.outputs\.automation-ref\s*\}\}$/u;
const AUTOMATION_INPUT_RE = /^\$\{\{\s*inputs\.automation-ref\s*\}\}$/u;
const WORKFLOW_EXPRESSION_RE = /\$\{\{.*?\}\}/gsu;

const standardsRecordSchema = z.object({
  standards: z.array(
    z.object({
      slug: z.string(),
      version: z.string(),
      url: z.string(),
    }),
  ),
});

/**
 * @param {string} root
 */
export function verifyStandardsRecord(root) {
  const recordPath = join(root, ".fitchhub/standards-record.json");
  if (!existsSync(recordPath)) {
    throw new Error("Missing .fitchhub/standards-record.json");
  }
  const record = standardsRecordSchema.parse(JSON.parse(readFileSync(recordPath, "utf8")));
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

/** @param {Map<string, string>} pins @param {string} sha @param {string} location */
function recordAutomationPin(pins, sha, location) {
  if (!pins.has(sha)) {
    pins.set(sha, location);
  }
}

/**
 * @param {string} location
 * @param {string} target
 * @param {Map<string, string>} automationPins
 */
function verifyActionPin(location, target, automationPins) {
  if (target.startsWith("docker://")) {
    verifyImagePin(location, target);
    return;
  }
  if (target.startsWith("./")) {
    return;
  }
  const separator = target.lastIndexOf("@");
  const sha = target.slice(separator + 1);
  if (separator === -1 || !SHA_PIN_RE.test(sha)) {
    throw new Error(
      `Workflow ${location} must pin external action or reusable workflow to a 40-character commit SHA: ${target}`,
    );
  }
  if (target.toLowerCase().startsWith(`${SHARED_AUTOMATION_REPOSITORY}/`)) {
    recordAutomationPin(automationPins, sha, location);
  }
}

/** @param {string} target */
function pinnedSharedWorkflow(target) {
  const repoLength = SHARED_AUTOMATION_REPOSITORY.length;
  const path = target.slice(repoLength);
  const separator = path.lastIndexOf("@");
  if (
    target.slice(0, repoLength).toLowerCase() !== SHARED_AUTOMATION_REPOSITORY ||
    !path.startsWith(WORKFLOW_DIRECTORY) ||
    separator <= WORKFLOW_DIRECTORY.length ||
    !SHA_PIN_RE.test(path.slice(separator + 1))
  ) {
    return;
  }
  return path.slice(WORKFLOW_DIRECTORY.length, separator);
}

/** @param {unknown} node @returns {node is Scalar<string>} */
function isStringScalar(node) {
  return isScalar(node) && typeof node.value === "string";
}

// actionlint 1.7.12 cannot parse queue. Only the top-level version queue is intentional.
/** @param {Document.Parsed} document */
function verifyVersionQueue(document) {
  if (
    document.getIn(["concurrency", "queue"]) !== "max" ||
    document.getIn(["concurrency", "cancel-in-progress"]) !== "false"
  ) {
    throw new Error("npm version requires queue: max and cancel-in-progress: false");
  }
  const jobs = document.get("jobs", true);
  if (isMap(jobs)) {
    for (const { value } of jobs.items) {
      const job = isAlias(value) ? value.resolve(document) : value;
      if (isMap(job) && job.hasIn(["concurrency", "queue"])) {
        throw new Error("npm version only supports the top-level concurrency queue");
      }
    }
  }
}

/**
 * @param {string} file
 * @param {string} content
 * @param {Map<string, string>} automationPins
 */
function verifyWorkflow(file, content, automationPins) {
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
  /** @param {unknown} node @param {string} name */
  const getInput = (node, name) => {
    if (!isMap(node)) {
      return;
    }
    const input = node.items.findLast(({ key }) => {
      const inputKey = dereference(key);
      return isStringScalar(inputKey) && inputKey.value.toLowerCase() === name;
    });
    return dereference(input?.value);
  };
  /** @param {Scalar<string>} node */
  const lineOf = (node) => lineCounter.linePos(node.range?.[0] ?? 0).line;
  const jobs = get(document.contents, "jobs");

  const triggers = get(document.contents, "on");
  const automationInput = getInput(get(get(triggers, "workflow_call"), "inputs"), "automation-ref");
  const hasRequiredAutomationInput = () => {
    const required = get(automationInput, "required");
    return (
      isMap(triggers) &&
      triggers.items.length === 1 &&
      isMap(automationInput) &&
      !automationInput.has("default") &&
      isStringScalar(required) &&
      required.value === "true"
    );
  };
  /**
   * @param {unknown} node
   * @param {Scalar<string>} uses
   * @param {string} subject
   * @param {boolean} allowInput
   */
  const verifyAutomationRef = (node, uses, subject, allowInput) => {
    const ref = isStringScalar(node) ? node : undefined;
    const value = ref?.value ?? "";
    const location = `${file}:${String(lineOf(ref ?? uses))}`;
    if (SHA_PIN_RE.test(value)) {
      recordAutomationPin(automationPins, value, location);
      return;
    }
    const expression = value.trim();
    const producer = AUTOMATION_OUTPUT_RE.exec(expression)?.[1];
    const producerUses = producer === undefined ? undefined : get(get(jobs, producer), "uses");
    const workflow = isStringScalar(producerUses)
      ? pinnedSharedWorkflow(producerUses.value)
      : undefined;
    if (
      workflow === RESOLVE_HOSTS_WORKFLOW ||
      workflow === "npm-release-plan.yml" ||
      (allowInput && AUTOMATION_INPUT_RE.test(expression))
    ) {
      return;
    }
    throw new Error(
      `Workflow ${location} ${subject} requires a full commit SHA or a resolved automation ref`,
    );
  };
  /** @param {unknown} node */
  const verifyUses = (node) => {
    const uses = get(node, "uses");
    if (!isStringScalar(uses)) {
      return;
    }
    verifyActionPin(`${file}:${String(lineOf(uses))}`, uses.value, automationPins);
    return uses;
  };
  /** @param {unknown} job */
  const verifyCall = (job) => {
    const uses = verifyUses(job);
    const ref = getInput(get(job, "with"), "automation-ref");
    if (uses === undefined || ref === undefined) {
      return;
    }
    const workflow = pinnedSharedWorkflow(uses.value);
    if (
      workflow === RESOLVE_HOSTS_WORKFLOW &&
      isStringScalar(ref) &&
      AUTOMATION_INPUT_RE.test(ref.value.trim())
    ) {
      // The resolver compares a nonempty expectation with its own workflow SHA before checkout.
      const fallback = get(automationInput, "default");
      if (isStringScalar(fallback) && fallback.value !== "") {
        verifyAutomationRef(fallback, uses, "automation-ref default", false);
      }
      return;
    }
    if (workflow !== undefined || uses.value.startsWith(`.${WORKFLOW_DIRECTORY}`)) {
      verifyAutomationRef(ref, uses, "with.automation-ref", false);
    }
  };
  /** @param {unknown} step */
  const verifyCheckout = (step) => {
    const uses = verifyUses(step);
    if (uses === undefined || !uses.value.toLowerCase().startsWith("actions/checkout@")) {
      return;
    }
    const inputs = get(step, "with");
    const repository = getInput(inputs, "repository");
    if (
      !isStringScalar(repository) ||
      repository.value.trim().toLowerCase() !== SHARED_AUTOMATION_REPOSITORY
    ) {
      return;
    }
    verifyAutomationRef(
      getInput(inputs, "ref"),
      uses,
      "shared automation checkout",
      hasRequiredAutomationInput(),
    );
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

  if (file === ".github/workflows/npm-version.yml") {
    verifyVersionQueue(document);
  }

  if (!isMap(jobs)) {
    return;
  }
  for (const { value } of jobs.items) {
    const job = dereference(value);
    verifyCall(job);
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
      verifyCheckout(step);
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
  /** @type {Map<string, string>} */
  const automationPins = new Map();
  for (const file of files) {
    if (/^\.github\/workflows\/[^/]+\.ya?ml$/u.test(file)) {
      const content = readFileSync(join(root, file), "utf8");
      verifyWorkflow(file, content, automationPins);
    } else if (file.endsWith(".sh")) {
      const source = readFileSync(join(root, file), "utf8").replaceAll("\r\n", "\n");
      verifyHeredocLengths(
        source,
        (offset) => `${file}:${String(1 + precedingLines(source, offset))}`,
      );
    }
  }
  if (automationPins.size > 1) {
    const pins = [...automationPins].map(([sha, location]) => `${location} @${sha}`).join(", ");
    throw new Error(`Shared automation workflow calls must use the same commit SHA: ${pins}`);
  }
}
