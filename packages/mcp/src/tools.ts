import { OPERATIONS, type KeyScope, type OperationId, type OperationSpec } from "@daymaker/sdk";

export interface ToolInputSchema {
  readonly type: "object";
  readonly properties: { readonly [name: string]: unknown };
  readonly required?: readonly string[];
  readonly additionalProperties: false;
}

export interface DaymakerTool {
  name: string;
  operationId: OperationId;
  title: string;
  description: string;
  inputSchema: ToolInputSchema;
  annotations: {
    title: string;
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: boolean;
  };
  /**
   * Set on a tool listed under the hosted server's name for two operations (`save_campaign`): the operation an
   * input calls, and the fields it must have. Without it the tool calls `operationId`.
   */
  route?: (args: Record<string, unknown>) => { operationId: OperationId; required: readonly string[] };
}

export const SCOPES: readonly KeyScope[] = ["read", "work", "send"];
const MAX_DESCRIPTION = 1800;

/** `sendGiftLinks` -> `send_gift_links`: one tool per API operation, named after the SDK method. */
export function toolName(operationId: string): string {
  return operationId.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
}

/** An act the API itself guards with a required Idempotency-Key: it reaches people or money and cannot be taken back. */
const isSend = (op: OperationSpec) => op.idempotency === "required";
/** A send that was priced first: it takes the quote's revision or its total. */
const isPriced = (op: OperationSpec) => op.bodyFields.includes("quote_revision") || op.bodyFields.includes("total_usd");

/**
 * What a tool that sends asks for in place of the SDK's "generated when left
 * out". A tool call can outlast the client's patience (an MCP client stops
 * waiting after about a minute; a send to many people takes longer), and a
 * generated key would then be lost with the answer. A key the model made up
 * before the call is still in its hands, so calling again cannot send twice.
 */
const SEND_KEY_DESCRIPTION =
  "Required. Make up a unique string before the call (a UUID is fine) and keep it. It is sent as the Idempotency-Key header. If no answer comes back, or the answer is idempotency_in_flight, call again with the same arguments and this same key: Daymaker gives the first answer back instead of sending twice. Use a new key only for a new send.";

function inputSchemaFor(op: OperationSpec): ToolInputSchema {
  if (!isSend(op)) return op.inputSchema;
  return {
    ...op.inputSchema,
    properties: {
      ...op.inputSchema.properties,
      idempotency_key: { type: "string", minLength: 1, maxLength: 255, description: SEND_KEY_DESCRIPTION },
    },
    required: [...new Set([...(op.inputSchema.required ?? []), "idempotency_key"])],
  };
}

function describe(op: OperationSpec): string {
  const lines = [op.summary.trim(), "", `${op.method} /api/v2${op.path} (scope: ${op.scope}).`];
  if (isSend(op) && isPriced(op)) {
    lines.push(
      "SENDS in the person's name: it reaches people or makes a payment page, and cannot be taken back. Run its price check first, show the person who gets what and the price, and get a yes.",
    );
  } else if (isSend(op)) {
    lines.push(
      "ACTS in public in the person's name and cannot be taken back. There is no price check: show the person the exact words and where they go, and get a yes first.",
    );
  }
  if (op.credits) {
    lines.push("Can use credits. Say what it costs, get a yes, and pass max_credits: the most the person agreed to spend.");
  }
  if (isSend(op)) {
    lines.push("Needs idempotency_key: make one up before the call, and send the same one again if no answer comes back.");
  } else if (op.idempotency !== "none") {
    lines.push(
      "An Idempotency-Key is generated when you leave idempotency_key out and comes back with the answer. If no answer comes back, pass a key of your own next time and repeat it.",
    );
  }
  // The contract ends each description with its scope, which the line above already says.
  const desc = op.description.replace(/\s*Scope: `\w+`\.\s*$/, "").trim();
  const text = lines.join("\n") + (desc && desc !== op.summary.trim() ? `\n\n${desc}` : "");
  return clip(text);
}

export interface ToolFilter {
  /** Only the tools that change nothing: reads and price checks (the `read` scope). */
  readOnly?: boolean;
  /** Only the tools these scopes reach, e.g. the scopes your key holds. */
  scopes?: readonly KeyScope[];
}

function toolFor(op: OperationSpec): DaymakerTool {
  return {
    name: toolName(op.operationId),
    operationId: op.operationId as OperationId,
    title: op.summary || op.operationId,
    description: describe(op),
    inputSchema: inputSchemaFor(op),
    annotations: {
      title: op.summary || op.operationId,
      // The read scope changes nothing, also where the method is POST (a price check).
      readOnlyHint: op.scope === "read",
      // MCP reads false as "only adds". Outside the read scope a tool here may replace a note,
      // swap a pick, spend credits or send, so none of them promises that.
      destructiveHint: op.scope !== "read",
      // Repeating a read, a set-to-value or a removal changes nothing more. So does repeating a
      // send, because its key is part of the arguments. Any other POST gets a new key on each
      // call and would act again.
      idempotentHint: op.scope === "read" || op.method === "PUT" || op.method === "DELETE" || isSend(op),
      openWorldHint: true,
    },
  };
}

const HOSTED = "the name the hosted Daymaker MCP server (daymaker.com/mcp) gives it";

function clip(text: string): string {
  return text.length > MAX_DESCRIPTION ? text.slice(0, MAX_DESCRIPTION - 3).trimEnd() + "..." : text;
}

/**
 * The hosted server's tool names that no operation tool has, from the one definition both servers share: the
 * contract's `x-mcp-tool` (OperationSpec.mcpTool). One operation is listed again under the hosted name. Two
 * operations that differ by one path field (create and change) are one tool that calls the change when the field is
 * given. Any other shape stops here, so a contract the tools cannot follow fails the build, not a call.
 */
function hostedTools(ops: readonly OperationSpec[], taken: ReadonlySet<string>): DaymakerTool[] {
  const groups = new Map<string, OperationSpec[]>();
  for (const op of ops) {
    if (!op.mcpTool || taken.has(op.mcpTool)) continue;
    groups.set(op.mcpTool, [...(groups.get(op.mcpTool) ?? []), op]);
  }
  const out: DaymakerTool[] = [];
  for (const [name, group] of groups) {
    if (group.length === 1) {
      const base = toolFor(group[0]!);
      out.push({ ...base, name, description: clip(`Same as ${base.name}, under ${HOSTED}.\n\n${base.description}`) });
      continue;
    }
    const [plain, keyed] = [...group].sort((a, b) => a.pathParams.length - b.pathParams.length);
    const extra = keyed?.pathParams.filter((p) => !plain!.pathParams.includes(p)) ?? [];
    const sameRest = plain!.pathParams.every((p) => keyed!.pathParams.includes(p));
    if (group.length !== 2 || extra.length !== 1 || !sameRest || plain!.scope !== keyed!.scope) {
      throw new Error(`hosted tool ${name} covers ${group.map((o) => o.operationId).join(", ")}, which the local server cannot list as one tool`);
    }
    const field = extra[0]!;
    const [a, b] = [toolFor(plain!), toolFor(keyed!)];
    // One input schema for both: a field the two operations check differently would be checked by one rule only.
    const differs = Object.keys(a.inputSchema.properties).filter(
      (k) => k in b.inputSchema.properties && JSON.stringify(a.inputSchema.properties[k]) !== JSON.stringify(b.inputSchema.properties[k]),
    );
    if (differs.length) throw new Error(`hosted tool ${name}: ${differs.join(", ")} differ between ${a.operationId} and ${b.operationId}`);
    const required = (t: DaymakerTool) => t.inputSchema.required ?? [];
    const both = required(a).filter((r) => required(b).includes(r) && r !== field);
    out.push({
      name,
      operationId: a.operationId,
      title: `${a.title}, or ${b.title.toLowerCase()}`,
      description: clip(
        `Same as ${a.name} without ${field} (${plain!.method} /api/v2${plain!.path}), and ${b.name} with it, under ${HOSTED}.\n\n${b.description}`,
      ),
      inputSchema: {
        type: "object",
        properties: { ...a.inputSchema.properties, ...b.inputSchema.properties },
        ...(both.length ? { required: both } : {}),
        additionalProperties: false,
      },
      annotations: {
        title: `${a.title}, or ${b.title.toLowerCase()}`,
        readOnlyHint: a.annotations.readOnlyHint && b.annotations.readOnlyHint,
        destructiveHint: a.annotations.destructiveHint || b.annotations.destructiveHint,
        idempotentHint: a.annotations.idempotentHint && b.annotations.idempotentHint,
        openWorldHint: true,
      },
      route: (args) => {
        const given = args[field] !== undefined && args[field] !== null && args[field] !== "";
        const t = given ? b : a;
        return { operationId: t.operationId, required: required(t) };
      },
    });
  }
  return out;
}

/**
 * One tool per API operation, named after its SDK method, then the hosted server's names for the same operations
 * where they differ (`get_workspace`, `save_campaign`, `get_send_status`), so a prompt written for either server
 * finds its tools here. The hosted tools with no API operation (its research graph, for one) need a sign-in and are
 * not listed: this server only has a key.
 */
export function buildTools(filter: ToolFilter = {}): DaymakerTool[] {
  const all = Object.values(OPERATIONS) as OperationSpec[];
  const kept = (op: OperationSpec) => (!filter.readOnly || op.scope === "read") && (!filter.scopes?.length || filter.scopes.includes(op.scope));
  const tools = all.filter(kept).map(toolFor);
  // A hosted name is listed only when every operation it covers is: half of save_campaign would be a different tool.
  const listed = new Set(all.filter(kept).map((op) => op.operationId));
  const hosted = hostedTools(all, new Set(all.map((op) => toolName(op.operationId)))).filter((t) =>
    all.filter((op) => op.mcpTool === t.name).every((op) => listed.has(op.operationId)),
  );
  return [...tools, ...hosted];
}
