/**
 * Pipelines (plan `docs/protocols/PLAN-n8n-pipelines.md`): a DAG of nodes,
 * kept as JSON in the workspace, run by Cerebriline itself on the task
 * graph. No server, no container.
 *
 * Adapted from n8n (items between nodes, named branch outputs, merge
 * modes, pinned data), Node-RED (wires, subflows, a catch for failures) and
 * the code-first engines (Mastra's foreach and suspend, LangGraph's
 * interrupts, Temporal's rule that only what is safe to repeat is
 * replayed). Designs, not code.
 *
 * A node's `after` lists what it runs after, as the task graph's `depends`
 * does: `"test"` (the node's output) or `"ok.true"` (a branch's named
 * output). A node runs when everything it is after has settled and each
 * named output fired; when one did not (the branch was not taken), it is
 * skipped, and so is what comes after it.
 */

/** Every node type the format knows, as `pipeline catalog` lists them. */
export const NODE_TYPES = [
	"tool",
	"command",
	"set",
	"if",
	"switch",
	"merge",
	"loop",
	"wait",
	"approval",
	"check",
	"agent",
	"swarm",
	"http",
	"pipeline",
] as const;
export type NodeType = (typeof NODE_TYPES)[number];

/** The types this build can run: all of them since phase 2. */
export const RUNNABLE_NODE_TYPES: ReadonlySet<NodeType> = new Set(NODE_TYPES);

/** What a loop's body may be: one node that works on one item. */
export const LOOP_BODY_TYPES: ReadonlySet<NodeType> = new Set([
	"tool",
	"command",
	"set",
	"check",
	"http",
	"agent",
	"pipeline",
]);

/** What a node does when it fails, after its retries. */
export const ON_ERROR = ["stop", "continue", "route"] as const;
export type OnError = (typeof ON_ERROR)[number];

/** The output a node with `onError: "route"` fires when it fails. */
export const ERROR_PORT = "error";

/** Retries after a failure: `max` more attempts, `wait` s before the first, times `backoff` each time. */
export interface RetryPolicy {
	max: number;
	/** Seconds before the first retry (1 when absent). */
	wait?: number;
	/** What each wait is multiplied by for the next (2 when absent). */
	backoff?: number;
}

export const MERGE_MODES = ["all", "append", "first", "by-key"] as const;
export type MergeMode = (typeof MERGE_MODES)[number];

/** The output a node fires when it has only one. */
export const DEFAULT_PORT = "out";

interface NodeBase {
	id: string;
	type: NodeType;
	/** What it runs after: `"id"` or `"id.port"`. */
	after?: string[];
	/** A label for the board and the viewer; the id when absent. */
	name?: string;
	description?: string;
	/**
	 * Safe to run twice. A node in flight when the run was interrupted is
	 * run again only when this is set; otherwise it fails as interrupted.
	 */
	idempotent?: boolean;
	/** Seconds before the node is stopped and fails. */
	timeout?: number;
	/** Test data: a run with pins on returns these items without running it. */
	pin?: unknown[];
	/** Try again after a failure (not after a stop). */
	retry?: RetryPolicy;
	/**
	 * After the last attempt failed: `stop` the run (the default), `continue`
	 * with `[{error}]` as the node's items, or `route` them to its `error`
	 * output for the nodes after `"<id>.error"`.
	 */
	onError?: OnError;
}

export interface ToolNode extends NodeBase {
	type: "tool";
	tool: string;
	input?: unknown;
}

export interface CommandNode extends NodeBase {
	type: "command";
	command: string;
	cwd?: string;
	/** A non-zero exit fails the node unless this is set. */
	allowFailure?: boolean;
}

export interface SetNode extends NodeBase {
	type: "set";
	/** One item per input item (once with no input), with these fields. */
	fields?: Record<string, unknown>;
	/** An expression whose value (a list) is the items. */
	items?: string;
	/** Start each item from the input item, then set the fields. */
	keepInput?: boolean;
}

export interface IfNode extends NodeBase {
	type: "if";
	when: string;
}

export interface SwitchNode extends NodeBase {
	type: "switch";
	on: string;
	/** Output names; the value is compared with each as text. */
	cases: string[];
}

export interface MergeNode extends NodeBase {
	type: "merge";
	mode?: MergeMode;
	/** The field `by-key` joins on. */
	key?: string;
}

export interface LoopNode extends NodeBase {
	type: "loop";
	/** An expression whose value (a list) is iterated. */
	over: string;
	parallel?: number;
	body: LoopBody;
}

type BodyOf<T> = T extends unknown ? Omit<T, "id" | "after"> : never;
/** A loop's body: one tool, command, set, check, http, agent or pipeline node, without an id or `after`. */
export type LoopBody = BodyOf<
	| ToolNode
	| CommandNode
	| SetNode
	| CheckNode
	| HttpNode
	| AgentNode
	| SubPipelineNode
>;

export interface WaitNode extends NodeBase {
	type: "wait";
	/** A task-graph gate: `timer:+5m`, `human:…`, `commit:…`, `gh-pr:…`, `run:…`. */
	gate: string;
}

export interface ApprovalNode extends NodeBase {
	type: "approval";
	message: string;
}

export interface CheckNode extends NodeBase {
	type: "check";
	/** Passes when it exits 0. */
	command?: string;
	/** Passes when true. */
	when?: string;
	message?: string;
}

/** One sub-agent with a task: a configured agent by name, or an open spawn. */
export interface AgentNode extends NodeBase {
	type: "agent";
	task: string;
	/** A configured agent's name; an open spawn when absent. */
	agent?: string;
	/** The open spawn's role. */
	instructions?: string;
	/** Read the answer as JSON: its value is the node's items. */
	json?: boolean;
}

/** Several workers at once (`spawn_swarm`); one item per worker's report. */
export interface SwarmNode extends NodeBase {
	type: "swarm";
	/** The role every worker runs with. */
	instructions: string;
	/** One task per worker, or an expression giving the list. */
	tasks?: string[] | string;
	/** One task for every worker, with `count`. */
	task?: string;
	count?: number;
}

/** A web request. A status outside 2xx fails it unless `allowFailure`. */
export interface HttpNode extends NodeBase {
	type: "http";
	url: string;
	method?: string;
	headers?: Record<string, string>;
	/** Sent as JSON unless it is text. */
	body?: unknown;
	allowFailure?: boolean;
}

/** Another workspace pipeline, run with inputs; its result is this node's items. */
export interface SubPipelineNode extends NodeBase {
	type: "pipeline";
	pipeline: string;
	inputs?: Record<string, unknown>;
}

export type PipelineNode =
	| ToolNode
	| CommandNode
	| SetNode
	| IfNode
	| SwitchNode
	| MergeNode
	| LoopNode
	| WaitNode
	| ApprovalNode
	| CheckNode
	| AgentNode
	| SwarmNode
	| HttpNode
	| SubPipelineNode;

export interface PipelineInput {
	type?: "string" | "number" | "boolean" | "object" | "array";
	description?: string;
	default?: unknown;
	required?: boolean;
}

export interface PipelineDefinition {
	name: string;
	description?: string;
	inputs?: Record<string, PipelineInput>;
	/** At most this many nodes run at once (4 when absent). */
	maxParallel?: number;
	/**
	 * A pipeline started when a run of this one fails, with the inputs
	 * `run`, `pipeline`, `node` and `error` (n8n's error workflow).
	 */
	onFailure?: string;
	/**
	 * When a run of this pipeline, started in a conversation that is idle by
	 * the time it ends, gives that conversation a turn: `"end"` (the default)
	 * for any outcome, `"failure"` only when it failed. A run that does not
	 * wake it is still told with the next message.
	 */
	wakeOn?: PipelineWakeOn;
	nodes: PipelineNode[];
}

export type PipelineWakeOn = "end" | "failure";

/** The named outputs a node type fires; a bare ref means `out`. */
export function nodePorts(node: PipelineNode): string[] {
	const error = node.onError === "route" ? [ERROR_PORT] : [];
	switch (node.type) {
		case "if":
			return ["true", "false", ...error];
		case "switch":
			return [...(node as SwitchNode).cases, "default", ...error];
		case "approval":
			return ["approve", "reject", ...error];
		default:
			return [DEFAULT_PORT, ...error];
	}
}

/** Whether a node type branches, so a ref to it must name the output. */
export function isBranching(node: PipelineNode): boolean {
	return (
		node.type === "if" || node.type === "switch" || node.type === "approval"
	);
}

/** `"ok.true"` → `{node: "ok", port: "true"}`; `"test"` → port `out`. */
export function parseRef(ref: string): { node: string; port: string } {
	const at = ref.indexOf(".");
	return at < 0
		? { node: ref.trim(), port: DEFAULT_PORT }
		: { node: ref.slice(0, at).trim(), port: ref.slice(at + 1).trim() };
}

/** What a node left for the nodes after it and for `$node.<id>`. */
export interface NodeOutput {
	items: unknown[];
	/** The output it fired. */
	port: string;
	exit?: number;
	stdout?: string;
	stderr?: string;
	/** A tool's or an agent's answer as text. */
	text?: string;
	/** Why it failed, when `onError` let the run go on. */
	error?: string;
	/** An http node's status. */
	status?: number;
	/** A sub-pipeline's run. */
	run?: string;
}

export type NodeStatus = "pending" | "running" | "done" | "skipped" | "failed";

export type RunStatus = "running" | "waiting" | "done" | "failed" | "stopped";
