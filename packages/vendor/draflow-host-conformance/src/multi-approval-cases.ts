import assert from 'node:assert/strict';
import type { ConformanceHost, PolicyRef, Scene } from './contract.js';
import { createRequest, keyFor, signal, type ConformanceCase } from './kit.js';

/** A case of the H1b aggregation table (proposal 7.4), for hosts with several approvers. */
const multi = (c: Omit<ConformanceCase, 'contract'>): ConformanceCase => ({
  ...c,
  contract: 'approval-record',
  needs: [...new Set(['multiApproval' as const, ...(c.needs ?? [])])],
});

const sorted = (values: readonly string[]) => [...values].sort();

/**
 * A scene with one open operation whose request resolves under `pick`'s policy, and a
 * way to answer it as anyone. The default request key is one per actor and answer.
 */
async function multiRequest(host: ConformanceHost, pick: (scene: Scene) => PolicyRef, existing?: Scene) {
  const scene = existing ?? (await host.setup());
  const { operationId } = await host.openOperation({ tenantId: scene.tenantId, actor: scene.requester, value: '2027-02-10' });
  const request = createRequest(scene, operationId, { policy: pick(scene) });
  const port = host.approvals(scene.tenantId);
  const created = await port.create(request, keyFor(request), signal());
  if (created.status !== 'created') throw new Error(`Expected the request to be created, got ${JSON.stringify(created)}`);
  const { requestId } = created;
  const answer = (actor: string, value: 'approve' | 'reject', requestKey = `${requestId}:${actor}:${value}`) =>
    host.answer({ tenantId: scene.tenantId, actor, requestId, answer: value, requestKey });
  /** The decision events of this request, as `[result]`. */
  const results = async () =>
    (await host.decisionEvents(scene.tenantId))
      .filter((event) => event.decision.requestId === requestId)
      .map((event) => event.decision.result);
  const pending = async (label: string) => {
    assert.deepEqual(await port.query(requestId, signal()), { status: 'pending' }, label);
    assert.deepEqual(await results(), [], `${label}: no decision event while pending`);
    assert.equal(await host.receipt(scene.tenantId, requestId), undefined, `${label}: no receipt while pending`);
  };
  const receipt = async () => {
    const found = await host.receipt(scene.tenantId, requestId);
    assert.ok(found, 'the ended request has a receipt');
    return found;
  };
  return { scene, port, request, requestId, answer, results, pending, receipt };
}

const recorded = { status: 'recorded', replayed: false } as const;
const accepted = (result: 'approved' | 'rejected') => ({ status: 'accepted', result, replayed: false }) as const;

/** H-B01: ALL and ANY within one request, as the host aggregates them (proposal 7.4). */
export const multiApprovalCases: readonly ConformanceCase[] = [
  multi({
    id: 'approval.all-approve',
    covers: ['H-B01', 'H-A01', 'H-A13'],
    title: 'under ALL the request stays pending until every assignee approves, then ends once with every answer',
    async run(host) {
      const { scene, port, requestId, answer, results, pending, receipt } = await multiRequest(host, (s) => s.allPolicy);
      assert.deepEqual(await answer(scene.approver, 'approve'), recorded);
      await pending('after the first approval');
      assert.deepEqual(await answer(scene.secondApprover, 'approve'), accepted('approved'));
      assert.deepEqual(await results(), ['approved']);
      const record = await receipt();
      assert.equal(record.result, 'approved');
      assert.equal(record.mode, 'all');
      assert.deepEqual(sorted(record.assignees), sorted([scene.approver, scene.secondApprover]));
      assert.deepEqual(record.decisions, [
        { actor: scene.approver, answer: 'approve' },
        { actor: scene.secondApprover, answer: 'approve' },
      ]);
      const [event] = await host.decisionEvents(scene.tenantId);
      assert.deepEqual(await port.query(requestId, signal()), { status: 'terminal', decision: event!.decision });
    },
  }),
  multi({
    id: 'approval.all-reject',
    covers: ['H-B01', 'H-A01'],
    title: 'under ALL one rejection ends the request as rejected, before or after other approvals',
    async run(host) {
      const late = await multiRequest(host, (s) => s.allPolicy);
      assert.deepEqual(await late.answer(late.scene.approver, 'approve'), recorded);
      assert.deepEqual(await late.answer(late.scene.secondApprover, 'reject'), accepted('rejected'));
      assert.deepEqual(await late.results(), ['rejected']);

      const first = await multiRequest(host, (s) => s.allPolicy);
      assert.deepEqual(await first.answer(first.scene.approver, 'reject'), accepted('rejected'));
      assert.deepEqual(await first.answer(first.scene.secondApprover, 'approve'), { status: 'closed', result: 'rejected' });
      assert.deepEqual(await first.results(), ['rejected']);
      assert.equal((await first.receipt()).decisions.length, 1, 'the closed answer is not recorded');
    },
  }),
  multi({
    id: 'approval.any-approve',
    covers: ['H-B01', 'H-A01'],
    title: 'under ANY the first approval ends the request as approved; later answers are closed',
    async run(host) {
      const { scene, answer, results, receipt } = await multiRequest(host, (s) => s.anyPolicy);
      assert.deepEqual(await answer(scene.secondApprover, 'approve'), accepted('approved'));
      assert.deepEqual(await answer(scene.approver, 'reject'), { status: 'closed', result: 'approved' });
      assert.deepEqual(await results(), ['approved']);
      const record = await receipt();
      assert.equal(record.mode, 'any');
      assert.deepEqual(record.decisions, [{ actor: scene.secondApprover, answer: 'approve' }]);
    },
  }),
  multi({
    id: 'approval.any-reject',
    covers: ['H-B01', 'H-A01'],
    title: 'under ANY a rejection waits for the others: everyone rejecting rejects, a later approval approves',
    async run(host) {
      const rejecting = await multiRequest(host, (s) => s.anyPolicy);
      assert.deepEqual(await rejecting.answer(rejecting.scene.approver, 'reject'), recorded);
      await rejecting.pending('after one rejection');
      assert.deepEqual(await rejecting.answer(rejecting.scene.secondApprover, 'reject'), accepted('rejected'));
      assert.deepEqual(await rejecting.results(), ['rejected']);

      const approving = await multiRequest(host, (s) => s.anyPolicy);
      assert.deepEqual(await approving.answer(approving.scene.approver, 'reject'), recorded);
      assert.deepEqual(await approving.answer(approving.scene.secondApprover, 'approve'), accepted('approved'));
      assert.deepEqual(await approving.results(), ['approved']);
      assert.deepEqual((await approving.receipt()).decisions, [
        { actor: approving.scene.approver, answer: 'reject' },
        { actor: approving.scene.secondApprover, answer: 'approve' },
      ]);
    },
  }),
  multi({
    id: 'approval.duplicate-approvers',
    covers: ['H-B01', 'H-A06'],
    title: 'an approver listed twice is one assignee with one answer',
    async run(host) {
      const { scene, answer, results, pending, receipt } = await multiRequest(host, (s) => s.duplicatePolicy);
      assert.deepEqual(await answer(scene.approver, 'approve'), recorded);
      assert.deepEqual(await answer(scene.approver, 'approve', 'again'), { status: 'conflict' }, 'one answer per assignee');
      await pending('the duplicate does not count twice');
      assert.deepEqual(await answer(scene.secondApprover, 'approve'), accepted('approved'), 'two assignees, not three');
      assert.deepEqual(await results(), ['approved']);
      assert.deepEqual(sorted((await receipt()).assignees), sorted([scene.approver, scene.secondApprover]));
    },
  }),
  multi({
    id: 'approval.assignment-fixed',
    covers: ['H-B01', 'H-A03', 'H-A08'],
    title: 'a created request keeps its assignees when the approver source changes; a new request uses the new source',
    async run(host) {
      const fixed = await multiRequest(host, (s) => s.allPolicy);
      const { scene } = fixed;
      await host.multiApproval!.setApprovers(scene.tenantId, scene.allPolicy.id, [scene.approver, scene.member]);
      assert.deepEqual(await fixed.port.create(fixed.request, keyFor(fixed.request), signal()), {
        status: 'existing',
        requestId: fixed.requestId,
      });
      assert.equal((await fixed.answer(scene.member, 'approve')).status, 'denied', 'added later: not assigned');
      assert.deepEqual(await fixed.answer(scene.secondApprover, 'approve'), recorded, 'removed later: still assigned');
      assert.deepEqual(await fixed.answer(scene.approver, 'approve'), accepted('approved'));
      assert.deepEqual(sorted((await fixed.receipt()).assignees), sorted([scene.approver, scene.secondApprover]));

      const fresh = await multiRequest(host, (s) => s.allPolicy, scene);
      assert.equal((await fresh.answer(scene.secondApprover, 'approve')).status, 'denied', 'not in the new source');
      assert.deepEqual(await fresh.answer(scene.member, 'approve'), recorded);
    },
  }),
  multi({
    id: 'approval.lapsed-approver',
    covers: ['H-B01', 'H-A03', 'H-A10'],
    title: 'a lapsed assignee is never dropped: ALL waits for expiry, ANY for the others',
    async run(host) {
      const all = await multiRequest(host, (s) => s.allPolicy);
      await host.revoke(all.scene.tenantId, all.scene.secondApprover);
      assert.deepEqual(await all.answer(all.scene.approver, 'approve'), recorded, 'the count stays at two');
      assert.equal((await all.answer(all.scene.secondApprover, 'approve')).status, 'denied');
      await all.pending('ALL with a lapsed assignee');
      await host.clock.advance(all.scene.approvalMs);
      await host.runExpiry();
      assert.deepEqual(await all.results(), ['expired']);
      const expired = await all.receipt();
      assert.deepEqual(sorted(expired.assignees), sorted([all.scene.approver, all.scene.secondApprover]));
      assert.deepEqual(expired.decisions, [{ actor: all.scene.approver, answer: 'approve' }]);

      const rejecting = await multiRequest(host, (s) => s.anyPolicy);
      await host.revoke(rejecting.scene.tenantId, rejecting.scene.approver);
      assert.deepEqual(await rejecting.answer(rejecting.scene.secondApprover, 'reject'), recorded, 'never rejected for the lapsed');
      await rejecting.pending('ANY with a lapsed assignee');

      const approving = await multiRequest(host, (s) => s.anyPolicy);
      await host.revoke(approving.scene.tenantId, approving.scene.approver);
      assert.deepEqual(await approving.answer(approving.scene.secondApprover, 'approve'), accepted('approved'));
    },
  }),
  multi({
    id: 'approval.answer-before-lapse',
    covers: ['H-B01'],
    title: 'an answer given before its assignee lapses still counts and stays in the receipt',
    async run(host) {
      const { scene, answer, receipt } = await multiRequest(host, (s) => s.allPolicy);
      assert.deepEqual(await answer(scene.approver, 'approve'), recorded);
      await host.revoke(scene.tenantId, scene.approver);
      assert.deepEqual(await answer(scene.secondApprover, 'approve'), accepted('approved'));
      assert.deepEqual((await receipt()).decisions, [
        { actor: scene.approver, answer: 'approve' },
        { actor: scene.secondApprover, answer: 'approve' },
      ]);
    },
  }),
  multi({
    id: 'approval.last-answer-race',
    covers: ['H-B01', 'H-A06'],
    title: 'answers sent at once end the request exactly once, with the result the table gives in either order',
    async run(host) {
      const both = await multiRequest(host, (s) => s.allPolicy);
      const outcomes = await Promise.all([
        both.answer(both.scene.approver, 'approve'),
        both.answer(both.scene.secondApprover, 'approve'),
      ]);
      assert.deepEqual(outcomes.map((outcome) => outcome.status).sort(), ['accepted', 'recorded']);
      assert.deepEqual(await both.results(), ['approved']);
      assert.equal((await both.receipt()).decisions.length, 2);

      for (const [pick, result] of [
        [(s: Scene) => s.anyPolicy, 'approved'],
        [(s: Scene) => s.allPolicy, 'rejected'],
      ] as const) {
        const mixed = await multiRequest(host, pick);
        await Promise.all([
          mixed.answer(mixed.scene.approver, 'approve'),
          mixed.answer(mixed.scene.secondApprover, 'reject'),
        ]);
        assert.deepEqual(await mixed.results(), [result], `approve and reject at once under ${(await mixed.receipt()).mode}`);
      }
    },
  }),
  multi({
    id: 'approval.last-answer-expiry',
    covers: ['H-B01', 'H-A06', 'H-A10'],
    title: 'the last answer at the due time is closed as expired, and the earlier answers stay',
    async run(host) {
      const { scene, answer, results, receipt } = await multiRequest(host, (s) => s.allPolicy);
      assert.deepEqual(await answer(scene.approver, 'approve'), recorded);
      await host.clock.advance(scene.approvalMs);
      assert.deepEqual(await answer(scene.secondApprover, 'approve'), { status: 'closed', result: 'expired' });
      assert.deepEqual(await results(), ['expired']);
      assert.deepEqual((await receipt()).decisions, [{ actor: scene.approver, answer: 'approve' }]);
    },
  }),
  multi({
    id: 'approval.partial-cancel',
    covers: ['H-B01', 'H-A01', 'H-A10'],
    title: 'a task cancel or a port cancel ends a partly answered request as canceled and keeps its answers',
    async run(host) {
      const task = await multiRequest(host, (s) => s.allPolicy);
      assert.deepEqual(await task.answer(task.scene.approver, 'approve'), recorded);
      assert.deepEqual(
        await host.cancelTask({ tenantId: task.scene.tenantId, actor: task.scene.requester, requestId: task.requestId }),
        { status: 'canceled' },
      );
      assert.deepEqual(await task.answer(task.scene.secondApprover, 'approve'), { status: 'closed', result: 'canceled' });
      assert.deepEqual(await task.results(), ['canceled']);
      assert.deepEqual((await task.receipt()).decisions, [{ actor: task.scene.approver, answer: 'approve' }]);

      const draflow = await multiRequest(host, (s) => s.anyPolicy);
      assert.deepEqual(await draflow.answer(draflow.scene.approver, 'reject'), recorded);
      assert.deepEqual(await draflow.port.cancel(draflow.requestId, 'cancel-' + draflow.requestId, signal()), {
        status: 'canceled',
      });
      assert.deepEqual(await draflow.results(), ['canceled']);
      assert.deepEqual((await draflow.receipt()).decisions, [{ actor: draflow.scene.approver, answer: 'reject' }]);
    },
  }),
  multi({
    id: 'approval.multi-answer-faults',
    covers: ['H-B01', 'H-A05'],
    title: 'a stopped answer, partial or final, is neither lost after commit nor applied twice',
    needs: ['faults'],
    async run(host) {
      const { scene, answer, results, pending } = await multiRequest(host, (s) => s.allPolicy);
      host.faults!.arm('afterCommit');
      await assert.rejects(answer(scene.approver, 'approve'));
      assert.deepEqual(await answer(scene.approver, 'approve'), { status: 'recorded', replayed: true });
      await pending('a partial answer whose response was lost');

      host.faults!.arm('beforeCommit');
      await assert.rejects(answer(scene.secondApprover, 'approve'));
      await pending('a final answer that stopped before commit');
      host.faults!.arm('afterCommit');
      await assert.rejects(answer(scene.secondApprover, 'approve'));
      assert.deepEqual(await answer(scene.secondApprover, 'approve'), { status: 'accepted', result: 'approved', replayed: true });
      assert.deepEqual(await results(), ['approved'], 'one decision event');
    },
  }),
];
