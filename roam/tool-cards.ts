import type { JsonObject, MessageData } from "@earendil-works/pi-roam/v1";
import type {
  CardCall,
  Label,
  ToolCall,
  ToolCard,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { messages } from "./messages.ts";

function field(args: JsonObject, key: string): string | undefined {
  const raw = args[key];
  if (typeof raw !== "string") {
    return undefined;
  }
  const value = raw.trim().replace(/\s+/gu, " ");
  if (value === "" || value === "undefined" || value.startsWith("{") || value.startsWith("[")) {
    return undefined;
  }
  return value;
}

function subject(server: string | undefined, name: string | undefined): string | undefined {
  if (name === undefined) {
    return server;
  }
  if (name.startsWith("mcp__")) {
    return name.slice(5).replace("__", "/");
  }
  if (server === undefined || name.startsWith(`${server}/`)) {
    return name;
  }
  return `${server}/${name}`;
}

const labels = {
  status: ["read", "checked", "checking", "checkServers"],
  search: ["search", "searched", "searching", "searchTools"],
  list: ["read", "listedTools", "listingTools", "listTools"],
  instructions: ["read", "readInstructions", "readingInstructions", "readInstructions"],
  "ui-messages": ["read", "readUiMessages", "readingUiMessages", "readUiMessages"],
  describe: ["read", "described", "describing", "describeTool"],
  call: ["tool", "called", "calling", "callTool"],
  "read-result": ["read", "readResult", "readingResult", "readResult"],
  "list-resources": ["read", "listedResources", "listingResources", "listResources"],
  "read-resource": ["read", "readResource", "readingResource", "readResource"],
  "list-templates": ["read", "listedTemplates", "listingTemplates", "listTemplates"],
  "list-prompts": ["read", "listedPrompts", "listingPrompts", "listPrompts"],
  "get-prompt": ["read", "gotPrompt", "gettingPrompt", "gotPrompt"],
  connect: ["command", "connectedServer", "connectingServer", "connectServer"],
  "auth-start": ["tool", "startedSignIn", "signingInServer", "startSignIn"],
  "auth-complete": ["tool", "signedIn", "signingInServer", "signInServer"],
} as const;

type Action = keyof typeof labels;

function actionOf(name: string, args: JsonObject): Action {
  const key = name === "mcp" ? (field(args, "action") ?? "call") : name;
  switch (key) {
    case "mcp_list_resources":
      return "list-resources";
    case "mcp_list_resource_templates":
      return "list-templates";
    case "mcp_read_resource":
      return "read-resource";
    case "reconnect":
      return "connect";
    case "resources":
      return "list-resources";
    case "prompts":
      return "list-prompts";
    default:
      return Object.keys(labels).find((action): action is Action => key === action) ?? "call";
  }
}

function baseName(ref: string | undefined): string | undefined {
  if (ref === undefined) {
    return undefined;
  }
  const parts = ref.replace(/[\\/]+$/u, "").split(/[\\/]/u);
  const part = parts.at(-1);
  return part !== undefined && part !== "" ? part : ref;
}

function completedWithoutBrowser(call: ToolCall): boolean {
  const details = call.details;
  if (typeof details !== "object" || details === null || Array.isArray(details)) {
    return false;
  }
  const record: Record<string, unknown> = { ...details };
  return (
    record["mode"] === "auth-start" &&
    (record["authorizationUrl"] === "" || record["authenticated"] === true)
  );
}

function objectOf(action: Action, args: JsonObject): string | undefined {
  const server = field(args, "server");
  switch (action) {
    case "status":
    case "ui-messages":
      return undefined;
    case "search":
      return field(args, "query");
    case "describe":
    case "call":
      return subject(server, field(args, "tool"));
    case "read-result":
      return baseName(field(args, "ref"));
    case "read-resource":
      return field(args, "uri") ?? server;
    case "get-prompt":
      return subject(server, field(args, "prompt"));
    case "list":
    case "instructions":
    case "list-templates":
    case "list-prompts":
    case "list-resources":
    case "connect":
    case "auth-start":
    case "auth-complete":
      return server;
  }
}

function line(call: CardCall, running: boolean): Label {
  const args = call.args.kind === "object" ? call.args.value : {};
  const action = actionOf(call.name, args);
  const present =
    running || call.status === "parked" || call.status === "pending" || call.status === "running";
  const neutral =
    call.status === "error" || call.status === "interrupted" || call.status === "cancelled";
  const [kind, pastKey, presentKey, neutralKey] = labels[action];
  let verb: MessageData;
  if (present) {
    verb = messages.message(presentKey);
  } else if (neutral) {
    verb = messages.message(neutralKey);
  } else {
    verb = messages.message(pastKey);
  }
  const object = objectOf(action, args);
  return object === undefined ? { kind, verb } : { kind, verb, object };
}

function failure(call: ToolCall): MessageData | undefined {
  if (call.status !== "error") {
    return undefined;
  }
  const action = actionOf(call.name, call.args.kind === "object" ? call.args.value : {});
  switch (action) {
    case "connect":
      return messages.message("failed");
    case "auth-start":
    case "auth-complete":
      return messages.message("signInFailed");
    case "search":
      return messages.message("searchFailed");
    case "list":
      return messages.message("listToolsFailed");
    case "instructions":
      return messages.message("readInstructionsFailed");
    case "ui-messages":
      return messages.message("readUiMessagesFailed");
    case "read-result":
      return messages.message("readResultFailed");
    case "read-resource":
      return messages.message("readFailed");
    case "call":
    case "describe":
    case "get-prompt":
    case "list-prompts":
    case "list-resources":
    case "list-templates":
    case "status":
      return messages.message("callFailed");
  }
}

function description(call: ToolCall): MessageData | string | undefined {
  if (call.status === "cancelled") {
    return messages.message("cancelled");
  }
  if (call.status === "error" || call.status === "interrupted") {
    return undefined;
  }
  if (completedWithoutBrowser(call)) {
    return messages.message("signedIn");
  }
  const details = call.details;
  if (typeof details === "object" && details !== null && !Array.isArray(details)) {
    if (
      details["mode"] === "status" &&
      typeof details["connectedCount"] === "number" &&
      typeof details["totalTools"] === "number"
    ) {
      return messages.message("summary", details["connectedCount"], details["totalTools"]);
    }
    if (details["mode"] === "search" && typeof details["count"] === "number") {
      return messages.message("tools", details["count"]);
    }
    if (typeof details["toolCount"] === "number") {
      return messages.message("tools", details["toolCount"]);
    }
  }
  const args = call.args.kind === "object" ? call.args.value : {};
  return field(args, "server");
}

function card(summary: "calls" | "resourceLists" | "templateLists" | "resourcesRead"): ToolCard {
  return {
    describe: (call) => line(call, false),
    running: (call) => line(call, true),
    description,
    failure,
    summary: (count, place) => ({ message: messages.message(summary, count, place), count }),
    outputLanguage: ({ output }) => (/^\s*[[{]/u.test(output) ? "json" : undefined),
  };
}

export const toolCards = {
  mcp: card("calls"),
  mcp_list_resources: card("resourceLists"),
  mcp_list_resource_templates: card("templateLists"),
  mcp_read_resource: card("resourcesRead"),
};
