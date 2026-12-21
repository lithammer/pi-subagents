import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type {
  Api,
  AssistantMessage,
  Model,
  ModelThinkingLevel,
  Usage,
} from "@earendil-works/pi-ai";
import {
  cleanupSessionResources,
  contentText,
  isContextOverflow,
  isRetryableAssistantError,
} from "@earendil-works/pi-ai";
import {
  createModels,
  getSupportedThinkingLevels,
} from "@earendil-works/pi-ai/models";
import type {
  ExtensionAPI,
  ModelRegistry,
} from "@earendil-works/pi-coding-agent";
import { truncateHead } from "@earendil-works/pi-coding-agent";
import {
  AssistantEntry,
  Harness,
  LiveDoc,
  MemoryStorage,
  ProviderDoc,
  SessionFailed,
  ToolResultEntry,
  UsageDoc,
  createRegistry,
  type Conversation,
  type ConversationWatch,
  type Cursor,
  type EntryRecord,
  type LiveState,
  type Report,
  type Submission,
  type UsageState,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type AgentSnapshot = {
  id: string;
  label: string;
  model: string;
  thinking: ModelThinkingLevel;
  status: "running" | "idle" | "stopped" | "failed";
  pending: number;
  /** Epoch milliseconds; set while work is pending. */
  runningSince?: number;
  activity: string;
};

export type Completion = {
  id: string;
  label: string;
  submission: number;
  status: "completed" | "stopped" | "failed";
  output: string;
  durationMs: number;
  usage?: ChildUsageTotals;
};

type ChildUsageTotals = Pick<
  Usage,
  "input" | "output" | "cacheRead" | "cacheWrite"
> & {
  cost: number;
};

type SpawnConfig = {
  model: Model<Api>;
  thinking: ModelThinkingLevel;
  systemPrompt: string;
  cwd: string;
  tools: string[];
};

type Child = {
  state: Omit<AgentSnapshot, "activity">;
  selectedModel: Pick<Model<Api>, "provider" | "id">;
  liveActivity?: string;
  conversation: Conversation;
  watch: ConversationWatch;
  commandQueue: Promise<void>;
  waits: Set<Promise<void>>;
  submissions: number;
  replies: Map<number, Completion>;
  recordedUsage: UsageState["models"];
  usageQueue?: Promise<ChildUsageTotals | undefined>;
  lastRead?: { ledger: UsageState; totals: ChildUsageTotals };
  answer?: number;
};

export class Subagents {
  private readonly children = new Map<string, Child>();
  private readonly replyFiles = new Map<Completion, Promise<string>>();
  private replyDirectory?: Promise<string>;
  private readonly models = createModels();
  private readonly environments = new Map<string, NodeExecutionEnv>();
  private readonly providers = new Set<string>();
  private closed = false;
  private closing?: Promise<void>;
  private harness!: Harness;

  private constructor(
    private readonly parent: ModelRegistry,
    private readonly onChange: (agents: AgentSnapshot[]) => void,
    private readonly onComplete: (completion: Completion) => void,
    private readonly onFailure: (message: string) => void,
    private readonly appendUsage: ExtensionAPI["appendUsage"],
  ) {}

  static async create(
    parent: ModelRegistry,
    onChange: (agents: AgentSnapshot[]) => void,
    onComplete: (completion: Completion) => void,
    onFailure: (message: string) => void,
    appendUsage: ExtensionAPI["appendUsage"],
  ) {
    const agents = new Subagents(
      parent,
      onChange,
      onComplete,
      onFailure,
      appendUsage,
    );
    const registry = createRegistry();
    registry.install(CodingTools);

    agents.harness = await Harness.open(
      new MemoryStorage(),
      {
        models: agents.models,
        registry,
        onReport: (report) => agents.reportRuntimeFailure(report),
        env: ({ cwd }) => {
          if (!cwd) throw new Error("Subagent has no working directory.");

          let environment = agents.environments.get(cwd);
          if (!environment) {
            environment = new NodeExecutionEnv({ cwd });
            agents.environments.set(cwd, environment);
          }
          return environment;
        },
      },
      context,
    );

    return agents;
  }

  async spawn(task: string, label: string, config: SpawnConfig) {
    this.assertOpen();
    const model = `${config.model.provider}/${config.model.id}`;
    // The configured-provider list is a cache that a failed refresh leaves
    // stale; fall back to the live lookup the child authenticates with.
    if (
      !this.parent.hasConfiguredAuth(config.model) &&
      !(await this.parent.getProviderAuth(config.model.provider))
    )
      throw new Error(
        `No authentication for provider "${config.model.provider}". Log in to it in Pi before spawning a subagent on ${model}.`,
      );
    const supported = getSupportedThinkingLevels(config.model);
    if (!supported.includes(config.thinking))
      throw new Error(
        `Model ${model} does not support thinking level "${config.thinking}". Pass thinking as one of: ${supported.join(", ")}.`,
      );
    this.addProvider(config.model.provider);

    const conversation = await this.harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: {
          model: { provider: config.model.provider, modelId: config.model.id },
          thinkingLevel: config.thinking,
          extensions: [CodingTools],
          tools: CodingTools.tools!.filter((tool) =>
            config.tools.includes(tool.name),
          ),
          cwd: config.cwd,
          instructions: `${config.systemPrompt}\n\nYou are a delegated general-purpose agent in a separate conversation. The parent instructions describe its environment; your only executable tools are ${config.tools.length ? config.tools.join(", ") : "none"}. You have no extensions, MCP tools, or nested agents. Follow the task's edit scope and report evidence to the parent.`,
        },
      },
      context,
    );
    const watch = await conversation.watch(context);
    const id = `agent-${randomUUID().slice(0, 8)}`;
    const child: Child = {
      state: {
        id,
        label,
        model,
        thinking: config.thinking,
        status: "idle",
        pending: 0,
      },
      selectedModel: config.model,
      conversation,
      watch,
      commandQueue: Promise.resolve(),
      waits: new Set(),
      submissions: 0,
      replies: new Map(),
      recordedUsage: {},
    };
    this.children.set(id, child);

    let seenLedger: UsageState | undefined;
    watch.start(async (call) => {
      if (call.kind !== "value" || this.closed) return;

      const live = call.value.docs[LiveDoc.definition.kind] as
        LiveState | undefined;
      const tool = live?.tools?.find((slot) => slot.status === "running");
      child.liveActivity = tool
        ? `using ${toolName(tool.name)}`
        : live?.generation?.retry
          ? "waiting to retry the model request"
          : live?.generation
            ? "thinking"
            : undefined;
      this.changed();

      const ledger = call.value.docs[UsageDoc.definition.kind] as
        UsageState | undefined;
      if (ledger && ledger !== seenLedger) {
        seenLedger = ledger;
        // Background compaction can add usage after the last submission settles.
        if (!child.state.pending) await this.recordUsage(child);
      }
    });

    return this.send(id, task, "followUp");
  }

  async send(id: string, task: string, delivery: "followUp" | "steer") {
    const child = this.child(id);
    return this.enqueue(child, async () => {
      const submission = await this.submit(child, task, delivery);
      return { ...snapshot(child), submission };
    });
  }

  list() {
    return Array.from(this.children.values(), snapshot);
  }

  async diagnose(id: string) {
    const child = this.child(id);

    const failures = await this.recentFailures(child);
    const { model, status, pending, activity } = snapshot(child);
    return {
      id,
      status,
      output: [
        `${id} · ${model} · ${status}`,
        ...(pending ? [`${activity} · ${pending} pending`] : []),
        ...(failures.length
          ? failures
          : ["No model or tool failures recorded."]),
      ].join("\n"),
    };
  }

  async result(id: string, submission?: number) {
    const child = this.child(id);
    const reply =
      submission === undefined
        ? [...child.replies.values()].at(-1)
        : child.replies.get(submission);
    if (!reply && submission !== undefined)
      throw new Error(
        `No saved reply for submission ${submission} of ${id}. ` +
          `Saved submission numbers: ${[...child.replies.keys()].join(", ") || "none"}. ` +
          "Use one of those numbers with subagent_result, or use the submission number from subagent_spawn or subagent_send once its completion notification arrives.",
      );
    if (!reply)
      return {
        ...snapshot(child),
        output:
          "No completed reply yet. A notification arrives when the task settles.",
      };

    const truncated = truncateHead(reply.output);
    if (!truncated.truncated) return { ...reply };
    return {
      ...reply,
      output: truncated.content,
      truncated: true,
      fullOutputPath: await this.replyPath(reply),
    };
  }

  async stop(id: string) {
    const child = this.child(id);
    return this.enqueue(child, async () => {
      await this.abortAndWaitForSettlement(child);
      child.state.status = "stopped";
      this.changed();
      return snapshot(child);
    });
  }

  close() {
    return (this.closing ??= this.closeAll().finally(async () => {
      await Promise.allSettled(this.replyFiles.values());
      if (this.replyDirectory)
        await rm(await this.replyDirectory, { recursive: true, force: true });
    }));
  }

  private async recentFailures(child: Child) {
    const failures: string[] = [];
    let cursor: Cursor | undefined;
    do {
      const page = await child.conversation.entries(
        { order: "descending" },
        100,
        cursor,
        context,
      );
      this.assertOpen();
      for (const entry of page.items) {
        const failure = describeFailure(entry);
        if (!failure) continue;
        failures.push(`#${entry.id} · ${failure}`);
        if (failures.length === 20) return failures;
      }
      cursor = page.next;
    } while (cursor);
    return failures;
  }

  private replyPath(reply: Completion) {
    const existing = this.replyFiles.get(reply);
    if (existing) return existing;

    const file = this.writeReply(reply).catch((error) => {
      this.replyFiles.delete(reply);
      throw error;
    });
    this.replyFiles.set(reply, file);
    return file;
  }

  private async writeReply(reply: Completion) {
    this.replyDirectory ??= mkdtemp(join(tmpdir(), "pi-subagents-")).catch(
      (error) => {
        this.replyDirectory = undefined;
        throw error;
      },
    );
    const path = join(
      await this.replyDirectory,
      `${reply.id}-${reply.submission}.txt`,
    );
    await writeFile(path, reply.output, { mode: 0o600 });
    return path;
  }

  // Durable withdraws queued inputs only once per abort. Wait for the stop
  // to finish before sending again, but never wait for a model reply here.
  private enqueue<T>(child: Child, command: () => Promise<T>) {
    const result = child.commandQueue.then(() => {
      this.assertOpen();
      return command();
    });
    child.commandQueue = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  private async abortAndWaitForSettlement(
    child: Child,
    options = { background: false },
  ) {
    await child.conversation.abort(context, options);
    await Promise.all([...child.waits]);
  }

  private async closeAll() {
    this.closed = true;
    const children = [...this.children.values()];
    await Promise.all(children.map((child) => child.watch.stop()));
    const providerSessions: string[] = [];
    try {
      // Settle while the harness and the outgoing Pi session are still open.
      const shutdown = await Promise.allSettled([
        ...children.map(async (child) => {
          await child.commandQueue;
          await this.abortAndWaitForSettlement(child, { background: true });
          // Stopping the watch can drop a pending background usage update.
          await this.recordUsage(child);
        }),
        ...children.map(async (child) => {
          const provider = await this.harness.snapshot(
            ProviderDoc,
            child.conversation.id,
            context,
          );
          if (provider) providerSessions.push(provider.sessionId);
        }),
      ]);
      for (const result of shutdown) {
        if (result.status === "rejected") throw result.reason;
      }
    } finally {
      try {
        await this.harness.close(context);
        await Promise.all(children.flatMap((child) => [...child.waits]));
      } finally {
        // Providers such as openai-codex hold a socket per session, which
        // keeps Pi from exiting. pi-durable cleans up through its own copy
        // of pi-ai, which Pi does not share with extensions, so release the
        // sessions through Pi's copy here.
        for (const sessionId of providerSessions)
          cleanupSessionResources(sessionId);
        await Promise.all(
          [...this.environments.values()].map((environment) =>
            environment.cleanup(context),
          ),
        );
      }
    }
  }

  private addProvider(provider: string) {
    if (this.providers.has(provider)) return;

    this.models.setProvider({
      id: provider,
      name: provider,
      getModels: () =>
        this.parent.getAll().filter((model) => model.provider === provider),
      auth: {
        apiKey: {
          name: "Parent Pi authentication",
          resolve: () => this.parent.getProviderAuth(provider),
        },
      },
      stream: this.parent.stream.bind(this.parent),
      streamSimple: this.parent.streamSimple.bind(this.parent),
    });
    this.providers.add(provider);
  }

  private async submit(
    child: Child,
    task: string,
    delivery: "followUp" | "steer",
  ) {
    child.state.pending++;
    child.state.runningSince ??= Date.now();
    child.state.status = "running";
    child.liveActivity = undefined;
    this.changed();

    let submission: Submission;
    try {
      submission = await child.conversation.submit(
        { type: "input", content: task, whenBusy: delivery },
        context,
      );
    } catch (error) {
      child.state.pending--;
      child.state.status = child.state.pending ? "running" : "failed";
      if (!child.state.pending) delete child.state.runningSince;
      this.changed();
      throw error;
    }

    // Number each agent's submissions from one, so the parent need not track
    // the harness's shared IDs.
    const number = ++child.submissions;
    const wait = this.settle(child, submission, number);
    child.waits.add(wait);
    void wait.then(
      () => child.waits.delete(wait),
      () => {
        child.waits.delete(wait);
        this.reportFailure(
          `Subagent ${child.state.id} could not finish handling submission ${number}.`,
        );
      },
    );
    return number;
  }

  private async settle(child: Child, submission: Submission, number: number) {
    const started = Date.now();
    let outcome: Pick<Completion, "status" | "output">;
    let newReply = true;
    try {
      const settled = await submission.wait(context);
      if (settled.type !== "input")
        throw new Error("Expected a subagent input submission.");
      if (settled.status === "done") {
        const entry = await child.conversation.commit(
          (tx) => tx.entry(AssistantEntry, settled.answer),
          context,
        );
        const message = entry?.model?.[0];
        const output =
          message?.role === "assistant" ? contentText(message.content) : "";
        outcome = { status: "completed", output };
        newReply = child.answer !== settled.answer;
        child.answer = settled.answer;
      } else {
        const stopped = settled.reason === "aborted";
        // Pi saves notices in the parent session. Never copy raw provider errors.
        const httpLabel =
          settled.reason === "model_error" && typeof settled.detail === "string"
            ? httpStatusLabel(settled.detail)
            : undefined;
        outcome = {
          status: stopped ? "stopped" : "failed",
          output: httpLabel
            ? `${settled.reason}: ${modelFailure(httpLabel)}`
            : settled.reason,
        };
      }
    } catch {
      outcome = {
        status: "failed",
        output: "Could not read the child submission.",
      };
    }
    const completion: Completion = {
      id: child.state.id,
      label: child.state.label,
      submission: number,
      durationMs: Date.now() - started,
      ...outcome,
    };

    child.state.pending--;
    child.state.status = child.state.pending
      ? "running"
      : completion.status === "completed"
        ? "idle"
        : completion.status;
    if (!child.state.pending) delete child.state.runningSince;
    completion.usage = await this.recordUsage(child);
    child.replies.set(number, completion);
    this.changed();
    // The caller of stop() already has the stopped state; a notice would
    // start a parent turn to repeat it.
    if (!this.closed && newReply && completion.status !== "stopped")
      this.onComplete(completion);
  }

  private reportRuntimeFailure(report: Report) {
    const task = "task" in report ? report.task : undefined;
    const conversationId =
      task?.conversationId ??
      (report.kind === "extension_error" ? report.conversationId : undefined);
    const child =
      conversationId === undefined
        ? undefined
        : [...this.children.values()].find(
            ({ conversation }) => conversation.id === conversationId,
          );
    const source = child ? `Subagent ${child.state.id}` : "Subagent";
    this.reportFailure(
      `${source} runtime failure (${report.kind.replaceAll("_", " ")}).`,
    );
  }

  private reportFailure(message: string) {
    if (this.closed) return;
    try {
      this.onFailure(message);
    } catch {
      // Reporting must not interrupt settlement or throw from wait cleanup.
    }
  }

  private recordUsage(child: Child) {
    // Queue reads so the watch and settlement can't record snapshots out of order.
    const read = () => this.readAndRecordUsage(child);
    const next = child.usageQueue ? child.usageQueue.then(read) : read();
    child.usageQueue = next;
    return next;
  }

  private async readAndRecordUsage(
    child: Child,
  ): Promise<ChildUsageTotals | undefined> {
    try {
      const ledger = await this.harness.snapshot(
        UsageDoc,
        child.conversation.id,
        context,
      );
      if (!ledger) return;
      if (child.lastRead?.ledger === ledger) return child.lastRead.totals;
      const totals = this.accountForUsage(child, ledger.models);
      child.lastRead = { ledger, totals };
      return totals;
    } catch (error) {
      // The harness reports storage failure through onReport.
      if (!(error instanceof SessionFailed))
        this.reportFailure(
          `Could not read usage for subagent ${child.state.id}.`,
        );
    }
  }

  private accountForUsage(
    child: Child,
    usageByModel: UsageState["models"],
  ): ChildUsageTotals {
    const totals: ChildUsageTotals = {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cost: 0,
    };
    for (const [modelKey, usage] of Object.entries(usageByModel)) {
      totals.input += usage.input;
      totals.output += usage.output;
      totals.cacheRead += usage.cacheRead;
      totals.cacheWrite += usage.cacheWrite;
      totals.cost += usage.cost.total;
      const previous = child.recordedUsage[modelKey];
      const delta = previous ? subtractUsage(usage, previous) : usage;
      if (!hasUsage(delta)) continue;

      // Durable joins provider and model with a slash, which either ID can contain.
      const firstSlash = modelKey.indexOf("/");
      const selected =
        modelKey === child.state.model ? child.selectedModel : undefined;
      try {
        this.appendUsage({
          kind: "subagent",
          provider: selected?.provider ?? modelKey.slice(0, firstSlash),
          model: selected?.id ?? modelKey.slice(firstSlash + 1),
          usage: delta,
          note: child.state.id,
        });
        child.recordedUsage[modelKey] = usage;
      } catch {
        this.reportFailure(
          `Could not record usage for subagent ${child.state.id}.`,
        );
      }
    }
    return totals;
  }

  private child(id: string) {
    this.assertOpen();
    const child = this.children.get(id);
    if (!child) throw new Error(`No subagent ${id} in this session.`);
    return child;
  }

  private assertOpen() {
    if (this.closed) throw new Error("The subagent runtime has closed.");
  }

  private changed() {
    if (!this.closed) this.onChange(this.list());
  }
}

const settledActivity = {
  idle: "ready",
  stopped: "stopped; context retained",
  failed: "failed",
};

function snapshot({ state, liveActivity }: Child): AgentSnapshot {
  // The watch can clear live activity before settle() drops the pending count.
  const activity =
    state.status === "running"
      ? (liveActivity ?? "queued")
      : settledActivity[state.status];
  return { ...state, activity };
}

function describeFailure(entry: EntryRecord) {
  const message = entry.model?.[0];
  if (message?.role === "assistant" && message.stopReason === "error")
    return modelFailure(modelErrorKind(message));

  if (
    !ToolResultEntry.is(entry) ||
    message?.role !== "toolResult" ||
    !message.isError
  )
    return undefined;

  // Tool names and diagnostics may include model or tool output. Show only known values.
  const tool = toolName(message.toolName);
  const diagnostic = entry.data.diagnostics.find(
    ({ severity }) => severity === "error",
  );
  const code = diagnostic?.code;
  if (tool === "bash" && diagnostic?.code === "exit_code") {
    const exit = /^Command exited with code (\d{1,3})$/.exec(
      diagnostic.message,
    );
    if (exit) return `bash failed (exit code ${exit[1]})`;
  }
  switch (code) {
    case "invalid_arguments":
    case "tool_unavailable":
    case "tool_error":
    case "unsupported_image":
      return `${tool} failed (${code})`;
    default:
      return `${tool} failed`;
  }
}

function toolName(name: string) {
  return (
    CodingTools.tools!.find((tool) => tool.name === name)?.name ??
    "unknown tool"
  );
}

function modelFailure(kind: string) {
  return `model request failed (${kind})`;
}

function modelErrorKind(message: AssistantMessage) {
  if (isContextOverflow(message)) return "context overflow";
  return (
    httpStatusLabel(message.errorMessage ?? "") ??
    (isRetryableAssistantError(message) ? "retryable error" : "provider error")
  );
}

function httpStatusLabel(error: string) {
  const match =
    /^HTTP ([45]\d\d)\b/.exec(error) ??
    /^Mistral API error \(([45]\d\d)\):/.exec(error);
  return match ? `HTTP ${match[1]}` : undefined;
}

function hasUsage(usage: Usage): boolean {
  return [...Object.values(usage), ...Object.values(usage.cost)].some(
    (value) => typeof value === "number" && value !== 0,
  );
}

function subtractUsage(total: Usage, previous: Usage): Usage {
  return {
    input: total.input - previous.input,
    output: total.output - previous.output,
    cacheRead: total.cacheRead - previous.cacheRead,
    cacheWrite: total.cacheWrite - previous.cacheWrite,
    ...(total.cacheWrite1h !== undefined && {
      cacheWrite1h: total.cacheWrite1h - (previous.cacheWrite1h ?? 0),
    }),
    ...(total.reasoning !== undefined && {
      reasoning: total.reasoning - (previous.reasoning ?? 0),
    }),
    ...(total.imageOutput !== undefined && {
      imageOutput: total.imageOutput - (previous.imageOutput ?? 0),
    }),
    totalTokens: total.totalTokens - previous.totalTokens,
    cost: {
      input: total.cost.input - previous.cost.input,
      output: total.cost.output - previous.cost.output,
      cacheRead: total.cost.cacheRead - previous.cost.cacheRead,
      cacheWrite: total.cost.cacheWrite - previous.cost.cacheWrite,
      total: total.cost.total - previous.cost.total,
    },
  };
}
