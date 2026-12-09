import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { ClaudeSessionsProvider } from '@/modules/providers/list/claude/claude-sessions.provider.js';
import { CLAUDE_PREDEFINED_MODELS } from '@/modules/providers/list/claude/claude-models.provider.js';
import {
  queryClaudeSDK,
  steerClaudeSDKSession,
  getClaudeSDKPermissionMode,
  setClaudeSDKPermissionMode,
} from '@/modules/providers/list/claude/claude-runtime.provider.js';
import type { AnyRecord, NormalizedMessage, ProviderRuntimeContext } from '@/shared/types.js';

/**
 * Steering writes a user message into a running turn's stdin with priority
 * `next`. The CLI reads it at the next tool-call boundary and echoes it (with
 * `--replay-user-messages`) at that moment; a turn that ends first reads it in
 * a follow-up turn on the same process. These drive `queryClaudeSDK` with a
 * scripted SDK stream — the seam is `context.createQuery` — and record what
 * the runtime writes to the CLI's stdin and to the client.
 */

const SESSION_ID = 'app-steer-session';
const NATIVE_ID = 'native-steer-session';
const STEER_ID = '0b5c3f8e-6d1a-4c2b-9e7f-1a2b3c4d5e6f';

type Scripted = {
  emit: (message: Record<string, unknown>) => void;
  end: () => void;
  released: () => boolean;
  /** Every message the runtime wrote to the CLI's stdin, in order. */
  stdin: AnyRecord[];
  permissionModes: string[];
  backgrounded: string[];
  interrupts: number;
  /** The options the runtime started the query with. */
  options: () => AnyRecord | null;
};

function createScriptedQuery(): { createQuery: NonNullable<ProviderRuntimeContext['createQuery']>; script: Scripted } {
  const queue: Array<Record<string, unknown> | null> = [];
  let wake: (() => void) | null = null;
  let released = false;
  let startedWith: AnyRecord | null = null;
  const stdin: AnyRecord[] = [];

  const script: Scripted = {
    emit: (message) => { queue.push(message); wake?.(); },
    end: () => { queue.push(null); wake?.(); },
    released: () => released,
    stdin,
    permissionModes: [],
    backgrounded: [],
    interrupts: 0,
    options: () => startedWith,
  };

  const createQuery: NonNullable<ProviderRuntimeContext['createQuery']> = ({ prompt, options }) => {
    startedWith = options;
    void (async () => {
      for await (const message of prompt) {
        stdin.push(message as AnyRecord);
      }
      released = true;
    })();

    const iterator = (async function* () {
      for (;;) {
        if (queue.length === 0) {
          await new Promise<void>((resolve) => { wake = resolve; });
          wake = null;
          continue;
        }
        const next = queue.shift();
        if (next === null || next === undefined) {
          return;
        }
        yield next;
      }
    })();

    return Object.assign(iterator, {
      setPermissionMode: async (mode: string) => { script.permissionModes.push(mode); },
      interrupt: async () => { script.interrupts += 1; },
      backgroundTasks: async (id: string) => {
        script.backgrounded.push(id);
        return id === 'detachable' || (id === 'late' && script.backgrounded.length > 1);
      },
      stopTask: async () => {},
    });
  };

  return { createQuery, script };
}

async function withRun(
  runTest: (context: { script: Scripted; sent: NormalizedMessage[] }) => Promise<void>,
  permissionMode?: string,
  optionsOverride: AnyRecord = {},
): Promise<void> {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'claude-steer-'));
  const { createQuery, script } = createScriptedQuery();
  const sent: NormalizedMessage[] = [];
  const writer = { send: (message: NormalizedMessage) => { sent.push(message); }, userId: null };
  const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => undefined,
    getProviderModels: async () => CLAUDE_PREDEFINED_MODELS as never,
    normalizeMessage: (raw, sessionId) => sessions.normalizeMessage(raw, sessionId),
    isProviderInstalled: async () => true,
    createQuery,
  };

  try {
    const done = queryClaudeSDK('run four commands', { sessionId: SESSION_ID, cwd, permissionMode, ...optionsOverride }, writer as never, context);
    await waitFor(() => script.stdin.length > 0);
    await runTest({ script, sent });
    script.end();
    await done;
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

const settle = () => new Promise((resolve) => { setTimeout(resolve, 25); });

async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200 && !condition(); attempt += 1) {
    await settle();
  }
  assert.ok(condition(), 'condition never became true');
}

const init = () => ({ type: 'system', subtype: 'init', session_id: NATIVE_ID });
const toolUse = (id: string, name = 'Bash') => ({
  type: 'assistant', session_id: NATIVE_ID, parent_tool_use_id: null,
  message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input: { command: 'sleep 4' } }] },
});
const toolResult = (id: string) => ({
  type: 'user', session_id: NATIVE_ID, parent_tool_use_id: null,
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'done' }] },
});
/** The CLI's echo of a stdin message, written when it reads it. */
const echo = (uuid: string, content: unknown) => ({
  type: 'user', session_id: NATIVE_ID, parent_tool_use_id: null, isReplay: true, uuid,
  message: { role: 'user', content },
});
const result = () => ({ type: 'result', subtype: 'success', session_id: NATIVE_ID, result: 'ok', duration_ms: 1, num_turns: 1 });

const userTexts = (sent: NormalizedMessage[]) => sent.filter((message) => message.kind === 'text' && message.role === 'user');

test('the run asks the CLI to echo what it reads from stdin', async () => {
  await withRun(async ({ script }) => {
    assert.deepEqual(script.options()?.extraArgs, { 'replay-user-messages': null });
    script.emit(init());
    script.emit(result());
  });
});

test('a steered message is written into the running turn and shown when Claude reads it', async () => {
  await withRun(async ({ script, sent }) => {
    script.emit(init());
    script.emit(toolUse('toolu_1'));
    script.emit(toolResult('toolu_1'));
    await settle();

    assert.equal(await steerClaudeSDKSession(SESSION_ID, 'skip the rest', { messageId: STEER_ID }), true);
    await waitFor(() => script.stdin.length === 2);
    const written = script.stdin[1];
    assert.equal(written.priority, 'next', 'read at the next tool-call boundary, not after the turn');
    assert.equal(written.uuid, STEER_ID);
    assert.deepEqual(written.message, { role: 'user', content: 'skip the rest' });
    assert.equal(userTexts(sent).length, 0, 'nothing is shown before Claude reads it');

    // The CLI reads it after the next tool call and echoes it.
    script.emit(toolUse('toolu_2'));
    script.emit(toolResult('toolu_2'));
    script.emit(echo(STEER_ID, 'skip the rest'));
    await settle();

    const shown = userTexts(sent);
    assert.equal(shown.length, 1);
    assert.equal(shown[0].id, STEER_ID, 'carries the id the transcript stores it under');
    assert.equal(shown[0].content, 'skip the rest');
    assert.equal(shown[0].transcriptAnchorId, undefined, 'a mid-turn message is no edit anchor');

    script.emit(result());
    await settle();
    assert.ok(sent.some((message) => message.kind === 'complete'));
    assert.equal(script.released(), true);
  });
});

test('the echo of the turn\'s own prompt is not shown a second time', async () => {
  await withRun(async ({ script, sent }) => {
    script.emit(init());
    script.emit(echo('9a9a9a9a-0000-4000-8000-000000000000', 'run four commands'));
    script.emit(result());
    await settle();

    assert.equal(userTexts(sent).length, 0);
  });
});

test('a turn that ends before reading a steered message stays open for the follow-up turn', async () => {
  await withRun(async ({ script, sent }) => {
    script.emit(init());
    await settle();
    assert.equal(await steerClaudeSDKSession(SESSION_ID, 'one more thing', { messageId: STEER_ID }), true);

    // No tool call came after it: the turn ends with the message unread.
    script.emit(result());
    await settle();
    assert.equal(sent.some((message) => message.kind === 'complete'), false, 'the run is not over for the client');
    assert.equal(script.released(), false, 'stdin stays open for the follow-up turn');

    // The CLI runs it as a turn of its own on the same process.
    script.emit(init());
    script.emit(echo(STEER_ID, 'one more thing'));
    script.emit(result());
    await settle();

    assert.equal(userTexts(sent).length, 1);
    assert.equal(sent.filter((message) => message.kind === 'complete').length, 1);
    assert.equal(script.released(), true);
  });
});

test('a steer is refused once the turn has been reported complete', async () => {
  await withRun(async ({ script, sent }) => {
    script.emit(init());
    script.emit(result());
    await waitFor(() => sent.some((message) => message.kind === 'complete'));

    assert.equal(await steerClaudeSDKSession(SESSION_ID, 'too late', { messageId: STEER_ID }), false);
    assert.equal(script.stdin.length, 1, 'nothing more is written to the CLI');
  });
});

test('a steer is refused for a session with no live run', async () => {
  assert.equal(await steerClaudeSDKSession('no-such-session', 'hello', { messageId: STEER_ID }), false);
});

test('a held background session takes immediate input on the original process', async () => {
  await withRun(async ({ script, sent }) => {
    script.emit(init());
    script.emit({ type: 'system', subtype: 'task_started', task_id: 'task-1', tool_use_id: 'tool-1', description: 'test runner', task_type: 'local_agent' });
    script.emit(result());
    await waitFor(() => sent.some((message) => message.kind === 'complete'));

    assert.equal(await steerClaudeSDKSession(SESSION_ID, 'review the test so far', { messageId: STEER_ID, priority: 'now' }), true);
    await waitFor(() => script.stdin.length === 2);
    assert.equal(script.stdin[1].priority, 'now');
    assert.equal(script.released(), false);
    assert.equal(sent.filter((message) => message.kind === 'chat_run_started').length, 1);

    script.emit(init());
    script.emit(echo(STEER_ID, 'review the test so far'));
    script.emit(result());
    await waitFor(() => sent.filter((message) => message.kind === 'complete').length === 2);
    assert.equal(userTexts(sent).length, 1);
    assert.equal(script.released(), false, 'the original background task is still alive');
  });
});

test('an immediate steer uses the CLI now priority', async () => {
  await withRun(async ({ script }) => {
    script.emit(init());
    await settle();
    assert.equal(await steerClaudeSDKSession(SESSION_ID, 'change course now', { messageId: STEER_ID, priority: 'now' }), true);
    await waitFor(() => script.stdin.length === 2);
    assert.equal(script.stdin[1].priority, 'now');
    script.emit(echo(STEER_ID, 'change course now'));
    script.emit(result());
  });
});

test('immediate steering backgrounds a foreground tool when it can move', async () => {
  await withRun(async ({ script, sent }) => {
    script.emit(init());
    script.emit(toolUse('detachable'));
    await waitFor(() => sent.some((message) => message.toolId === 'detachable'));
    assert.equal(await steerClaudeSDKSession(SESSION_ID, 'quick question', { messageId: STEER_ID, priority: 'now' }), true);
    await waitFor(() => script.backgrounded.length === 1);
    assert.deepEqual(script.backgrounded, ['detachable']);
    assert.equal(script.interrupts, 0);
    assert.equal(script.options()?.perTaskStopAffordance, true);
    script.emit(echo(STEER_ID, 'quick question'));
    script.emit(result());
  });
});

test('immediate steering interrupts an active tool that cannot move and keeps the prompt queued in Claude', async () => {
  await withRun(async ({ script, sent }) => {
    script.emit(init());
    script.emit(toolUse('blocking', 'Read'));
    await waitFor(() => sent.some((message) => message.toolId === 'blocking'));
    assert.equal(await steerClaudeSDKSession(SESSION_ID, 'change course', { messageId: STEER_ID, priority: 'now' }), true);
    await waitFor(() => script.interrupts === 1);
    assert.equal(script.stdin[1]?.uuid, STEER_ID);
    script.emit(result());
    script.emit(init());
    script.emit(echo(STEER_ID, 'change course'));
    script.emit(result());
    await waitFor(() => sent.some((message) => message.kind === 'complete'));
    assert.equal(userTexts(sent).length, 1);
  });
});

test('immediate steering can background a tool that registers after the click', async () => {
  await withRun(async ({ script, sent }) => {
    script.emit(init());
    script.emit(toolUse('late'));
    await waitFor(() => sent.some((message) => message.toolId === 'late'));
    assert.equal(await steerClaudeSDKSession(SESSION_ID, 'check progress', { messageId: STEER_ID, priority: 'now' }), true);
    await waitFor(() => script.backgrounded.length === 1);

    script.emit({ type: 'system', subtype: 'task_started', task_id: 'task-late', tool_use_id: 'late', task_type: 'local_bash', description: 'test' });
    await waitFor(() => script.backgrounded.length === 2);
    assert.equal(script.interrupts, 0);
    script.emit(echo(STEER_ID, 'check progress'));
    script.emit(result());
  });
});

test('history shows a message read mid-turn as the user\'s, under the id it was sent with', () => {
  const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
  const row = {
    type: 'attachment',
    uuid: 'c139107b-b147-4d5f-a964-c9fee073c353',
    parentUuid: '4654fce4-daf3-4451-9658-443c3ae9411b',
    timestamp: '2026-11-07T11:41:08.552Z',
    attachment: { type: 'queued_command', prompt: 'skip the rest', source_uuid: STEER_ID, commandMode: 'prompt' },
  };

  const messages = sessions.normalizeMessage(row, SESSION_ID);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].kind, 'text');
  assert.equal(messages[0].role, 'user');
  assert.equal(messages[0].content, 'skip the rest');
  assert.equal(messages[0].id, STEER_ID, 'matches the live echo, so the two reconcile');
  assert.equal(messages[0].transcriptAnchorId, undefined);
});

test('history leaves the CLI\'s own queued notes out', () => {
  const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
  const row = {
    type: 'attachment',
    uuid: 'd139107b-b147-4d5f-a964-c9fee073c353',
    timestamp: '2026-11-07T11:41:08.552Z',
    attachment: { type: 'queued_command', prompt: '<task-notification>done</task-notification>', commandMode: 'task-notification' },
  };

  assert.deepEqual(sessions.normalizeMessage(row, SESSION_ID), []);
});

test('a subagent hand-back displays its report as an assistant message', () => {
  const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
  const row = {
    type: 'attachment',
    uuid: 'report-row',
    timestamp: '2026-11-18T07:20:03.004Z',
    renderedRole: 'system',
    attachment: {
      type: 'queued_command',
      commandMode: 'prompt',
      prompt: '<agent-message from="agent-1">[Subagent hand-back] Internal wrapper</agent-message>',
      origin: { kind: 'peer', handback: true, handbackReportText: '**Findings**\n\nThe reviewed page is complete.' },
    },
  };
  const messages = sessions.normalizeMessage(row, SESSION_ID);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].role, 'assistant');
  assert.equal(messages[0].content, '**Findings**\n\nThe reviewed page is complete.');
  assert.equal(messages[0].id, 'report-row');
  assert.equal(messages[0].transcriptAnchorId, undefined);
});

test('system queued prompts never become user messages', () => {
  const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
  for (const metadata of [{ renderedRole: 'system' }, { attachment: { isMeta: true } }]) {
    const row = {
      type: 'attachment',
      ...metadata,
      attachment: {
        type: 'queued_command', commandMode: 'prompt', prompt: 'Internal system note',
        ...('attachment' in metadata ? metadata.attachment : {}),
      },
    };
    assert.deepEqual(sessions.normalizeMessage(row, SESSION_ID), []);
  }
});

test('a streamed subagent report reaches the client as assistant output', async () => {
  await withRun(async ({ script, sent }) => {
    script.emit(init());
    script.emit({
      type: 'attachment',
      session_id: NATIVE_ID,
      uuid: 'live-report',
      renderedRole: 'system',
      attachment: {
        type: 'queued_command',
        commandMode: 'prompt',
        prompt: '<agent-message>Internal wrapper</agent-message>',
        origin: { kind: 'peer', handback: true, handbackReportText: 'Report from the background agent.' },
      },
    });
    await waitFor(() => sent.some((message) => message.id === 'live-report'));
    const report = sent.find((message) => message.id === 'live-report');
    assert.equal(report?.role, 'assistant');
    assert.equal(report?.content, 'Report from the background agent.');
    assert.equal(userTexts(sent).length, 0);
    script.emit(result());
  });
});


test('a live mode change updates both the CLI and the approval callback options, including explicit default', async () => {
  await withRun(async ({ script }) => {
    assert.equal(script.options()?.permissionMode, 'default');
    assert.equal(script.options()?.allowDangerouslySkipPermissions, true);
    await assert.rejects(setClaudeSDKPermissionMode(SESSION_ID, 'bypassPermissions'), /not confirmed/);
    script.emit({ ...init(), permissionMode: 'default' });
    await settle();
    assert.equal(await setClaudeSDKPermissionMode(SESSION_ID, 'bypassPermissions'), true);
    assert.equal(getClaudeSDKPermissionMode(SESSION_ID), 'bypassPermissions');
    assert.equal(script.options()?.permissionMode, 'bypassPermissions');
    assert.equal(await setClaudeSDKPermissionMode(SESSION_ID, 'default'), true);
    assert.equal(getClaudeSDKPermissionMode(SESSION_ID), 'default');
    assert.deepEqual(script.permissionModes, ['bypassPermissions', 'default']);
    script.emit(init());
    script.emit(result());
  }, 'default', { toolsSettings: { skipPermissions: true }, enforcePermissionMode: true });
  assert.equal(await setClaudeSDKPermissionMode(SESSION_ID, 'bypassPermissions'), false);
});
