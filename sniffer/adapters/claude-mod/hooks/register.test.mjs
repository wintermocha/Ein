// Contract tests of the real mod module against a deterministic native host.
// No Claude process, account, network request or paid model call is made here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';

// register.ts is loaded through Node's built-in type stripping, so fail with the cause on older Node.
if (!process.features.typescript) {
  throw new Error(`Node ${process.versions.node}에서는 register.ts의 TypeScript 타입을 제거할 수 없습니다. `
    + 'Node ^22.18.0 또는 >=23.6.0으로 실행하세요(package.json engines, CI는 .node-version).');
}
const { register } = await import('./register.ts');

const PLUGIN = 'sniffer-memory';
const AGENT = `${PLUGIN}:memory-agent`;
const MODEL = 'claude-haiku-5-5';
const tool = (name) => `mcp__${PLUGIN}__${name}`;
const revision = '0123456789abcdef0123456789abcdef01234567';
const picked = { decision: 'inject', references: [{ id: 'fictional-rule', revision }], reason: 'Relevant deployment rule' };
const none = { decision: 'none', references: [], reason: 'No useful memory' };
const canonical = 'Ein / Sniffer memory references. Fictional canonical memory body.';
// Host rules the fake enforces, from the declarations Claude Code 2.1.346 generates
// for the installed plugin (.claude-plugin/types):
// - claude-code-tools/index.d.ts, BuiltinToolInputs.Agent.model: the Agent tool takes only these aliases.
const MODEL_ALIASES = ['sonnet', 'opus', 'haiku', 'fable'];
// - claude-code/index.d.ts, ToolCallResult.result: core validates a hook's answer against the tool's
//   output schema; a plugin tool's result must be a string or an array (live: "received object").
const hostShaped = (result) => result.result === undefined || typeof result.result === 'string' || Array.isArray(result.result);
// - claude-code-tools/index.d.ts, AgentOutput.handback: a subagent's report reaches its parent only
//   through its SubagentHandback tool; a run that ends without it reports no decision. Live 2.1.346
//   transcripts show its input `{ message }` and its result `{ success, message }`.
// - claude-code/index.d.ts, ToolCheckResult.decision: only auto mode's classifier may allow that
//   report, and a classifier with no verdict asks and the call is refused (live: "Auto mode
//   classifier gave no verdict for SubagentHandback (unavailable)" ... "permission denied").
const HANDBACK = 'SubagentHandback';
const noReport = 'The agent ended without the report it owed.';
const handbackShaped = (result) => typeof result?.success === 'boolean' && typeof result.message === 'string';
// - claude-code/index.d.ts, EngineEventOf['tool.call']: under Code Mode a hook hears the model's own
//   REPL call only through a matcher spelling it; each call its script makes raises the tool events
//   under that tool's name. Context returned from the REPL's own tool.run or an inner call never
//   reaches the model (live: no hook_additional_context, the delivery ACKed uncertain); the next
//   person prompt's prompt.submit context does.
const SCRIPT = 'REPL';

test('Bash denial stops the mod chain and guard failure delegates to normal permissions', async () => {
  const h = harness();
  const event = { tool: 'Bash', command: 'kill 123', tool_use_id: 'kill-guard' };
  const deny = 'Protected fixture process';
  h.processOverride = ({ argv, input }) => argv[1] === 'hook' &&
    input.tool_input?.command === event.command ? { exitCode: 0, stdout: JSON.stringify({ deny }) } : undefined;
  const next = () => ({ result: 'normal permission chain' });
  assert.deepEqual(await h.emit('tool.call', event, next), { deny });
  h.failBridge = true;
  assert.deepEqual(await h.emit('tool.call', event, next), { result: 'normal permission chain' });
});

function harness(options = {}) {
  const handlers = new Map(), calls = [], trace = [], specs = [], toolSpecs = [], agents = new Map(), timers = [];
  let request = 0, child = 0, turn = 0, delivery = 0;
  const h = { handlers, calls, trace, specs, toolSpecs, agents, timers, active: undefined,
    session: 'main-session', cwd: '/fictional/project', messages: [], sends: [], spawns: [], stops: [], sleeps: [],
    afterToolRun: undefined, denyPermission: false, autoReport: options.autoReport, spawnModel: MODEL,
    beginGate: undefined, completeStatus: undefined, failBridge: false, handbackVerdict: 'allow',
    processOverride: undefined, permissionChecks: 0, env: options.env || { EIN_SNIFFER_BIN: '/fictional/sniffer' },
    spawnedModels: [], listGate: undefined, raceFirstTurn: false, racedTurn: undefined,
    usage: { context: { window: 200000 }, rateLimits: [] }, logs: [] };
  register((name, match, fn) => {
    if (typeof match === 'function') { fn = match; match = undefined; }
    const row = { match, fn, recovery: undefined };
    if (!handlers.has(name)) handlers.set(name, []);
    handlers.get(name).push(row);
    return { catch(recovery) { row.recovery = recovery; return this; } };
  });

  h.emit = async (name, event = {}, base, origin = 'engine', signal = { aborted: false }) => {
    const chain = (handlers.get(name) || []).filter((row) => row.match
      ? Object.entries(row.match).every(([key, value]) => event[key] === value) : event.tool !== SCRIPT);
    async function dispatch(index, input) {
      if (index === chain.length) {
        if (base) return base(input);
        if (name === 'agent.report') return { text: input.text };
        if (name === 'tool.offer' || name === 'agent.offer') return { isOffered: true };
        return input;
      }
      const row = chain[index];
      const next = Object.assign(async (value) => { next.called = true; return dispatch(index + 1, value); },
        { signal, origin: { plugin: origin, tier: origin === 'engine' ? 'core' : 'user' }, called: false });
      try { return await row.fn(h.$, input, next); }
      catch (error) { if (row.recovery) return row.recovery(h.$, input, next, error); throw error; }
    }
    return dispatch(0, event);
  };

  h.$ = {
    env: { get: async (name) => h.env[name] },
    ui: {
      log: (text) => { h.logs.push(text); },
      resolve: () => ({ Text: (props) => ({ type: 'Text', props }) }),
    },
    fs: { exists: async (path) => options.exists?.includes(path) || false },
    clock: {
      sleep: async (ms) => { h.sleeps.push(ms); await tick(); },
      after: (ms, fn) => { const timer = { ms, fn, cancelled: false, cancel() { this.cancelled = true; } }; timers.push(timer); return timer; },
    },
    tool: {
      register: async (spec) => { toolSpecs.push(spec); return { tool: tool(spec.name), dispose: async () => {} }; },
      call: async (event) => h.call(event, PLUGIN),
    },
    agent: {
      register: async (spec) => { specs.push(spec); return { agent: AGENT, dispose: async () => {} }; },
      list: async () => { if (h.listGate) await h.listGate; return [...agents.values()]; },
      spawn: async (args) => {
        h.spawns.push(args);
        if (args.model !== undefined && !MODEL_ALIASES.includes(args.model)) return { deny: 'Agent tool input error: issues=invalid_value' };
        return h.emit('agent.spawn', { ...args, parentModel: 'claude-opus-main', background: true, fork: false,
          provider: { plugin: PLUGIN, tier: 'user' }, tool_use_id: '' }, async (event) => {
          const id = `child-${++child}`;
          h.spawnedModels.push(event.model);
          agents.set(id, { id, type: AGENT, spawnedBy: PLUGIN, name: event.name, status: 'running', kind: 'local_agent',
            cwd: event.cwd, model: h.spawnModel, effort: 'medium' });
          if (h.raceFirstTurn) {
            // The child's first turn reads the agent list while this spawn resolves.
            let release;
            h.listGate = new Promise((resolve) => { release = resolve; });
            h.releaseList = () => { h.listGate = undefined; release(); };
            h.racedTurn = h.emit('turn.start', { agentId: id, turnId: `child-turn-${child}`, text: event.prompt });
            return { agentId: id, model: h.spawnModel };
          }
          // Deliberately exercise first-child-turn-before-spawn-return ordering.
          await h.emit('turn.start', { agentId: id, turnId: `child-turn-${child}`, text: event.prompt });
          if (h.autoReport) await h.report(id, h.autoReport);
          return { agentId: id, model: h.spawnModel };
        }, PLUGIN);
      },
    },
    session: {
      id: async () => h.session, cwd: async () => h.cwd, messages: async () => h.messages, usage: async () => h.usage,
      send: async ({ to, text }) => {
        h.sends.push({ to, text });
        return { isDelivered: false };
      },
    },
    process: { run: async (argv, processOptions) => {
      const input = JSON.parse(processOptions.stdin), op = argv[2];
      const call = { argv, op, input, timeoutMs: processOptions.timeoutMs };
      calls.push(call); trace.push(op);
      if (h.failBridge) throw new Error('fictional local process failure');
      if (h.processOverride) { const value = await h.processOverride(call); if (value !== undefined) return value; }
      let value = {};
      if (op === 'begin') {
        if (h.beginGate) await h.beginGate;
        h.active = { ...input, request_id: `request-${++request}` };
        value = { status: 'started', request_id: h.active.request_id, epoch: 0, project_id: 'fictional-project',
          system_prompt: 'Native system prompt', prompt: JSON.stringify(h.active) };
      } else if (op === 'tool') {
        if (input.request_id !== h.active?.request_id) throw new Error('stale');
        if (input.name === 'memory_search') value = { memories: [{ id: 'fictional-rule', revision, description: input.arguments.query }] };
        else if (input.name === 'memory_read') value = { id: input.arguments.id, revision, body: 'Fictional complete body at requested page', offset: input.arguments.offset || 0 };
        else value = { query: h.active.query, context: h.active.context };
      } else if (op === 'complete') {
        const status = h.completeStatus || (input.request_id === h.active?.request_id ? (input.decision.decision === 'none' ? 'none_selected' : 'claimed') : 'stale');
        value = status === 'claimed' ? { status, context: canonical, delivery_id: `delivery-${++delivery}`, epoch: 0 } : { status, epoch: 0 };
      } else if (op === 'write') value = { status: input.name === 'memory_save' ? 'saved' : input.arguments.apply ? 'promoted' : 'preview', fictional: true };
      else if (op === 'reset') value = { status: 'cancelled', epoch: 1 };
      else value = { status: 'ok' };
      return { exitCode: 0, stdout: JSON.stringify(value), stderr: '', isStdoutTruncated: false, isStderrTruncated: false };
    } },
  };

  h.call = async (event, origin = 'engine', fixture = { result: { content: 'real result' }, text: 'real result', ref: 42 }, { script = false } = {}) => {
    const result = await h.emit('tool.call', event, async (input) => {
      h.permissionChecks++;
      if (h.denyPermission) return { deny: 'host permission denied' };
      const result = await h.emit('tool.run', input, async (executed) => {
        if (executed.tool === 'TaskStop') { h.stops.push(executed.task_id); return { result: { stopped: executed.task_id } }; }
        return fixture;
      }, origin);
      trace.push('tool-result-returned');
      // Code Mode: neither the script tool's nor a script's own call passes context to the model.
      const kept = script || event.tool === SCRIPT ? (({ context, ...rest }) => rest)(result) : result;
      return h.afterToolRun ? h.afterToolRun(kept) : kept;
    }, origin);
    if (event.tool.startsWith(`mcp__${PLUGIN}__`) && !hostShaped(result)) {
      return { deny: `${event.tool} result does not match its output shape: expected string/array/undefined` };
    }
    return result;
  };
  h.report = async (id, value = picked, status = 'completed') => {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    if (status !== 'completed') return raiseReport(id, text, status);
    let delivered;
    const sent = await h.emit('tool.call', { tool: HANDBACK, agentId: id, message: text, tool_use_id: `handback-${id}` },
      async (input) => {
        if (h.handbackVerdict !== 'allow') return { deny: 'SubagentHandback tool permission denied' };
        return h.emit('tool.run', input, async (executed) => {
          delivered = await raiseReport(executed.agentId, executed.message, 'completed');
          return { result: { success: true, message: 'Report sent' } };
        });
      });
    if (sent.deny === undefined && !handbackShaped(sent.result)) throw new Error('SubagentHandback result does not match its output shape');
    // A hook's answer, or a refusal, leaves the run to end without the report it owed.
    return delivered || raiseReport(id, noReport, 'completed');
  };
  const raiseReport = async (id, text, status) => {
    const event = { agentId: id, subagentType: AGENT, status, provider: { plugin: PLUGIN, tier: 'user' }, text };
    const result = await h.emit('agent.report', event, async (input) => { trace.push('review'); return { text: input.text }; });
    if (agents.has(id)) agents.get(id).status = 'completed';
    trace.push(result.consumed ? 'report-consumed' : 'report-delivered');
    return result;
  };
  h.flush = async () => { for (let i = 0; i < 4; i++) await tick(); };
  // Lets `ms` pass for every live timer, as if each had been armed now.
  h.elapse = (ms) => { for (const timer of timers) if (!timer.cancelled && !timer.fired && timer.ms <= ms) { timer.fired = true; timer.fn(); } };
  h.prompt = async (text = '가상 배포 규칙', extra = {}, base) => {
    const value = await h.emit('prompt.submit', { text, wait: false, origin: { kind: 'composer' }, ...extra }, base || (async (event) => {
      trace.push('prompt-entered'); return { text: event.text, context: event.context };
    }));
    await h.flush(); return value;
  };
  h.start = async (id = `main-turn-${++turn}`) => { await h.emit('turn.start', { turnId: id, text: 'main prompt' }); return id; };
  h.op = (op) => calls.filter((call) => call.op === op);
  h.step = async (agentId, model = MODEL, effort = 'medium', { turnId = 'step-turn', toolUses = [], stopReason = 'end_turn' } = {}) => {
    const row = handlers.get('turn.step')[0];
    let reachedModel = false;
    const next = async function* (event) { reachedModel = true; return { ...event, answer: 'ok', toolUses, stopReason, usage: null }; };
    const iterator = row.fn(h.$, { agentId, model, effort, turnId, index: 0 }, next);
    let result = await iterator.next();
    while (!result.done) result = await iterator.next();
    return { reachedModel, value: result.value };
  };
  return h;
}

test('native setup fixes Haiku/medium, three reader tools, and no CLI LLM subprocess', async () => {
  const h = harness();
  await h.prompt();
  assert.equal(h.specs.length, 1);
  assert.equal(h.specs[0].model, MODEL); assert.equal(h.specs[0].effort, 'medium');
  assert.equal(h.specs[0].background, true); assert.equal(h.specs[0].omitClaudeMd, true);
  assert.deepEqual(h.specs[0].tools, ['memory_search', 'memory_read', 'memory_context'].map(tool));
  assert.equal(h.spawns.length, 1); assert.equal(h.spawns[0].cwd, h.cwd);
  assert.ok(h.spawns[0].name);
  assert.ok(h.calls.every((call) => call.argv[0] === '/fictional/sniffer' && call.argv[1] === 'bridge'));
  assert.equal(h.op('tool').length, 0, 'Go does not preselect a fixed candidate set');
  assert.deepEqual(await h.emit('agent.offer', { agent: AGENT }), { isOffered: false });
  assert.equal(h.spawns[0].model, 'haiku'); assert.deepEqual(h.spawnedModels, [MODEL]);
  const reloaded = harness(); await reloaded.prompt();
  assert.notEqual(h.op('begin')[0].input.event_id, reloaded.op('begin')[0].input.event_id,
    'a reloaded mod must not reuse a previous begin idempotency key');
});

test('fast native report is consumed, canonical context enters prompt, ACK follows handoff', async () => {
  const h = harness({ env: { EIN_SNIFFER_PROMPT_WAIT_MS: "200" }, autoReport: picked });
  const value = await h.prompt('한글 query', { context: ['another mod'] });
  assert.equal(value.text, '한글 query');
  assert.deepEqual(value.context, ['another mod', canonical]);
  assert.equal(h.trace.includes('report-delivered'), false);
  assert.equal(h.op('complete').length, 1);
  assert.equal(h.op('ack')[0].input.outcome, 'emitted');
  assert.ok(h.trace.indexOf('complete') < h.trace.indexOf('prompt-entered'));
  assert.ok(h.trace.indexOf('ack') > h.trace.indexOf('prompt-entered'));
  assert.equal(JSON.stringify(value).includes('Relevant deployment rule'), false);
});

test('next prompt spawns a fresh child without stopping the settled child', async () => {
  const h = harness(); await h.prompt(); const first = h.spawns[0];
  const turnId = await h.start();
  await h.report('child-1', none);
  await h.emit('turn.complete', { turnId, reason: 'answer' });
  await h.prompt('다음 관련 질문');
  assert.equal(h.sends.length, 0);
  assert.equal(h.spawns.length, 2);
  assert.notEqual(JSON.parse(first.prompt).request_id, JSON.parse(h.spawns[1].prompt).request_id);
  assert.deepEqual(h.stops, []);
  assert.equal((await h.call({ tool: tool('memory_context'), agentId: 'child-2' })).deny, undefined);
  assert.ok((await h.call({ tool: tool('memory_context'), agentId: 'child-1' })).deny);
  await h.prompt('while the second child is busy');
  assert.deepEqual(h.stops, ['child-2']);
  assert.equal(h.spawns.length, 3);
});

test('child chooses multiple Korean/English searches and pages full memory through bound Go tools', async () => {
  const h = harness(); await h.prompt();
  for (const query of ['배포 승인', 'deployment approval', 'rollback']) {
    const result = await h.call({ tool: tool('memory_search'), query, limit: 7, agentId: 'child-1', tool_use_id: query });
    assert.equal(JSON.parse(result.result).memories[0].description, query);
  }
  const page = await h.call({ tool: tool('memory_read'), id: 'fictional-rule', offset: 1200, limit: 6000, agentId: 'child-1' });
  assert.equal(JSON.parse(page.result).offset, 1200);
  await h.call({ tool: tool('memory_context'), agentId: 'child-1' });
  assert.equal(h.op('tool').length, 5);
  assert.ok(h.op('tool').every((call) => call.input.request_id === h.active.request_id && call.input.conversation_id === h.session));
  assert.deepEqual(h.op('tool')[3].input.arguments, { id: 'fictional-rule', offset: 1200, limit: 6000 });
  assert.equal(h.op('write').length, 0);
});

test('reader-only policy denies commands, spawn, writes, unrelated child writes and unbound readers', async () => {
  const h = harness(); await h.prompt();
  for (const name of ['Bash', 'Read', 'Agent', tool('memory_save'), tool('memory_promote')]) {
    assert.ok((await h.call({ tool: name, agentId: 'child-1', command: 'bad' })).deny);
  }
  assert.ok((await h.call({ tool: tool('memory_save'), agentId: 'unrelated-child' })).deny);
  assert.ok((await h.call({ tool: tool('memory_search'), query: 'main' })).deny);
  const spawn = await h.emit('agent.spawn', { parentAgentId: 'child-1', subagentType: 'Explore' });
  assert.ok(spawn.deny);
  assert.ok((await h.emit('agent.spawn', { subagentType: AGENT, fork: false })).deny);
  assert.equal(h.op('write').length, 0);
  assert.equal((await h.emit('tool.offer', { tool: 'Bash', agentId: 'child-1', subagentType: AGENT })).isOffered, false);
});

test('main save and promote run only after host permission and keep exact writer arguments', async () => {
  const h = harness(); await h.emit('session.start');
  const input = { tool: tool('memory_save'), markdown: '---\ndescription: fictional\n---\nText', if_revision: 'new', request_id: 'save-1', tool_use_id: 'save-call' };
  h.denyPermission = true;
  assert.ok((await h.call(input)).deny); assert.equal(h.op('write').length, 0);
  h.denyPermission = false;
  assert.equal(JSON.parse((await h.call(input)).result).status, 'saved');
  const saved = h.op('write')[0].input;
  assert.equal(saved.role, 'main'); assert.equal('agent_id' in saved, false);
  assert.deepEqual(saved.arguments, { markdown: input.markdown, if_revision: 'new', request_id: 'save-1' });
  const promote = await h.call({ tool: tool('memory_promote'), id: 'fictional-rule', to: 'global', if_revision: revision, request_id: 'promote-1', apply: false });
  assert.equal(JSON.parse(promote.result).status, 'preview');
  assert.equal(h.permissionChecks, 3);
  assert.match(h.toolSpecs.find((spec) => spec.name === 'memory_save').description, /always_on \(boolean\)/);
});

test('report only queues a decision; safe main tool handoff preserves result and ACKs context', async () => {
  const h = harness(); await h.prompt(); await h.start();
  assert.ok((await h.report('child-1')).consumed);
  assert.equal(h.op('complete').length, 0, 'no early delivery claim at report arrival');
  const original = { result: { output: 'real output' }, text: 'real output', ref: 57, context: ['another mod'] };
  const result = await h.call({ tool: 'Read', file_path: '/fictional/project/README.md', tool_use_id: 'read-1' }, 'engine', original);
  assert.deepEqual(result.result, original.result); assert.equal(result.ref, 57);
  assert.deepEqual(result.context, ['another mod', canonical]);
  assert.equal(h.op('ack')[0].input.outcome, 'emitted');
  assert.ok(h.trace.indexOf('ack') > h.trace.indexOf('tool-result-returned'));
  await h.flush();
  assert.equal(h.sends.length, 0);
  assert.equal(h.spawns.length, 2);
  assert.deepEqual(h.stops, []);
  assert.match(JSON.parse(h.spawns[1].prompt).context, /README\.md/);
});

test('a removed or throwing context handoff is ACKed uncertain, never emitted', async () => {
  for (const mode of ['removed', 'throws']) {
    const h = harness(); await h.prompt(); await h.start(); await h.report('child-1');
    h.afterToolRun = (result) => { if (mode === 'throws') throw new Error('downstream failed'); const { context, ...rest } = result; return rest; };
    if (mode === 'throws') await assert.rejects(h.call({ tool: 'Read', tool_use_id: 'failure' }));
    else assert.equal((await h.call({ tool: 'Read', tool_use_id: 'failure' })).context, undefined);
    assert.equal(h.op('ack')[0].input.outcome, 'uncertain');
  }
});

test('new prompt retires a busy child; late report and all old tools stay blocked', async () => {
  const h = harness(); await h.prompt('old'); await h.start('old-turn');
  await h.prompt('new', { turnId: 'old-turn' });
  assert.equal(h.spawns.length, 2); assert.ok(h.stops.includes('child-1'));
  assert.ok((await h.report('child-1')).consumed);
  assert.ok((await h.call({ tool: tool('memory_search'), query: 'late', agentId: 'child-1' })).deny);
  assert.ok((await h.call({ tool: 'Bash', agentId: 'child-1' })).deny);
  assert.ok((await h.call({ tool: HANDBACK, agentId: 'child-1' })).deny);
  assert.ok((await h.emit('tool.run', { tool: HANDBACK, agentId: 'child-1' }, async () => ({ result: 'sent' }))).deny);
  await h.emit('turn.complete', { turnId: 'old-turn', reason: 'aborted' });
  assert.equal((await h.call({ tool: tool('memory_context'), agentId: 'child-2' })).deny, undefined, 'old turn completion must not cancel the queued new prompt');
  assert.equal(h.op('complete').length, 0);
});

test('a ready old decision is discarded at a new prompt and stale Go completion never enters main', async () => {
  const h = harness(); await h.prompt('old'); await h.report('child-1');
  await h.prompt('new');
  await h.start();
  assert.equal(h.op('complete').length, 0);
  assert.equal(h.sends.length, 0);
  await h.report('child-2'); h.completeStatus = 'stale_memory';
  const result = await h.call({ tool: 'Read', tool_use_id: 'read-stale' });
  assert.equal(h.op('complete').length, 1);
  assert.equal(result.context, undefined); assert.equal(h.op('ack').length, 0);
});

test('a report the auto-mode classifier cannot judge still reaches main, and the reported child asks nothing more', async () => {
  const h = harness(); h.handbackVerdict = 'ask';
  await h.prompt(); await h.start();
  assert.ok((await h.report('child-1')).consumed);
  assert.equal((await h.step('child-1')).reachedModel, false);
  const result = await h.call({ tool: 'Read', tool_use_id: 'read-after-report' });
  assert.deepEqual(result.context, [canonical]);
  assert.deepEqual(h.op('ack').map((call) => call.input.outcome), ['emitted']);
  assert.deepEqual(h.stops, []);
});

test('a Code Mode turn’s decision reaches the model at the next person prompt and is ACKed emitted', async () => {
  const h = harness(); await h.prompt('가상 배포 규칙'); const turnId = await h.start();
  await h.call({ tool: SCRIPT, code: 'fictional script', tool_use_id: 'toolu-script-1' });
  await h.report('child-1');
  await h.call({ tool: 'Read', file_path: '/fictional/project/README.md', tool_use_id: 'repl-inner-1' },
    'engine', undefined, { script: true });
  await h.call({ tool: SCRIPT, code: 'next fictional script', tool_use_id: 'toolu-script-2' });
  assert.equal(h.op('complete').length, 0, 'no tool boundary of a script turn may claim the decision');
  await h.step(undefined, undefined, undefined, { turnId });
  await h.emit('turn.complete', { turnId, reason: 'answer' });
  h.elapse(113000); // live gap between the answer and the person's follow-up
  h.processOverride = ({ op, input }) => op === 'bootstrap' && input.carry
    ? bridgeReply({ status: 'claimed', context: canonical, delivery_id: 'carried', epoch: 0 }) : undefined;
  const followUp = await h.prompt('가상 배포 규칙 다시');
  assert.deepEqual(h.op('bootstrap')[1].input.carry, picked.references);
  assert.deepEqual(followUp.context, [canonical]);
  assert.deepEqual(h.op('ack').map((call) => [call.input.delivery_id, call.input.outcome]), [['carried', 'emitted']]);
});

test('malformed, extra-key and failed reports are all consumed without an injection', async () => {
  for (const mode of ['malformed', 'extra-key', 'failed']) {
    const h = harness(); await h.prompt(); await h.start();
    const value = mode === 'malformed' ? 'not JSON' : mode === 'extra-key' ? { ...picked, context: 'invented instructions' } : picked;
    assert.ok((await h.report('child-1', value, mode === 'failed' ? 'failed' : 'completed')).consumed);
    assert.equal((await h.call({ tool: 'Read', tool_use_id: `read-${mode}` })).context, undefined);
    assert.equal(h.op('complete').length, 0);
  }
});

test('only successful main compaction resets epoch and all old child state', async () => {
  const h = harness(); await h.prompt(); await h.report('child-1');
  await h.emit('session.compact', { trigger: 'precompute' }, async () => ({ messages: [] }));
  await h.emit('session.compact', { trigger: 'manual' }, async () => ({ skip: 'no' }));
  await h.emit('session.compact', { trigger: 'auto', agentId: 'other-child' }, async () => ({ messages: [] }));
  assert.equal(h.op('reset').length, 0);
  await h.emit('session.compact', { trigger: 'auto' }, async () => ({ messages: [] }));
  assert.equal(h.op('reset').length, 1);
  assert.ok((await h.call({ tool: tool('memory_read'), id: 'fictional-rule', agentId: 'child-1' })).deny);
  assert.ok((await h.report('child-1')).consumed);
  await h.prompt('after compact'); assert.equal(h.spawns.length, 2);
});

test('only the owning main turn’s final model step stops the busy child before turn completion', async () => {
  const h = harness(); await h.prompt();
  const turnId = await h.start();
  const toolUses = [{ name: 'Read', input: { file_path: '/fictional/project/README.md' } }];
  await h.step(undefined, undefined, undefined, { turnId, toolUses });
  await h.step(undefined, undefined, undefined, { turnId, stopReason: 'max_tokens' });
  await h.step(undefined, undefined, undefined, { turnId: 'other-turn' });
  await h.step('unrelated-child', undefined, undefined, { turnId });
  assert.deepEqual(h.stops, []);

  const { value } = await h.step(undefined, undefined, undefined, { turnId });
  assert.equal(value.stopReason, 'end_turn');
  assert.deepEqual(value.toolUses, []);
  assert.deepEqual(h.stops, ['child-1']);

  await h.emit('turn.complete', { turnId, reason: 'answer' });
  await h.emit('session.stop');
  assert.deepEqual(h.stops, ['child-1']);
});

test('main completion, stop and clear retire busy children without stopping unrelated agents', async () => {
  for (const ending of ['complete', 'stop', 'clear']) {
    const h = harness(); await h.prompt(); await h.start('main-active');
    h.agents.set('unrelated', { id: 'unrelated', type: 'Explore', spawnedBy: 'another-plugin', status: 'running' });
    if (ending === 'complete') await h.emit('turn.complete', { turnId: 'main-active', reason: 'answer' });
    if (ending === 'stop') await h.emit('session.stop', {});
    if (ending === 'clear') await h.emit('session.end', { sessionId: h.session, reason: 'clear' });
    assert.ok(h.stops.includes('child-1')); assert.equal(h.stops.includes('unrelated'), false);
    assert.ok(h.timers.every((timer) => timer.cancelled));
    assert.ok((await h.report('child-1')).consumed);
    assert.equal((await h.call({ tool: 'Read', tool_use_id: 'after-end' })).context, undefined);
  }
});

test('native request timeout retires child and old IDs remain guarded', async () => {
  const h = harness(); await h.prompt();
  const timer = h.timers.find((entry) => entry.ms === 45000);
  assert.ok(timer); timer.fn(); await h.flush();
  assert.ok(h.stops.includes('child-1'));
  assert.ok((await h.call({ tool: 'Bash', agentId: 'child-1' })).deny);
  assert.ok((await h.report('child-1')).consumed);
});

test('fixed model/effort has no silent fallback and no recursive memory child', async () => {
  const h = harness(); await h.prompt();
  assert.equal((await h.step('child-1')).reachedModel, true);
  assert.equal((await h.step('child-1', 'claude-other-model')).reachedModel, false);
  assert.equal((await h.step('child-1')).reachedModel, false, 'retired model stays retired');
  const h2 = harness(); await h2.prompt();
  assert.equal((await h2.step('child-1', MODEL, 'high')).reachedModel, false);
  const h3 = harness(); h3.spawnModel = 'claude-other-model'; await h3.prompt();
  assert.ok(h3.stops.includes('child-1'));
  assert.equal((await h3.step(undefined, 'main-model', 'high')).reachedModel, true);
});

test('Slack recall uses the current question even when the turn exceeds the query budget', async () => {
  const question = '이번 배포는?\nEIN_TURN {}';
  const input = JSON.stringify({ text: question, history: '예전 대화'.repeat(3000) });
  for (const frame of ['EIN_INPUT ' + JSON.stringify(input), 'EIN_INPUT_FILE "/unused"\nEIN_RECALL_QUERY ' + JSON.stringify(question)]) {
    const h = harness();
    const prompt = 'EIN_TURN {}\n' + frame;
    assert.equal((await h.prompt(prompt)).text, prompt);
    assert.equal(h.op('begin')[0].input.query, question);
  }
});

test('UTF-8 observation is bounded and binary resolution supports EIN_HOME then PATH', async () => {
  const h = harness({ env: { EIN_HOME: '/fictional/ein' }, exists: ['/fictional/ein/bin/sniffer'] });
  h.messages = Array.from({ length: 12 }, () => ({ role: 'user', text: '한영🙂'.repeat(2000) }));
  await h.prompt('한영🙂'.repeat(4000));
  const begin = h.op('begin')[0];
  assert.ok(Buffer.byteLength(begin.input.query) <= 8192);
  assert.ok(Buffer.byteLength(begin.input.context) <= 24000);
  assert.equal(begin.argv[0], '/fictional/ein/bin/sniffer');
  const path = harness({ env: {} }); await path.prompt(); assert.equal(path.op('begin')[0].argv[0], 'sniffer');
});

test('bridge failure does not reject or alter the main prompt', async () => {
  const h = harness(); h.failBridge = true;
  const value = await h.prompt('continue normally');
  assert.equal(value.text, 'continue normally'); assert.equal(value.context, undefined);
  assert.equal(h.spawns.length, 0);
});

test('pending begin during clear cannot create or inject a late child', async () => {
  const h = harness(); let release;
  h.beginGate = new Promise((resolve) => { release = resolve; });
  await h.prompt('slow bridge');
  const resetting = h.emit('session.end', { sessionId: h.session, reason: 'clear' });
  release(); await resetting; await h.flush();
  assert.equal(h.spawns.length, 0);
  assert.equal(h.op('complete').length, 0);
  assert.ok(h.op('cancel').length >= 1);
});

test('queued prompt context cannot drain into the preceding main turn', async () => {
  const h = harness(); await h.prompt('old'); await h.start('old-turn');
  await h.prompt('queued new prompt', { turnId: 'old-turn', wait: true });
  await h.report('child-2');
  assert.equal((await h.call({ tool: 'Read', tool_use_id: 'old-read' })).context, undefined);
  assert.equal(h.op('complete').length, 0);
  await h.emit('turn.complete', { turnId: 'old-turn', reason: 'answer' });
  await h.start('new-turn');
  assert.deepEqual((await h.call({ tool: 'Read', tool_use_id: 'new-read' })).context, [canonical]);
});

test('dropped main prompt cancels its observer and marks any claimed delivery uncertain', async () => {
  const h = harness({ env: { EIN_SNIFFER_PROMPT_WAIT_MS: "200" }, autoReport: picked });
  const result = await h.prompt('dropped', {}, async () => ({ drop: 'host rejected submission' }));
  assert.equal(result.drop, 'host rejected submission');
  assert.equal(h.op('ack')[0].input.outcome, 'uncertain');
  assert.ok(h.op('cancel').length >= 1);
});

test('prompt wait defaults to zero and accepts only integers from zero through 5000', async () => {
  for (const [configured, expected] of [[undefined, 0], ['0', 0], ['5000', 5000], ['250', 250], ['5001', 0], ['-1', 0], ['1.5', 0], ['oops', 0]]) {
    const h = harness({ env: { EIN_SNIFFER_PROMPT_WAIT_MS: configured } });
    await h.prompt();
    assert.deepEqual(h.sleeps, expected ? [expected] : []);
  }
});

test('main prompt receives the launcher delegation guide alongside memory; the private agent retrieves independently', async () => {
  const guide = 'Fictional launcher delegation guide';
  const h = harness({ env: { EIN_SNIFFER_DELEGATE_GUIDE: guide, EIN_SNIFFER_PROMPT_WAIT_MS: "100" }, autoReport: picked });
  const prompt = await h.prompt('lookup', { context: ['prior context'] });
  assert.deepEqual(prompt.context, ['prior context', guide, canonical]);
  assert.equal(h.spawns.length, 1);
  assert.ok(!h.spawns[0].prompt.includes(guide));
});

test('Go-decided handoff suggestion is shown to the person once per main session from current context fill', async () => {
  const h = harness();
  const notice = 'Fictional ein handoff suggestion';
  h.processOverride = (call) => call.op !== 'handoff' ? undefined : { exitCode: 0, stderr: '', isStdoutTruncated: false, isStderrTruncated: false,
    stdout: JSON.stringify({ notice: call.input.context_tokens >= 160000 ? notice : '' }) };
  const complete = async (extra = {}) => { await h.emit('turn.complete', { turnId: 'main', reason: 'answer', ...extra }); await tick(); };
  await complete();
  assert.equal(h.op('handoff').length, 0, 'no request yet in the live window');
  h.usage = { context: { tokens: 100000, window: 200000, percent: 50 }, rateLimits: [] };
  await complete();
  assert.deepEqual(h.logs, []);
  h.usage = { context: { tokens: 170000, window: 200000, percent: 85 }, rateLimits: [], cost: { usd: 3.5 } };
  await complete({ agentId: 'child-1' });
  assert.equal(h.op('handoff').length, 1, 'a child turn never asks');
  await complete();
  assert.deepEqual(h.logs, [notice]);
  assert.deepEqual(h.op('handoff')[1].input, { host: 'claude', conversation_id: 'main-session', cwd: '/fictional/project',
    context_tokens: 170000, context_percent: 85, cost_usd: 3.5 });
  await complete();
  assert.equal(h.op('handoff').length, 2, 'a shown session is not asked again');
  h.session = 'next-session';
  h.usage = { context: { tokens: 170000, window: 1000000 }, rateLimits: [] };
  await complete();
  assert.deepEqual(h.logs, [notice, notice]);
  assert.deepEqual(h.op('handoff')[2].input, { host: 'claude', conversation_id: 'next-session', cwd: '/fictional/project',
    context_tokens: 170000, context_percent: 0 }, 'no window share and no cost are sent as absent');
  h.session = 'failing-session'; h.failBridge = true;
  await complete();
  assert.equal(h.logs.length, 2, 'a bridge failure stays silent');
});

test('private agent spawn denies even an owned resume from the mod', async () => {
  const h = harness(); await h.prompt();
  const result = await h.emit('agent.spawn', { subagentType: AGENT, resume: { agentId: 'child-1' },
    background: true, fork: false }, undefined, PLUGIN);
  assert.ok(result.deny);
});

test('private agent offer hides the type even for its current child', async () => {
  const h = harness(); await h.prompt();
  assert.deepEqual(await h.emit('agent.offer', { agent: AGENT, agentId: 'child-1' }), { isOffered: false });
});

test('TurnDuration redraws only when the line waits exclusively for owned memory agents', async () => {
  const h = harness(); await h.prompt();
  await h.prompt('next request');
  const agents = ['child-1', 'child-2'].map((id) => ({ id, agentType: AGENT }));
  const render = (props, next) => h.emit('ui.render', { component: 'TurnDuration', surface: 'terminal', props }, next);
  const word = 'Baked';
  for (const waitingFor of [
    undefined,
    { agents, workflows: 1 },
    { agents: [], workflows: 0 },
    { agents: [...agents, { id: 'unknown', agentType: AGENT }], workflows: 0 },
    { agents: [agents[0], { id: 'child-2', agentType: 'Explore' }], workflows: 0 },
  ]) {
    const props = { word, durationMs: 3000, waitingFor };
    const rendered = { type: 'host-line' };
    assert.equal(await render(props, (event) => {
      assert.equal(event.props, props);
      return rendered;
    }), rendered);
  }
  for (const [durationMs, duration] of [[3000, '3s'], [64000, '1m 4s']]) {
    const result = await render({ word, durationMs, waitingFor: { agents, workflows: 0 } },
      () => ({ type: 'host-line' }));
    assert.equal(result.type, 'Text');
    assert.equal(result.props.dimColor, true);
    assert.ok(result.props.children.startsWith(`\u273b ${word} `));
    assert.ok(result.props.children.endsWith(` ${duration}`));
    assert.doesNotMatch(result.props.children, /waiting/i);
  }
});

test('a first child turn that reads the agent list while its spawn resolves keeps the fresh child', async () => {
  const h = harness(); h.raceFirstTurn = true;
  await h.prompt();
  h.releaseList(); await h.racedTurn;
  assert.equal((await h.step('child-1')).reachedModel, true);
  assert.equal((await h.call({ tool: tool('memory_context'), agentId: 'child-1' })).deny, undefined);
});

test('a writer validation reason reaches main while other write failures stay opaque', async () => {
  const h = harness(); await h.emit('session.start');
  const input = { tool: tool('memory_save'), markdown: '---\ndescription: fictional\n---\nText', if_revision: 'new', request_id: 'save-invalid' };
  const reason = 'schema_version must be 1';
  const reply = (value) => ({ exitCode: 0, stdout: JSON.stringify(value), stderr: '', isStdoutTruncated: false, isStderrTruncated: false });
  h.processOverride = ({ op }) => op === 'write' ? reply({ status: 'invalid', reason }) : undefined;
  assert.ok((await h.call(input)).deny.includes(reason));
  h.processOverride = ({ op }) => op === 'write' ? { exitCode: 1, stdout: '', stderr: 'sniffer: open /private/fictional/store: denied',
    isStdoutTruncated: false, isStderrTruncated: false } : undefined;
  const failed = await h.call(input);
  assert.ok(failed.deny); assert.equal(failed.deny.includes('/private/fictional'), false);
});

const bridgeReply = (value) => ({ exitCode: 0, stdout: JSON.stringify(value), isStdoutTruncated: false });

test('first prompt receives only revalidated bootstrap context while the reader is blocked', async () => {
  const h = harness();
  h.processOverride = ({ op }) => {
    if (op === 'prepare') return bridgeReply({ status: 'prepared', references: picked.references, context: 'outdated body' });
    if (op === 'bootstrap') return bridgeReply({ status: 'claimed', context: canonical, delivery_id: 'first', epoch: 4 });
  };
  let release;
  h.beginGate = new Promise((resolve) => { release = resolve; });
  await h.emit('session.start');
  assert.equal(h.op('bootstrap').length, 0);
  const first = await h.prompt('출시 공지 제목 한 줄 써줘');
  assert.deepEqual(first.context, [canonical]);
  assert.deepEqual(h.op('bootstrap')[0].input.prepared, picked.references);
  assert.deepEqual(h.sleeps, []);
  assert.equal(h.spawns.length, 0);
  assert.equal(h.op('ack')[0].input.outcome, 'emitted');
  assert.equal(h.op('ack')[0].input.request_id, undefined);
  await h.start('main-fast');
  await h.step(undefined, undefined, undefined, { turnId: 'main-fast' });
  release(); await h.flush();
  assert.equal(h.spawns.length, 0);
});

test('bootstrap ACK follows observed prompt handoff even when the reader finishes inside next', async () => {
  for (const drop of [false, true]) {
    const h = harness();
    h.processOverride = ({ op }) => op === 'bootstrap'
      ? bridgeReply({ status: 'claimed', context: canonical, delivery_id: 'bootstrap', epoch: 1 }) : undefined;
    await h.prompt('ordinary request', {}, async (e) => {
      await h.start('quick');
      await h.emit('turn.complete', { turnId: 'quick', reason: 'answer' });
      return drop ? { drop: 'rejected' } : { context: e.context };
    });
    assert.equal(h.op('ack').length, 1);
    assert.equal(h.op('ack')[0].input.outcome, drop ? 'uncertain' : 'emitted');
    assert.equal(h.op('ack')[0].input.request_id, undefined);
  }
});

test('only completed unclaimed references survive normal finish through the next user request', async () => {
  for (const end of ['answer', 'step', 'abort', 'stop', 'compact', 'end', 'expired', 'switch', 'claimed', 'late', 'meta']) {
    const h = harness();
    await h.prompt('first'); const turnId = await h.start();
    if (end !== 'late') await h.report('child-1');
    if (end === 'claimed') await h.call({ tool: 'Read', tool_use_id: 'last-tool' });
    if (end === 'step' || end === 'abort') await h.step(undefined, undefined, undefined, { turnId });
    await h.emit('turn.complete', { turnId, reason: end === 'abort' ? 'aborted' : 'answer' });
    if (end === 'late') await h.report('child-1');
    if (end === 'stop') await h.emit('session.stop');
    if (end === 'compact') await h.emit('session.compact', { trigger: 'auto' });
    if (end === 'end') await h.emit('session.end', { sessionId: h.session });
    if (end === 'expired') h.elapse(Infinity);
    if (end === 'switch') h.cwd = '/fictional/other-project';
    if (end === 'meta') await h.prompt('internal', { isMeta: true });
    const second = await h.prompt('different question');
    const check = h.op('bootstrap')[1].input;
    assert.equal(check.query, 'different question');
    if (['answer', 'step', 'meta'].includes(end)) {
      assert.deepEqual(check.carry, picked.references, end);
      assert.equal(check.prior_epoch, 0);
      assert.equal(check.prior_request_id, 'request-1');
      assert.notEqual(check.event_id, h.op('begin')[0].input.event_id);
    } else assert.equal(check.carry, undefined, end);
    assert.equal(second.context, undefined, 'Go decides relevance from the new question');
    await h.prompt('third');
    assert.equal(h.op('bootstrap')[2].input.carry, undefined);
    assert.deepEqual(h.sends, []);
  }
});

test('replayed reader report after a tool delivery cannot turn into a new carry', async () => {
  const h = harness(); await h.prompt(); const turnId = await h.start();
  await h.report('child-1');
  const event = { tool: 'Read', tool_use_id: 'once' };
  const result = await h.emit('tool.call', event, (e) =>
    h.emit('tool.run', e, async () => ({ result: 'ok' })));
  assert.deepEqual(result.context, [canonical]);
  await h.emit('agent.report', { agentId: 'child-1', subagentType: AGENT, status: 'completed', text: JSON.stringify(picked) });
  await h.emit('turn.complete', { turnId, reason: 'answer' });
  await h.prompt('follow-up');
  assert.equal(h.op('bootstrap')[1].input.carry, undefined);
  assert.equal(h.op('ack').length, 1);
});

test('session start and first prompt proceed when prepare is unfinished or has no references', async () => {
  for (const references of ['blocked', undefined, []]) {
    const h = harness();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    h.processOverride = async ({ op }) => {
      if (op === 'prepare') {
        if (references === 'blocked') await gate;
        return bridgeReply({ status: 'prepared', references: references === 'blocked' ? picked.references : references });
      }
      if (op === 'bootstrap') return bridgeReply({ status: 'claimed', context: canonical, delivery_id: 'first', epoch: 0 });
    };
    await h.emit('session.start');
    const first = await h.prompt();
    assert.deepEqual(first.context, [canonical]);
    const bootstrap = h.op('bootstrap')[0];
    assert.equal(bootstrap.timeoutMs, 750);
    assert.equal(h.op('prepare')[0].timeoutMs, 750);
    assert.deepEqual(bootstrap.input.prepared, Array.isArray(references) ? [] : undefined);
    release(); await h.flush();
    await h.prompt('next');
    assert.equal(h.op('bootstrap')[1].input.prepared, undefined);
  }
});
