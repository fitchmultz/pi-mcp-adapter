import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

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
// Look ahead for the delimiter so a candidate inside a quote cannot swallow quote tokens.
const SHELL_TOKEN_RE =
  /(?<!<)<<(?=(-)?\s*(?:'([^']+)'|"([^"]+)"|\\([A-Za-z_][A-Za-z0-9_.-]*)|([A-Za-z_][A-Za-z0-9_.-]*))(?=$|[\s;|&()<>]))|\\|['"]|(?<![^\s;|&()<>])#|\$?\(\(|[()]/gu;
const SHA_PIN_RE = /@[0-9a-f]{40}$/u;
const IMAGE_PIN_RE = /@sha256:[0-9a-f]{64}$/u;
const FIRST_PARTY_MAIN_RE = /^fitchmultz\/\.github\/\.github\/workflows\/[^/\s]+\.ya?ml@main$/u;
const WORKFLOW_ENTRY_RE = /^\s*(?:-\s*)?(["']?)(uses|container|services|image)\1\s*:\s*(.*)$/u;
const WORKFLOW_RUN_BLOCK_RE = /^( *(?:-\s+)?)(?:run|'run'|"run")\s*:\s*[|>][-+1-9]*\s*(?:#.*)?$/u;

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
 * @param {string} candidate
 * @param {string} delimiter
 * @param {boolean} isYaml
 * @param {boolean} stripTabs
 * @returns {boolean}
 */
function isHeredocClosed(candidate, delimiter, isYaml, stripTabs) {
  if (isYaml) {
    return candidate.trim() === delimiter;
  }
  if (stripTabs) {
    return candidate.replace(/^\t+/u, "") === delimiter;
  }
  return candidate === delimiter;
}

/**
 * @typedef {{ quote: string | undefined, arithmeticDepth: number }} ShellContext
 */

/** @param {ShellContext} context @param {string} token */
function isQuotedToken(context, token) {
  if (context.quote !== undefined) {
    if (context.quote === token) {
      context.quote = undefined;
    }
    return true;
  }
  if (token === "'" || token === '"') {
    context.quote = token;
    return true;
  }
  return false;
}

/** @param {ShellContext} context @param {string} token */
function isArithmeticToken(context, token) {
  if (token === "$((" || token === "((") {
    context.arithmeticDepth += 2;
    return true;
  }
  if (context.arithmeticDepth === 0) {
    return false;
  }
  if (token === "(") {
    context.arithmeticDepth += 1;
  } else if (token === ")") {
    context.arithmeticDepth -= 1;
  }
  return true;
}

/** @param {string} line @param {ShellContext} context */
function* heredocOpeners(line, context) {
  let skipUntil = 0;
  for (const match of line.matchAll(SHELL_TOKEN_RE)) {
    const [token, stripTabs, singleQuoted, doubleQuoted, escaped, bare] = match;
    if (match.index < skipUntil) {
      continue;
    }
    if (token === "\\" && context.quote !== "'") {
      skipUntil = match.index + 2;
      continue;
    }
    if (isQuotedToken(context, token) || isArithmeticToken(context, token)) {
      continue;
    }
    if (token === "#") {
      break;
    }
    const delimiter = singleQuoted ?? doubleQuoted ?? escaped ?? bare;
    if (delimiter !== undefined) {
      yield { delimiter, stripTabs: stripTabs === "-" };
    }
  }
}

/**
 * @param {string} file
 * @param {readonly string[]} lines
 * @param {number} lineOffset
 * @param {boolean} isYaml
 */
function verifyHeredocLengths(file, lines, lineOffset, isYaml) {
  /** @type {ShellContext} */
  const context = { quote: undefined, arithmeticDepth: 0 };
  for (let i = 0; i < lines.length; i += 1) {
    let end = i;
    for (const { delimiter, stripTabs } of heredocOpeners(lines[i] ?? "", context)) {
      const start = end + 1;
      end = start;
      while (
        end < lines.length &&
        !isHeredocClosed(lines[end] ?? "", delimiter, isYaml, stripTabs)
      ) {
        end += 1;
      }
      const bodyLines = end - start;
      if (bodyLines > MAX_HEREDOC_LINES) {
        throw new Error(
          `Inline shell heredoc in ${file}:${String(lineOffset + i + 1)} has ${String(bodyLines)} lines (limit ${String(MAX_HEREDOC_LINES)})`,
        );
      }
    }
    i = end;
  }
}

/** @param {string} line */
function indentation(line) {
  return line.length - line.trimStart().length;
}

/** @param {string} file @param {readonly string[]} lines */
function verifyWorkflowHeredocs(file, lines) {
  for (let i = 0; i < lines.length; i += 1) {
    const block = WORKFLOW_RUN_BLOCK_RE.exec(lines[i] ?? "")?.[1];
    if (block === undefined) {
      continue;
    }
    let end = i + 1;
    for (const line of lines.slice(end)) {
      if (line.trim() !== "" && indentation(line) <= block.length) {
        break;
      }
      end += 1;
    }
    verifyHeredocLengths(file, lines.slice(i + 1, end), i + 1, true);
    i = end - 1;
  }
}

/** @param {string} line */
function isBlankOrComment(line) {
  return /^\s*(?:#|$)/u.test(line);
}

/** @param {readonly string[]} lines @param {number} index @param {string} inline */
function workflowTarget(lines, index, inline) {
  const value = isBlankOrComment(inline)
    ? (lines.slice(index + 1).find((line) => !isBlankOrComment(line)) ?? "").trimStart()
    : inline;
  const match = /^(?:'([^']*)'|"([^"]*)"|([^\s#]+))/u.exec(value);
  return match?.[1] ?? match?.[2] ?? match?.[3] ?? "";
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
 * @param {readonly { id: string; scope: string }[]} waivers
 */
function canUseFirstPartyMain(file, content, waivers) {
  const hasSecretsOrOidc =
    /^\s*(?:secrets|'secrets'|"secrets")\s*:/mu.test(content) ||
    /^\s*(?:id-token|'id-token'|"id-token")\s*:\s*["']?write\b/mu.test(content) ||
    /\$\{\{\s*secrets\./u.test(content);
  return (
    !hasSecretsOrOidc ||
    waivers.some(
      (waiver) => scopeCoversFile(waiver.scope, file) && waiver.id === "fitchhub-workflow-main-ref",
    )
  );
}

/** @param {string} file @param {readonly string[]} lines @param {boolean} canUseMain */
function verifyWorkflowUsesPins(file, lines, canUseMain) {
  let imageScopeIndent = -1;
  for (const [index, line] of lines.entries()) {
    if (isBlankOrComment(line)) {
      continue;
    }
    const indent = indentation(line);
    if (indent <= imageScopeIndent) {
      imageScopeIndent = -1;
    }
    const [, , key, inline = ""] = WORKFLOW_ENTRY_RE.exec(line) ?? [];
    const location = `${file}:${String(index + 1)}`;
    if (key === "uses") {
      verifyActionPin(location, workflowTarget(lines, index, inline), canUseMain);
    } else if (key === "image" && imageScopeIndent !== -1) {
      verifyImagePin(location, workflowTarget(lines, index, inline));
    } else if (key === "container" || key === "services") {
      imageScopeIndent = indent;
      if (key === "container" && !isBlankOrComment(inline)) {
        verifyImagePin(location, workflowTarget(lines, index, inline));
      }
    }
  }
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
      const lines = content.split(/\r?\n/u);
      verifyWorkflowUsesPins(file, lines, canUseFirstPartyMain(file, content, waivers));
      verifyWorkflowHeredocs(file, lines);
    } else if (file.endsWith(".sh")) {
      verifyHeredocLengths(file, readFileSync(join(root, file), "utf8").split(/\r?\n/u), 0, false);
    }
  }
}
