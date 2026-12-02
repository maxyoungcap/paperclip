import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, symlink, rm, rename, lstat, open, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { observeExternalFleet } from './external-fleet-core.ts';
import * as core from './external-fleet-core.ts';

const id = '11111111-1111-4111-8111-111111111111';
const attempt = '22222222-2222-4222-8222-222222222222';
const session = '33333333-3333-4333-8333-333333333333';
const oldSession = '44444444-4444-4444-8444-444444444444';
const now = 1_800_000_000_000;
const stamp = n => new Date(n).toISOString();
const init = (sid = session) => ({ type: 'system', subtype: 'init', session_id: sid, model: 'kimi-k3' });
const use = (sid = session, tid = 'read1', file = '/repo/source.ts', name = 'Read') => ({ type: 'assistant', session_id: sid, message: { content: [{ type: 'tool_use', id: tid, name, input: { file_path: file, command: 'SECRET_CMD_NOT_TO_EXPORT' } }] } });
const result = (sid = session, tid = 'read1', error = false, at = now - 1000) => ({ type: 'user', session_id: sid, timestamp: stamp(at), message: { content: [{ type: 'tool_result', tool_use_id: tid, is_error: error, content: 'SECRET_RESULT_NOT_TO_EXPORT #99999' }] } });
const terminal = (subtype = 'success') => ({ type: 'result', session_id: session, subtype, is_error: subtype !== 'success', result: 'SECRET_PRIVATE_ERROR', timestamp: stamp(now - 500) });

async function fixture(events, run) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'observer-core-')));
  try {
    await mkdir(join(root, 'lane'));
    await writeFile(join(root, 'lane/receipt.json'), JSON.stringify({ pid: 123, startedUTC: stamp(now - 10000), apiKey: 'SECRET_RECEIPT' }));
    await writeFile(join(root, 'lane/worker.jsonl'), events.map(e => JSON.stringify(e)).join('\n') + '\n');
    const input = { root, now, collectedAt: now, companyId: id, sourceId: id, collectorEpoch: id, sequence: 1,
      enrollment: [{ externalAgentId: id, attemptId: attempt, reportsToExternalAgentId: null,
        lane: 'lane', roleKind: 'worker', providerKind: 'kimi', configuredModel: 'kimi-k3', reportedModels: ['kimi-k3'],
        billingRoute: 'subscription_lane', receiptRef: attempt, receiptPath: 'lane/receipt.json', logPath: 'lane/worker.jsonl',
        taskTools: [{ name: 'Read', filePath: '/repo/source.ts', kind: 'source_read' }],
        assignments: [{ sourceKey: 'redmine', projectKey: 'buildme', ticketId: '9192', state: 'assigned' }],
      }],
      processes: [{ pid: 123, startedAt: now - 10000, identityMatched: true }],
    };
    await run(input, root);
  } finally { await rm(root, { recursive: true, force: true }); }
}
const one = async input => { const b = await observeExternalFleet(input); assert.equal(b.observations.length, 1); return b.observations[0]; };

test('projects a successful enrolled same-session task read without private content or inferred tickets', async () => {
  await fixture([init(), use(), result()], async input => {
    const b = await observeExternalFleet(input); assert.equal(b.observations.length, 1);
    assert.equal(b.observations[0].state, 'working');
    assert.equal(b.observations[0].reportedModel, 'kimi-k3');
    assert.deepEqual(b.observations[0].assignments.map(x => x.ticketId), ['9192']);
    assert.equal(b.observations[0].allowance.remainingPercent, null);
    assert.doesNotMatch(JSON.stringify(b), /SECRET|"ticketId":"99999"|receiptPath|logPath|\/repo|apiKey/);
  });
});
test('requires successful matching result and explicit task classification, not generic tool success', async () => {
  for (const events of [[init(), use()], [init(), use(), result(session, 'read1', true)],
    [init(), use(), result(session, 'other')], [init(), use(oldSession), result(oldSession)],
    [init(), use(session, 'read1', '/repo/other.ts'), result()],
    [init(), use(session, 'read1', '/repo/source.ts', 'Bash'), result()]]) {
    await fixture(events, async input => { assert.equal((await one(input)).state, 'unknown'); });
  }
});
test('terminal order overrides work, later tools cannot revive a terminal, new init resets everything', async () => {
  await fixture([init(), use(), result(), terminal(), use(session, 'late'), result(session, 'late')], async input => {
    const o = await one(input); assert.equal(o.state, 'returned'); assert.equal(o.evidence.terminal.kind, 'success');
  });
  await fixture([init(), use(), result(), terminal(), init(oldSession), result(session)], async input => {
    const o = await one(input); assert.equal(o.state, 'unknown'); assert.equal(o.evidence.terminal, null);
    assert.equal(o.evidence.lastSuccessfulTaskToolAt, null); assert.equal(o.externalSessionId, oldSession);
  });
});
test('does not confuse PID reuse, stale collection or old work with current activity', async () => {
  await fixture([init(), use(), result()], async input => {
    input.processes[0].startedAt -= 60000; assert.equal((await one(input)).state, 'unknown');
    input.processes[0].startedAt += 60000; input.now += 46000;
    assert.equal((await one(input)).evidence.freshness, 'stale'); assert.equal((await one(input)).state, 'unknown');
  });
  await fixture([init(), use(), result(session, 'read1', false, now - 121000)], async input => { assert.equal((await one(input)).state, 'unknown'); });
});
test('maps explicit continuation to one logical identity, rejects duplicate enrollment and unknown models', async () => {
  await fixture([init(), use(), result()], async input => {
    const first = await one(input); input.enrollment[0].attemptId = oldSession; input.enrollment[0].reportedModels = ['other-model'];
    const next = await one(input); assert.equal(next.externalAgentId, first.externalAgentId); assert.notEqual(next.attemptId, first.attemptId);
    assert.equal(next.reportedModel, null);
    input.enrollment.push({ ...input.enrollment[0] }); await assert.rejects(() => observeExternalFleet(input), /INVALID_ENROLLMENT/);
  });
});
test('fails closed on symlink and lexical path escape without opening private target', async () => {
  await fixture([init()], async (input, root) => {
    input.enrollment[0].logPath = '../secret'; await assert.rejects(() => observeExternalFleet(input), /UNSAFE_PATH/);
    input.enrollment[0].logPath = 'link/worker.jsonl'; await symlink(join(root, 'lane'), join(root, 'link'));
    await assert.rejects(() => observeExternalFleet(input), /UNSAFE_PATH/);
  });
});
test('malformed/truncated evidence is incomplete and cannot certify current work', async () => {
  await fixture([init(), use(), result()], async (input, root) => {
    await writeFile(join(root, 'lane/worker.jsonl'), [init(),use(),result()].map(JSON.stringify).join('\n') + '\n{"type":');
    const o = await one(input); assert.equal(o.state, 'unknown'); assert.equal(o.evidence.coverage, 'incomplete');
  });
});
test('old session results before this launch and ambiguous reused call IDs cannot prove new work', async () => {
  await fixture([init(), use(), result(session, 'read1', false, now - 11000)], async input => {
    assert.equal((await one(input)).state, 'unknown');
  });
  await fixture([init(), use(session, 'read1', '/not-enrolled'), use(), result()], async input => {
    assert.equal((await one(input)).state, 'unknown');
    assert.equal((await one(input)).evidence.coverage, 'incomplete');
  });
});
test('empty assignments and incomplete input hierarchy cannot claim working', async () => {
  await fixture([init(), use(), result()], async input => {
    input.enrollment[0].assignments = [];
    assert.equal((await one(input)).state, 'unknown');
    input.enrollment[0].reportsToExternalAgentId = oldSession;
    await assert.rejects(() => observeExternalFleet(input), /INVALID_ENROLLMENT/);
  });
});
test('uses structured terminal subtype only, never interprets private error prose as quota allowance', async () => {
  await fixture([init(), use(), result(), { ...terminal('error_rate_limit'), result: 'quota remaining 12 reset SECRET' }], async input => {
    const o = await one(input); assert.equal(o.state, 'limited'); assert.equal(o.allowance.resetsAt, null);
    assert.doesNotMatch(JSON.stringify(o), /SECRET|quota remaining/);
  });
});
test('OB1 requires current-attempt terminal time and preserves a legitimate current terminal', async () => {
  for (const finish of [{ ...terminal(), timestamp: stamp(now - 11000) }, { ...terminal(), timestamp: undefined }]) {
    await fixture([init(), finish], async input => {
      const o = await one(input); assert.equal(o.state, 'unknown'); assert.equal(o.evidence.terminal, null);
      assert.equal(o.evidence.coverage, 'incomplete');
    });
  }
  await fixture([init(), terminal()], async input => { assert.equal((await one(input)).state, 'returned'); });
});
test('OB2 refuses malformed present error flags on tools and terminals, preserving absent/boolean semantics', async () => {
  for (const flag of ['true', 1, null, {}, []]) {
    const finish = result(); finish.message.content[0].is_error = flag;
    await fixture([init(), use(), finish], async input => {
      const o = await one(input); assert.equal(o.state, 'unknown'); assert.equal(o.evidence.coverage, 'incomplete');
    });
    await fixture([init(), { ...terminal(), is_error: flag }], async input => {
      const o = await one(input); assert.equal(o.state, 'unknown'); assert.equal(o.evidence.terminal, null);
    });
  }
  const success = result(); delete success.message.content[0].is_error;
  await fixture([init(), use(), success], async input => { assert.equal((await one(input)).state, 'working'); });
  const finish = terminal(); delete finish.is_error;
  await fixture([init(), finish], async input => { assert.equal((await one(input)).state, 'returned'); });
});
test('OB3 uses retained startedUTC plus actual resumedUTC/resumed_session and validates PID/current-session binding', async () => {
  await fixture([init(), use(), result()], async (input, root) => {
    const receipt = { pid: 123, startedUTC: stamp(now - 60000000), resumedUTC: stamp(now - 10000), resumed_session: session };
    const save = value => writeFile(join(root, 'lane/receipt.json'), JSON.stringify(value));
    await save(receipt);
    let o = await one(input); assert.equal(o.state, 'working'); assert.equal(o.evidence.attemptStartedAt, now - 10000);
    assert.equal(o.evidence.sessionBound, true);
    for (const invalid of [
      { ...receipt, resumedUTC: 'invalid' }, { ...receipt, resumedUTC: stamp(now + 1) },
      { ...receipt, startedUTC: stamp(now - 5000) }, { ...receipt, resumed_session: oldSession },
      { ...receipt, resumed_session: undefined }, { ...receipt, resumedUTC: undefined },
    ]) {
      await save(invalid); o = await one(input); assert.equal(o.state, 'unknown');
      assert.equal(o.evidence.sessionBound, false);
    }
    await save(receipt); input.processes[0].startedAt -= 10000;
    assert.equal((await one(input)).state, 'unknown');
  });
});
test('OB3 resumed attempts do not inherit earlier terminal/tool results from the same stable session', async () => {
  await fixture([init(), use(), result(session, 'read1', false, now - 11000), { ...terminal(), timestamp: stamp(now - 11000) }], async (input, root) => {
    await writeFile(join(root, 'lane/receipt.json'), JSON.stringify({ pid: 123, startedUTC: stamp(now - 60000000), resumedUTC: stamp(now - 10000), resumed_session: session }));
    const o = await one(input); assert.equal(o.state, 'unknown'); assert.equal(o.evidence.terminal, null);
    assert.equal(o.evidence.lastSuccessfulTaskToolAt, null);
  });
});
test('OB3 appended logs can establish a fresh resumed init after historical terminal without inheriting prior incompleteness', async () => {
  await fixture([init(), { ...terminal(), timestamp: stamp(now - 11000) }, init(), use(), result()], async (input, root) => {
    await writeFile(join(root, 'lane/receipt.json'), JSON.stringify({ pid: 123, startedUTC: stamp(now - 60000000), resumedUTC: stamp(now - 10000), resumed_session: session }));
    const o = await one(input); assert.equal(o.state, 'working'); assert.equal(o.evidence.terminal, null);
    assert.equal(o.evidence.coverage, 'complete');
  });
});

// Real temporary filesystem; only scheduling is injected to make swaps deterministic.
// The open wrapper refuses a blocking FIFO open instead of allowing a broken implementation to hang tests.
async function swapFixture(kind, point, verify) {
  await fixture([init(), use(), result()], async (input, root) => {
    const outside = await realpath(await mkdtemp(join(tmpdir(), 'observer-outside-')));
    try {
      if (kind === 'fifo') execFileSync('/usr/bin/mkfifo', [join(outside, 'worker.jsonl')]);
      else await writeFile(join(outside, 'worker.jsonl'), [init(),use(),result()].map(JSON.stringify).join('\n') + '\n');
      let swapped = false, contentReads = 0;
      const swap = async () => {
        if (swapped) return;
        swapped = true; await rename(join(root, 'lane'), join(root, 'original-lane'));
        await symlink(outside, join(root, 'lane'));
      };
      const io = {
        realpath, lstat: async path => {
          if (point === 'before-leaf-stat' && path === join(root, 'lane/worker.jsonl')) await swap();
          return lstat(path);
        },
        open: async (path, flags) => {
          if (point === 'before-open' && path === join(root, 'lane/worker.jsonl')) {
            await swap();
            if (kind === 'fifo' && !(flags & constants.O_NONBLOCK)) throw new Error('WOULD_BLOCK_UNBOUNDED_OPEN');
          }
          const handle = await open(path, flags);
          return { stat: () => handle.stat(), close: () => handle.close(),
            read: async (...args) => { if (swapped) contentReads++; return handle.read(...args); } };
        },
      };
      await verify(input, io); assert.equal(swapped, true); assert.equal(contentReads, 0);
    } finally { await rm(outside, { recursive: true, force: true }); }
  });
}
test('OB4 rejects an ancestor replaced by an outside FIFO before open, using nonblocking open before fstat/read', async () => {
  await swapFixture('fifo', 'before-open', async (input, io) => {
    await assert.rejects(() => observeExternalFleet(input, io), /UNSAFE_PATH/);
  });
});
test('OB4 rejects outside regular leaf stat captured after an ancestor swap, before any outside content read', async () => {
  await swapFixture('regular', 'before-leaf-stat', async (input, io) => {
    await assert.rejects(() => observeExternalFleet(input, io), /UNSAFE_PATH/);
  });
});

const partial = async (input, io) => {
  assert.equal(typeof core.observeExternalFleetPartial, 'function', 'separate partial entrypoint is required');
  return core.observeExternalFleetPartial(input, io);
};
async function peer(input, root) {
  await mkdir(join(root, 'peer'));
  await writeFile(join(root, 'peer/receipt.json'), JSON.stringify({ pid: 456, startedUTC: stamp(now - 10000) }));
  await writeFile(join(root, 'peer/worker.jsonl'), [init(), use(), result()].map(JSON.stringify).join('\n'));
  input.enrollment.push({ ...input.enrollment[0], externalAgentId: oldSession, attemptId: session,
    lane: 'peer', receiptPath: 'peer/receipt.json', logPath: 'peer/worker.jsonl', reportsToExternalAgentId: id });
  input.processes.push({ pid: 456, startedAt: now - 10000, identityMatched: true });
}
test('partial preserves a resolved child and its actual parent UUID when parent attempt is unresolved', async () => {
  await fixture([init(), use(), result()], async (input, root) => {
    await peer(input, root); input.enrollment[0].attemptId = null; input.enrollment[0].receiptRef = null;
    const out = await partial(input);
    assert.deepEqual(out.batch.coverage, { complete: false, enrolledCount: 2, observedCount: 1 });
    assert.equal(out.batch.observations[0].externalAgentId, oldSession);
    assert.equal(out.batch.observations[0].reportsToExternalAgentId, id);
    assert.equal(out.batch.observations[0].state, 'working');
    assert.deepEqual(out.omissions, [{ externalAgentId: id, code: 'ATTEMPT_UNRESOLVED' }]);
    await assert.rejects(() => observeExternalFleet(input), /INVALID_ENROLLMENT/);
  });
});
test('partial isolates malformed receipt from a good peer without changing strict failure semantics', async () => {
  await fixture([init(), use(), result()], async (input, root) => {
    await peer(input, root); await writeFile(join(root, 'lane/receipt.json'), '{');
    const out = await partial(input);
    assert.deepEqual(out.batch.coverage, { complete: false, enrolledCount: 2, observedCount: 1 });
    assert.equal(out.batch.observations[0].reportsToExternalAgentId, id);
    assert.deepEqual(out.omissions, [{ externalAgentId: id, code: 'EVIDENCE_INVALID' }]);
    assert.doesNotMatch(JSON.stringify(out), /receiptPath|logPath|SECRET|observer-core-/);
    await assert.rejects(() => observeExternalFleet(input), /EVIDENCE_INVALID/);
  });
});
test('partial full-roster complete output matches strict parser, and unavailable nodes can all be omitted', async () => {
  await fixture([init(), use(), result()], async (input, root) => {
    await peer(input, root);
    assert.deepEqual((await partial(input)).batch, await observeExternalFleet(input));
    await rm(join(root, 'lane/receipt.json')); await rm(join(root, 'peer/receipt.json'));
    const out = await partial(input);
    assert.deepEqual(out.batch.coverage, { complete: false, enrolledCount: 2, observedCount: 0 });
    assert.deepEqual(out.omissions.map(x => x.code), ['EVIDENCE_UNAVAILABLE', 'EVIDENCE_UNAVAILABLE']);
  });
});
test('partial validates the whole roster before I/O and never turns unsafe paths/access/programming faults into coverage', async () => {
  await fixture([init()], async (input, root) => {
    const broken = structuredClone(input); broken.enrollment[0].reportsToExternalAgentId = oldSession;
    let calls = 0;
    await assert.rejects(() => partial(broken, { realpath: () => { calls++; throw Error('NO_IO'); } }), /INVALID_ENROLLMENT/);
    assert.equal(calls, 0);
    await assert.rejects(() => partial(input, { realpath: async () => { throw Error('ROOT_PROGRAMMING_FAULT'); } }), /ROOT_PROGRAMMING_FAULT/);
    input.enrollment[0].logPath = '../private';
    await assert.rejects(() => partial(input), /UNSAFE_PATH/);
    input.enrollment[0].logPath = 'lane/worker.jsonl';
    for (const error of [Object.assign(new Error('PRIVATE_ACCESS'), { code: 'EACCES' }), new Error('PROGRAMMING_FAULT')]) {
      const io = { lstat, realpath, open: async () => { throw error; } };
      await assert.rejects(() => partial(input, io), error.code ? /EVIDENCE_ACCESS_DENIED/ : /PROGRAMMING_FAULT/);
    }
    await symlink(join(root, 'lane'), join(root, 'alias'));
    input.enrollment[0].logPath = 'alias/worker.jsonl';
    await assert.rejects(() => partial(input), /UNSAFE_PATH/);
  });
});

test('partial resolved launch still requires a genuine receipt UUID before any I/O', async () => {
  await fixture([init()], async input => {
    input.enrollment[0].receiptRef = null;
    let reads = 0;
    await assert.rejects(() => partial(input, { realpath: async () => { reads++; throw Error('NO_IO'); } }), /INVALID_ENROLLMENT/);
    assert.equal(reads, 0);
  });
});

test('manager bounded-window handoff is shared with loader, admits honest Unknown with event-derived clock and explicit prefix loss',async()=>{
 await fixture([init(),use(),result()],async(input)=>{
  const fs=await import('node:fs/promises'),e=input.enrollment[0];e.roleKind='manager';
  await fs.writeFile(join(input.root,e.receiptPath),JSON.stringify({pid:123,startedUTC:stamp(now-20000),resumedUTC:stamp(now-10000),resumed_session:session,log:join(input.root,e.logPath)}));
  await fs.writeFile(join(input.root,e.logPath),'x'.repeat(9*1024*1024)+'\n'+[init(),use(),result()].map(JSON.stringify).join('\n')+'\n');
  const pin=async path=>{const s=await fs.lstat(join(input.root,path));return{path,device:String(s.dev),inode:String(s.ino)}};
  input.managerTailAnchors=[{externalAgentId:e.externalAgentId,lane:e.lane,pid:123,launchAt:now-10000,sessionId:session,receipt:await pin(e.receiptPath),log:await pin(e.logPath)}];
  const out=await core.observeExternalFleetPartial(input);assert.equal(out.batch.observations.length,1);
  const n=out.batch.observations[0];assert.equal(n.state,'unknown');assert.equal(n.reasonCode,'evidence_incomplete');assert.equal(n.evidence.coverage,'incomplete');assert.equal(n.evidence.sessionBound,true);assert.equal(n.evidence.sourceObservedAt,now-1000);assert.equal(n.evidence.processIdentityMatched,true);assert.equal(out.batch.coverage.complete,false);assert.doesNotMatch(JSON.stringify(out),/SECRET|receipt.json|worker.jsonl/);
 });
});

test('manager-only tail pins cannot bypass worker full-file admission or revive unknown as Working',async()=>{
 await fixture([init(),use(),result()],async input=>{
  const fs=await import('node:fs/promises'),e=input.enrollment[0],pin=async path=>{const s=await fs.lstat(join(input.root,path));return{path,device:String(s.dev),inode:String(s.ino)}};
  input.managerTailAnchors=[{externalAgentId:e.externalAgentId,lane:e.lane,pid:123,launchAt:now-10000,sessionId:session,receipt:await pin(e.receiptPath),log:await pin(e.logPath)}];
  await assert.rejects(()=>core.observeExternalFleetPartial(input),/INVALID_TAIL_ANCHOR/);
 });
});
