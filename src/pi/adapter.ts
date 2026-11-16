import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import { fauxProvider } from '@earendil-works/pi-ai';
import { Type } from 'typebox';
import { join } from 'node:path';

export type GeneratedTool = { name: string; description: string; parameters: any; digest: string };
export type PiOptions = {
  cwd: string; agentDir: string; prompt: string; mode: 'task' | 'reflection'; evolution: boolean;
  model: { kind: 'faux'; responses: any[] } | { kind: 'live'; provider: string; modelId: string; apiKey?: string; authPath?: string };
  callbacks: Record<string, ((arg: any) => any) | undefined>;
  initialTools?: GeneratedTool[];
  limits?: {
    maxToolCalls?: number; maxModelCalls?: number; maxModelRequests?: number; maxOutputChars?: number;
    maxPromptChars?: number; maxWallMs?: number; maxCost?: number;
  };
  onUsage?: (usage: any) => void; onModelRequest?: (index: number) => void; onToolCall?: (name: string) => void;
};

const localModels = new Map<string, ('text' | 'image')[]>([
  ['qwen3:4b-instruct-2507-q4_K_M', ['text']],
  ['gemma4:e4b', ['text', 'image']],
]);

/** Trusted adapter: a fresh, extension-only Pi session with sandbox operations injected by the supervisor. */
export async function runPiSession(options: PiOptions) {
  const { cwd, agentDir, prompt, mode, evolution, callbacks } = options;
  const limits = { maxToolCalls: 100, maxOutputChars: 32000, maxPromptChars: 32000, maxWallMs: 180_000, maxCost: Infinity, ...options.limits };
  const maxModelRequests = options.limits?.maxModelRequests ?? options.limits?.maxModelCalls ?? 30;
  if (options.model.kind === 'live' && options.model.provider === 'ollama' && (options.model.apiKey || options.model.authPath)) {
    throw new Error('Loopback Ollama requires no provider credentials');
  }
  if (prompt.length > limits.maxPromptChars) throw new Error('Prompt exceeds limit');
  const deadline = AbortSignal.timeout(limits.maxWallMs);
  let completed = false, calls = 0;
  let cost = 0;
  const usage: any[] = [];
  const checkBudget = () => {
    if (deadline.aborted) throw new Error('Pi session wall-clock budget exhausted');
    if (cost > limits.maxCost) throw new Error('Pi session model cost budget exhausted');
  };
  let queue = Promise.resolve();
  const serialize = (fn: () => Promise<any>) => {
    const next = queue.then(fn, fn);
    queue = next.then(() => undefined, () => undefined);
    return next;
  };
  const result = (value: any) => {
    // Text and image content may be passed through by trusted callbacks.
    if (value && Array.isArray(value.content)) { if (JSON.stringify(value.content).length > limits.maxOutputChars) throw new Error('Tool output exceeds limit'); return value; }
    let text = typeof value === 'string' ? value : JSON.stringify(value ?? null);
    if (text.length > limits.maxOutputChars) text = text.slice(0, limits.maxOutputChars) + '\n[truncated]';
    return { content: [{ type: 'text', text }] };
  };
  const invoke = async (name: string, arg: any) => {
    checkBudget();
    if (++calls > limits.maxToolCalls) throw new Error('Tool call budget exhausted');
    if (completed) throw new Error('Task already accepted; further tool execution is closed');
    const cb = callbacks[name];
    if (!cb) throw new Error(`No supervisor callback for ${name}`);
    options.onToolCall?.(name);
    return cb(arg);
  };
  const runtime = await ModelRuntime.create({ authPath: options.model.kind === 'live' && options.model.authPath || join(agentDir, 'auth.json'), modelsStorePath: join(agentDir, 'models-cache.json'), modelsPath: null, refreshOnCreate: false });
  let modelCalls = 0;
  const originalStreamSimple = runtime.streamSimple.bind(runtime);
  runtime.streamSimple = ((model: any, context: any, requestOptions: any) => {
    checkBudget();
    if (modelCalls >= maxModelRequests) throw new Error('Model request budget exhausted');
    modelCalls++;
    options.onModelRequest?.(modelCalls);
    const signal = requestOptions?.signal ? AbortSignal.any([deadline, requestOptions.signal]) : deadline;
    return originalStreamSimple(model, context, { ...requestOptions, signal });
  }) as typeof runtime.streamSimple;
  let model: any;
  if (options.model.kind === 'faux') {
    const fixture = fauxProvider({ models: [{ id: 'fixture', input: ['text', 'image'] }] });
    fixture.setResponses(options.model.responses);
    runtime.registerNativeProvider(fixture.provider);
    model = fixture.getModel();
  } else {
    const { provider, modelId, apiKey } = options.model;
    if (provider === 'ollama') {
      const input = localModels.get(modelId);
      if (!input) throw new Error(`Unknown loopback Ollama model ${modelId}`);
      runtime.registerProvider('ollama', {
        baseUrl: 'http://127.0.0.1:11434/v1', api: 'openai-completions', apiKey: 'ollama',
        models: [{
          id: modelId, name: modelId, input, reasoning: false, contextWindow: 8192, maxTokens: 2048,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          compat: { supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: false },
        }],
      });
    } else if (apiKey) {
      await runtime.setRuntimeApiKey(provider, apiKey);
    }
    model = runtime.getModel(provider, modelId);
    if (!model) throw new Error(`Unknown model ${provider}/${modelId}`);
  }
  const settingsManager = SettingsManager.inMemory();
  const activeNames = mode === 'task' ? ['shell', 'read_file', 'write_file', 'request_finish', 'rp_*', ...(evolution ? ['create_tool'] : [])] : (evolution ? ['propose_revision'] : []);
  const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true, noSkills: true, noContextFiles: true, noPromptTemplates: true, noThemes: true,
    extensionFactories: [(pi: any) => {
      const known = new Set<string>();
      const registerGenerated = (tool: GeneratedTool, activate: boolean) => {
        const name = tool.name.startsWith('rp_') ? tool.name : `rp_${tool.name}`;
        if (!/^rp_[a-z][a-z0-9_]{0,47}$/.test(name) || known.has(name)) throw new Error('Invalid or duplicate generated tool name');
        if (!tool.digest || !tool.description || !tool.parameters || tool.parameters.type !== 'object') throw new Error('Invalid admitted tool declaration');
        known.add(name);
        pi.registerTool({ name, label: name, description: tool.description, parameters: tool.parameters, defaultActive: !activate,
          execute: (_id: string, args: any) => serialize(async () => result(await invoke('executeGenerated', { digest: tool.digest, args }))) });
        if (activate) pi.setActiveTools([...pi.getActiveTools(), name]);
      };
      const register = (name: string, description: string, parameters: any, cb: string, after?: (value: any) => any) => pi.registerTool({ name, label: name, description, parameters,
        execute: (_id: string, args: any) => serialize(async () => {
          const value = await invoke(cb, args);
          if (after) return result(await after(value));
          return result(value);
        }) });
      if (mode === 'task') {
        register('shell', 'Run a command in the task sandbox.', Type.Object({ command: Type.String() }, { additionalProperties: false }), 'shell');
        register('read_file', 'Read a UTF-8 file in the task sandbox.', Type.Object({ path: Type.String() }, { additionalProperties: false }), 'readFile');
        register('write_file', 'Write a UTF-8 file in the task sandbox.', Type.Object({ path: Type.String(), content: Type.String() }, { additionalProperties: false }), 'writeFile');
        register('request_finish', 'Request completion and validation of the task artifacts.', Type.Object({}, { additionalProperties: false }), 'requestFinish', (value) => { if (value?.accepted === true) completed = true; return value; });
        if (evolution) {
          const python = Type.Union([Type.String(), Type.Array(Type.String(), { minItems: 1, maxItems: 512 })]);
          register('create_tool', 'Propose a reusable sandboxed Python tool and tests. Use strings or arrays of source lines. Optional dependencies name registered tools in this family.', Type.Object({ name: Type.String(), description: Type.String(), parameters: Type.Any(), source: python, tests: python, outputKind: Type.String(), family: Type.String(), dependencies: Type.Optional(Type.Array(Type.String(), { maxItems: 8 })) }, { additionalProperties: false }), 'createTool', (value) => { if (value?.tool) registerGenerated(value.tool, true); return value?.result ?? value; });
        }
        for (const tool of options.initialTools ?? []) registerGenerated(tool, false);
      } else if (evolution) {
        register('propose_revision', 'Propose one bounded harness revision.', Type.Object({ baseDigest: Type.String(), operations: Type.Array(Type.Any()), family: Type.String(), evidenceRunIds: Type.Array(Type.String()), expectedBenefit: Type.String() }, { additionalProperties: false }), 'proposeRevision');
      }
    }] });
  await loader.reload();
  const { session } = await createAgentSession({ cwd, agentDir, modelRuntime: runtime, model, settingsManager, resourceLoader: loader, sessionManager: SessionManager.inMemory(), tools: activeNames });
  session.subscribe((event: any) => {
    if (event.type === 'message_end' && event.message?.role === 'assistant' && event.message.usage) {
      const entry = event.message.usage;
      usage.push(entry);
      if (Number.isFinite(entry.cost?.total) && entry.cost.total >= 0) cost += entry.cost.total;
      options.onUsage?.(entry);
    }
  });
  try {
    checkBudget();
    await session.prompt(prompt);
    checkBudget();
    return { sessionId: session.sessionId, messages: session.messages, completed, usage, modelCalls, toolCalls: calls };
  } finally { session.dispose(); }
}



