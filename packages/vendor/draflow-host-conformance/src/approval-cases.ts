import assert from 'node:assert/strict';
import type { ConformanceHost } from './contract.js';
import {
  approvedRequest,
  createRequest,
  keyFor,
  pendingRequest,
  signal,
  type ConformanceCase,
} from './kit.js';

const approval = (c: Omit<ConformanceCase, 'contract'>): ConformanceCase => ({ ...c, contract: 'approval-record' });

const answerAs = (host: ConformanceHost, tenantId: string, requestId: string, actor: string, requestKey: string) =>
  host.answer({ tenantId, actor, requestId, answer: 'approve', requestKey });

/** The approval record contract (proposal 7.2 to 7.8), as the host side of ADR 0003. */
export const approvalCases: readonly ConformanceCase[] = [
  approval({
    id: 'approval.create-idempotent',
    covers: ['H-A05', 'H-A08'],
    title: 'create is idempotent by key, refuses another request under the same key, and a new operation is a new request',
    async run(host) {
      const { scene, request, requestId } = await pendingRequest(host);
      const port = host.approvals(scene.tenantId);
      assert.deepEqual(await port.create(request, keyFor(request), signal()), { status: 'existing', requestId });
      assert.deepEqual(await port.create({ ...request, runId: 'run-redrive', nodeId: 'other' }, keyFor(request), signal()), {
        status: 'existing',
        requestId,
      }, 'run and node are for tracing only');
      const changed = await port.create({ ...request, policyRevision: request.policyRevision + 1 }, keyFor(request), signal());
      assert.equal(changed.status, 'conflict', 'the same key with other content is a conflict');
      assert.deepEqual(await port.query(requestId, signal()), { status: 'pending' });

      const again = await host.openOperation({ tenantId: scene.tenantId, actor: scene.requester, value: '2027-03-01' });
      const second = createRequest(scene, again.operationId);
      const created = await port.create(second, keyFor(second), signal());
      assert.equal(created.status, 'created', 'a new operation gets a new request');
      assert.notEqual('requestId' in created && created.requestId, requestId);
    },
  }),
  approval({
    id: 'approval.create-refusals',
    covers: ['H-A02', 'H-A03'],
    title:
      'create refuses no approver, a set with the requester, two approvers at the H1a level, an unknown policy, operation or step, and another tenant',
    async run(host) {
      const scene = await host.setup();
      const { operationId } = await host.openOperation({ tenantId: scene.tenantId, actor: scene.requester, value: '2027-02-10' });
      const port = host.approvals(scene.tenantId);
      const refused = async (label: string, overrides: Parameters<typeof createRequest>[2]) => {
        const request = createRequest(scene, operationId, overrides);
        const outcome = await port.create(request, keyFor(request) + ':' + label, signal());
        assert.equal(outcome.status, 'rejected', `${label}: ${JSON.stringify(outcome)}`);
      };
      await refused('empty resolver', { policy: scene.emptyPolicy });
      await refused('requester among the approvers', { policy: scene.groupSelfPolicy });
      if (!host.multiApproval) {
        await refused('two approvers under ALL', { policy: scene.allPolicy });
        await refused('two approvers under ANY', { policy: scene.anyPolicy });
      }
      await refused('unknown policy', { policy: { id: 'no-such-policy', revision: 1 } });
      await refused('old policy revision', { policy: { ...scene.policy, revision: scene.policy.revision + 1 } });
      await refused('unknown operation', { operationId: 'no-such-operation' });
      await refused('unknown step', { approvalStepId: 'no-such-step' });
      await refused('another tenant', { tenantId: scene.foreign.tenantId });
      const request = createRequest(scene, operationId);
      assert.equal((await port.create(request, keyFor(request), signal())).status, 'created', 'refusals leave nothing behind');
    },
  }),
  approval({
    id: 'approval.self-approval',
    covers: ['H-A03'],
    title: 'a policy that resolves to the requester is refused by default',
    async run(host) {
      const scene = await host.setup();
      const { operationId } = await host.openOperation({ tenantId: scene.tenantId, actor: scene.requester, value: '2027-02-10' });
      const request = createRequest(scene, operationId, { policy: scene.selfPolicy });
      const outcome = await host.approvals(scene.tenantId).create(request, keyFor(request), signal());
      assert.equal(outcome.status, 'rejected');
    },
  }),
  approval({
    id: 'approval.approve',
    covers: ['H-A01', 'H-A13'],
    title: 'an approval ends the task once, with a full receipt, one decision event and the same decision on query',
    async run(host) {
      const { scene, operationId, requestId, receipt } = await approvedRequest(host);
      const record = await host.record(scene.tenantId);
      assert.deepEqual(
        { ...receipt, receiptId: undefined, decidedAt: undefined },
        {
          receiptId: undefined,
          requestId,
          tenantId: scene.tenantId,
          resourceType: record.resourceType,
          resourceId: record.resourceId,
          purpose: receipt.purpose,
          operationId,
          approvalStepId: scene.approvalStepId,
          occurrence: 1,
          subjectContentVersion: record.subjectContentVersion,
          definitionId: scene.policy.id,
          definitionRevision: scene.policy.revision,
          result: 'approved',
          decidedAt: undefined,
          mode: 'single',
          assignees: [scene.approver],
          decisions: [{ actor: scene.approver, answer: 'approve' }],
        },
      );
      assert.ok(receipt.purpose.length > 0 && receipt.receiptId.length > 0);
      const events = await host.decisionEvents(scene.tenantId);
      assert.equal(events.length, 1);
      const [event] = events;
      assert.equal(event!.organization, scene.tenantId);
      assert.deepEqual(event!.decision, {
        requestId,
        operationId,
        approvalStepId: scene.approvalStepId,
        occurrence: 1,
        result: 'approved',
        decidedAt: receipt.decidedAt,
        recordRef: receipt.receiptId,
      });
      assert.deepEqual(await host.approvals(scene.tenantId).query(requestId, signal()), {
        status: 'terminal',
        decision: event!.decision,
      });
    },
  }),
  approval({
    id: 'approval.reject',
    covers: ['H-A01'],
    title: 'a rejection ends the task as rejected, with its receipt and decision event',
    async run(host) {
      const { scene, requestId } = await pendingRequest(host);
      const outcome = await host.answer({
        tenantId: scene.tenantId,
        actor: scene.approver,
        requestId,
        answer: 'reject',
        requestKey: 'reject-' + requestId,
      });
      assert.deepEqual(outcome, { status: 'accepted', result: 'rejected', replayed: false });
      assert.equal((await host.receipt(scene.tenantId, requestId))?.result, 'rejected');
      const events = await host.decisionEvents(scene.tenantId);
      assert.deepEqual(events.map((event) => event.decision.result), ['rejected']);
    },
  }),
  approval({
    id: 'approval.terminal-immutable',
    covers: ['H-A01', 'H-A06'],
    title: 'a resend returns the stored answer; another answer or the same key with another answer is a conflict',
    async run(host) {
      const { scene, requestId, receipt } = await approvedRequest(host);
      const base = { tenantId: scene.tenantId, actor: scene.approver, requestId };
      assert.deepEqual(await host.answer({ ...base, answer: 'approve', requestKey: 'answer-' + requestId }), {
        status: 'accepted',
        result: 'approved',
        replayed: true,
      });
      assert.deepEqual(await host.answer({ ...base, answer: 'reject', requestKey: 'answer-' + requestId }), {
        status: 'conflict',
      });
      assert.deepEqual(await host.answer({ ...base, answer: 'reject', requestKey: 'second-' + requestId }), {
        status: 'conflict',
      });
      assert.deepEqual(await host.receipt(scene.tenantId, requestId), receipt, 'the receipt never changes');
      assert.equal((await host.decisionEvents(scene.tenantId)).length, 1);
    },
  }),
  approval({
    id: 'approval.answer-authorization',
    covers: ['H-A03', 'X-02'],
    title: 'another tenant, an unassigned member, the requester and a revoked approver cannot answer',
    async run(host) {
      const { scene, requestId } = await pendingRequest(host);
      const denied = async (label: string, tenantId: string, actor: string) => {
        const outcome = await answerAs(host, tenantId, requestId, actor, `${label}-${requestId}`);
        assert.equal(outcome.status, 'denied', `${label}: ${JSON.stringify(outcome)}`);
      };
      await denied('foreign user', scene.tenantId, scene.foreign.user);
      await denied('foreign tenant', scene.foreign.tenantId, scene.foreign.user);
      await denied('unassigned', scene.tenantId, scene.member);
      await denied('requester', scene.tenantId, scene.requester);
      await host.revoke(scene.tenantId, scene.approver);
      await denied('revoked', scene.tenantId, scene.approver);
      assert.deepEqual(await host.approvals(scene.tenantId).query(requestId, signal()), { status: 'pending' });
      assert.deepEqual(await host.decisionEvents(scene.tenantId), []);
      assert.equal(await host.receipt(scene.tenantId, requestId), undefined);
    },
  }),
  approval({
    id: 'approval.expiry',
    covers: ['H-A01', 'H-A06', 'H-A10'],
    title: 'at the due time expiry wins over an answer, and the sweep expires overdue tasks once',
    async run(host) {
      const { scene, requestId, createdAt } = await pendingRequest(host);
      await host.clock.advance(createdAt + scene.approvalMs - host.clock.now());
      const late = await answerAs(host, scene.tenantId, requestId, scene.approver, 'late-' + requestId);
      assert.deepEqual(late, { status: 'closed', result: 'expired' }, 'never approved once due');
      assert.equal((await host.receipt(scene.tenantId, requestId))?.result, 'expired');

      const other = await host.openOperation({ tenantId: scene.tenantId, actor: scene.requester, value: '2027-02-11' });
      const request = createRequest(scene, other.operationId);
      const created = await host.approvals(scene.tenantId).create(request, keyFor(request), signal());
      assert.equal(created.status, 'created');
      const second = 'requestId' in created ? created.requestId : '';
      await host.clock.advance(scene.approvalMs - 1);
      await host.runExpiry();
      assert.deepEqual(await host.approvals(scene.tenantId).query(second, signal()), { status: 'pending' }, 'not before');
      // The sweep stopped for a while: overdue tasks are still expired when it runs again.
      await host.clock.advance(scene.approvalMs);
      await host.runExpiry();
      await host.runExpiry();
      const events = await host.decisionEvents(scene.tenantId);
      assert.deepEqual(
        events.map((event) => [event.decision.requestId, event.decision.result]),
        [
          [requestId, 'expired'],
          [second, 'expired'],
        ],
      );
    },
  }),
  approval({
    id: 'approval.task-cancel',
    covers: ['H-A01'],
    title: 'an authorized task cancel ends the task as canceled; others cannot cancel it',
    async run(host) {
      const { scene, requestId } = await pendingRequest(host);
      const denied = await host.cancelTask({ tenantId: scene.tenantId, actor: scene.member, requestId });
      assert.equal(denied.status, 'denied');
      assert.deepEqual(await host.cancelTask({ tenantId: scene.tenantId, actor: scene.requester, requestId }), {
        status: 'canceled',
      });
      assert.deepEqual(await host.cancelTask({ tenantId: scene.tenantId, actor: scene.requester, requestId }), {
        status: 'alreadyTerminal',
        result: 'canceled',
      });
      const late = await answerAs(host, scene.tenantId, requestId, scene.approver, 'late-' + requestId);
      assert.deepEqual(late, { status: 'closed', result: 'canceled' });
      assert.deepEqual((await host.decisionEvents(scene.tenantId)).map((event) => event.decision.result), ['canceled']);
    },
  }),
  approval({
    id: 'approval.port-cancel',
    covers: ['H-A01', 'H-A10'],
    title: "Draflow's cancel is idempotent by key and reports a decision that came first",
    async run(host) {
      const { scene, requestId } = await pendingRequest(host);
      const port = host.approvals(scene.tenantId);
      assert.deepEqual(await port.cancel(requestId, 'cancel-1', signal()), { status: 'canceled' });
      assert.deepEqual(await port.cancel(requestId, 'cancel-1', signal()), { status: 'canceled' }, 'a resend');
      assert.equal((await host.decisionEvents(scene.tenantId)).length, 1);

      const approved = await approvedRequest(host);
      const events = await host.decisionEvents(approved.scene.tenantId);
      assert.deepEqual(await host.approvals(approved.scene.tenantId).cancel(approved.requestId, 'cancel-2', signal()), {
        status: 'alreadyTerminal',
        decision: events[0]!.decision,
      });
      assert.equal((await host.receipt(approved.scene.tenantId, approved.requestId))?.result, 'approved');
    },
  }),
  approval({
    id: 'approval.concurrent-answers',
    covers: ['H-A06'],
    title: 'two answers at once, or an answer racing a cancel, end the task exactly once',
    async run(host) {
      const { scene, requestId } = await pendingRequest(host);
      const outcomes = await Promise.all([
        answerAs(host, scene.tenantId, requestId, scene.approver, 'first-' + requestId),
        answerAs(host, scene.tenantId, requestId, scene.approver, 'second-' + requestId),
      ]);
      assert.deepEqual(outcomes.map((outcome) => outcome.status).sort(), ['accepted', 'conflict']);
      assert.equal((await host.decisionEvents(scene.tenantId)).length, 1);

      const race = await pendingRequest(host);
      const [answered, canceled] = await Promise.all([
        answerAs(host, race.scene.tenantId, race.requestId, race.scene.approver, 'race-' + race.requestId),
        host.approvals(race.scene.tenantId).cancel(race.requestId, 'cancel-race', signal()),
      ]);
      const events = await host.decisionEvents(race.scene.tenantId);
      assert.equal(events.length, 1, 'one terminal result');
      const result = events[0]!.decision.result;
      assert.equal(answered.status === 'accepted', result === 'approved');
      assert.equal(canceled.status === 'canceled', result === 'canceled');
    },
  }),
  approval({
    id: 'approval.tenant-isolation',
    covers: ['H-A03', 'X-02'],
    title: "another tenant's port cannot see or cancel a request",
    async run(host) {
      const { scene, requestId } = await pendingRequest(host);
      const foreign = host.approvals(scene.foreign.tenantId);
      assert.deepEqual(await foreign.query(requestId, signal()), { status: 'unknown' });
      await foreign.cancel(requestId, 'foreign-cancel', signal()).then(
        (outcome) => assert.fail(`another tenant canceled the request: ${JSON.stringify(outcome)}`),
        () => undefined,
      );
      assert.deepEqual(await host.approvals(scene.tenantId).query(requestId, signal()), { status: 'pending' });
      assert.equal(await host.receipt(scene.foreign.tenantId, requestId), undefined);
    },
  }),
  approval({
    id: 'approval.decision-redelivery',
    covers: ['H-A05', 'H-A10'],
    title: 'decision events keep their ID when read again, so a redelivery is the same event',
    async run(host) {
      const { scene } = await approvedRequest(host);
      const first = await host.decisionEvents(scene.tenantId);
      const again = await host.decisionEvents(scene.tenantId);
      assert.deepEqual(again, first);
      assert.equal(new Set(first.map((event) => event.eventId)).size, first.length);
    },
  }),
  approval({
    id: 'approval.answer-faults',
    covers: ['H-A05'],
    title: 'an answer that stops before commit leaves nothing; one whose response is lost is not applied twice',
    needs: ['faults'],
    async run(host) {
      const { scene, requestId } = await pendingRequest(host);
      host.faults!.arm('beforeCommit');
      await assert.rejects(answerAs(host, scene.tenantId, requestId, scene.approver, 'a-' + requestId));
      assert.deepEqual(await host.decisionEvents(scene.tenantId), []);
      assert.deepEqual(await host.approvals(scene.tenantId).query(requestId, signal()), { status: 'pending' });

      host.faults!.arm('afterCommit');
      await assert.rejects(answerAs(host, scene.tenantId, requestId, scene.approver, 'b-' + requestId));
      assert.deepEqual(await answerAs(host, scene.tenantId, requestId, scene.approver, 'b-' + requestId), {
        status: 'accepted',
        result: 'approved',
        replayed: true,
      });
      assert.equal((await host.decisionEvents(scene.tenantId)).length, 1);
    },
  }),
  approval({
    id: 'approval.expiry-faults',
    covers: ['H-A05', 'H-A10'],
    title: 'an expiry sweep that stops before commit expires nothing; one that stops after commit is not repeated',
    needs: ['faults'],
    async run(host) {
      const { scene, requestId, createdAt } = await pendingRequest(host);
      await host.clock.advance(createdAt + scene.approvalMs - host.clock.now());
      host.faults!.arm('beforeCommit');
      await assert.rejects(host.runExpiry());
      assert.deepEqual(await host.approvals(scene.tenantId).query(requestId, signal()), { status: 'pending' });
      assert.deepEqual(await host.decisionEvents(scene.tenantId), []);

      host.faults!.arm('afterCommit');
      await assert.rejects(host.runExpiry());
      await host.runExpiry();
      const events = await host.decisionEvents(scene.tenantId);
      assert.deepEqual(events.map((event) => event.decision.result), ['expired'], 'expired once');
      assert.equal((await host.receipt(scene.tenantId, requestId))?.result, 'expired');
    },
  }),
  approval({
    id: 'approval.create-faults',
    covers: ['H-A05'],
    title: 'a create that stops before commit can be sent again; one whose response is lost returns the same request',
    needs: ['faults'],
    async run(host) {
      const scene = await host.setup();
      const port = host.approvals(scene.tenantId);
      const { operationId } = await host.openOperation({ tenantId: scene.tenantId, actor: scene.requester, value: '2027-02-10' });
      const request = createRequest(scene, operationId);
      host.faults!.arm('beforeCommit');
      await assert.rejects(port.create(request, keyFor(request), signal()));
      host.faults!.arm('afterCommit');
      await assert.rejects(port.create(request, keyFor(request), signal()));
      const again = await port.create(request, keyFor(request), signal());
      assert.equal(again.status, 'existing', 'the request the lost response named');
      assert.deepEqual(await port.create(request, keyFor(request), signal()), again);
    },
  }),
];
