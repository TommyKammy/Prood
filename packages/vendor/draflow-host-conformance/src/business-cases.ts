import assert from 'node:assert/strict';
import type { ConformanceHost, ExecuteCommand, Scene } from './contract.js';
import { approvedRequest, createRequest, keyFor, pendingRequest, signal, type ConformanceCase } from './kit.js';

const business = (c: Omit<ConformanceCase, 'contract'>): ConformanceCase => ({ ...c, contract: 'business-update' });

const applyAs = async (
  host: ConformanceHost,
  scene: Scene,
  operationId: string,
  commandId: string,
  extra: Partial<ExecuteCommand> = {},
) => {
  const { recordVersion } = await host.record(scene.tenantId);
  return host.execute({
    tenantId: scene.tenantId,
    actor: scene.requester,
    commandId,
    operationId,
    expectedRecordVersion: recordVersion,
    ...extra,
  });
};

/** Checks that a refused command changed nothing a business user could see. */
async function unchanged(host: ConformanceHost, scene: Scene, run: () => Promise<unknown>) {
  const record = await host.record(scene.tenantId);
  const events = await host.businessEvents(scene.tenantId);
  const decisions = await host.decisionEvents(scene.tenantId);
  await run();
  assert.deepEqual(await host.record(scene.tenantId), record, 'the record is unchanged');
  assert.deepEqual(await host.businessEvents(scene.tenantId), events, 'no business event');
  assert.deepEqual(await host.decisionEvents(scene.tenantId), decisions, 'no decision event');
}

/** The business update contract (proposal chapter 9), with the Phase 8.3 receipt contract. */
export const businessCases: readonly ConformanceCase[] = [
  business({
    id: 'business.apply-approved',
    covers: ['8.3', 'X-04'],
    title: 'an approved operation commits the update, the operation and one complete outbox event together',
    async run(host) {
      const { scene, operationId, receipt } = await approvedRequest(host, '2027-02-15');
      const before = await host.record(scene.tenantId);
      const outcome = await applyAs(host, scene, operationId, 'apply-1', { receiptRef: receipt.receiptId });
      assert.deepEqual(outcome, { status: 'committed', recordVersion: before.recordVersion + 1, replayed: false });
      const after = await host.record(scene.tenantId);
      assert.equal(after.subject, '2027-02-15');
      assert.equal(after.subjectContentVersion, before.subjectContentVersion + 1);
      const events = await host.businessEvents(scene.tenantId);
      assert.equal(events.length, 1);
      const [event] = events;
      assert.equal(event!.tenantId, scene.tenantId);
      assert.equal(event!.resourceType, after.resourceType);
      assert.equal(event!.resourceId, after.resourceId);
      assert.equal(event!.recordVersion, after.recordVersion);
      assert.equal(event!.operationId, operationId);
      assert.equal(event!.causationId, 'apply-1');
      for (const field of ['eventId', 'eventType', 'correlationId'] as const)
        assert.ok(typeof event![field] === 'string' && event![field].length > 0, field);
      assert.ok(Number.isInteger(event!.eventSchemaVersion) && event!.eventSchemaVersion > 0);
      assert.ok(Number.isFinite(event!.occurredAt));
    },
  }),
  business({
    id: 'business.idempotent-command',
    covers: ['8.3', 'X-03'],
    title: 'a resend returns the stored result before any version check; other input or another command never commits twice',
    async run(host) {
      const { scene, operationId } = await approvedRequest(host);
      const { recordVersion } = await host.record(scene.tenantId);
      const command = {
        tenantId: scene.tenantId,
        actor: scene.requester,
        commandId: 'apply-1',
        operationId,
        expectedRecordVersion: recordVersion,
      };
      const first = await host.execute(command);
      assert.equal(first.status, 'committed');
      // The record has moved on, so the resend's expected version is stale: it still gets its result.
      assert.deepEqual(await host.execute(command), { ...first, replayed: true });
      assert.deepEqual(await host.execute({ ...command, expectedRecordVersion: recordVersion + 5 }), {
        status: 'rejected',
        reason: 'conflict',
      });
      const latest = await host.record(scene.tenantId);
      const other = { ...command, commandId: 'apply-2', expectedRecordVersion: latest.recordVersion };
      assert.deepEqual(await host.execute(other), { status: 'rejected', reason: 'already_committed' });
      assert.equal((await host.businessEvents(scene.tenantId)).length, 1);
      assert.equal((await host.record(scene.tenantId)).recordVersion, recordVersion + 1);
    },
  }),
  business({
    id: 'business.requires-approval',
    covers: ['H-A03', 'X-01'],
    title: 'without its own approved receipt an operation is refused, whatever receipt the caller names',
    async run(host) {
      const pending = await pendingRequest(host);
      const { scene } = pending;
      await unchanged(host, scene, async () => {
        assert.deepEqual(await applyAs(host, scene, pending.operationId, 'pending'), {
          status: 'rejected',
          reason: 'not_approved',
        });
        assert.deepEqual(await applyAs(host, scene, pending.operationId, 'forged', { receiptRef: 'forged-receipt' }), {
          status: 'rejected',
          reason: 'receipt_mismatch',
        });
      });
      const bare = await host.openOperation({ tenantId: scene.tenantId, actor: scene.requester, value: '2027-02-11' });
      await unchanged(host, scene, async () => {
        assert.deepEqual(await applyAs(host, scene, bare.operationId, 'bare'), {
          status: 'rejected',
          reason: 'missing_receipt',
        });
      });

      const other = await approvedRequest(host);
      const plain = await host.openOperation({ tenantId: other.scene.tenantId, actor: other.scene.requester, value: '2027-02-12' });
      await unchanged(host, other.scene, async () => {
        assert.deepEqual(
          await applyAs(host, other.scene, plain.operationId, 'borrowed', { receiptRef: other.receipt.receiptId }),
          { status: 'rejected', reason: 'receipt_mismatch' },
          "another operation's receipt",
        );
      });

      const rejected = await pendingRequest(host);
      await host.answer({
        tenantId: rejected.scene.tenantId,
        actor: rejected.scene.approver,
        requestId: rejected.requestId,
        answer: 'reject',
        requestKey: 'reject-' + rejected.requestId,
      });
      await unchanged(host, rejected.scene, async () => {
        assert.deepEqual(await applyAs(host, rejected.scene, rejected.operationId, 'rejected'), {
          status: 'rejected',
          reason: 'not_approved',
        });
      });
    },
  }),
  business({
    id: 'business.stale-version',
    covers: ['8.3', 'H-A07'],
    title: 'an unrelated edit refuses a stale expected version, and the approval still applies with the current one',
    async run(host) {
      const { scene, operationId } = await approvedRequest(host);
      const { recordVersion } = await host.record(scene.tenantId);
      const edited = await host.edit({
        tenantId: scene.tenantId,
        actor: scene.member,
        field: 'note',
        value: 'checked with the vendor',
        expectedRecordVersion: recordVersion,
      });
      assert.equal(edited.status, 'saved');
      await unchanged(host, scene, async () => {
        const old = {
          tenantId: scene.tenantId,
          actor: scene.requester,
          commandId: 'old',
          operationId,
          expectedRecordVersion: recordVersion,
        };
        assert.deepEqual(await host.execute(old), { status: 'rejected', reason: 'stale_version' });
      });
      const outcome = await applyAs(host, scene, operationId, 'fresh');
      assert.equal(outcome.status, 'committed', 'a note does not change what was approved');
      assert.equal((await host.record(scene.tenantId)).note, 'checked with the vendor');
    },
  }),
  business({
    id: 'business.stale-subject',
    covers: ['H-A07'],
    title: 'a change to the approved subject refuses the old approval and keeps the person’s edit',
    async run(host) {
      const { scene, operationId } = await approvedRequest(host, '2027-02-15');
      const { recordVersion } = await host.record(scene.tenantId);
      await host.edit({
        tenantId: scene.tenantId,
        actor: scene.member,
        field: 'subject',
        value: '2027-02-01',
        expectedRecordVersion: recordVersion,
      });
      await unchanged(host, scene, async () => {
        assert.deepEqual(await applyAs(host, scene, operationId, 'apply'), { status: 'rejected', reason: 'stale_subject' });
      });
      assert.equal((await host.record(scene.tenantId)).subject, '2027-02-01');
    },
  }),
  business({
    id: 'business.cancel-first',
    covers: ['H-A09', '8.3'],
    title: 'a cancel that commits first refuses the update and leaves the approval record as it was',
    async run(host) {
      const { scene, operationId, requestId, receipt } = await approvedRequest(host);
      const cancel = {
        tenantId: scene.tenantId,
        actor: scene.requester,
        commandId: 'cancel-1',
        operationId,
        reason: 'withdrawn' as const,
      };
      assert.deepEqual(await host.cancelOperation(cancel), { status: 'canceled', replayed: false });
      assert.deepEqual(await host.cancelOperation(cancel), { status: 'canceled', replayed: true });
      await unchanged(host, scene, async () => {
        assert.deepEqual(await applyAs(host, scene, operationId, 'apply'), {
          status: 'rejected',
          reason: 'operation_canceled',
        });
      });
      assert.deepEqual(await host.receipt(scene.tenantId, requestId), receipt);
    },
  }),
  business({
    id: 'business.commit-first',
    covers: ['H-A09'],
    title: 'an update that commits first makes a later cancel report alreadyCommitted and change nothing',
    async run(host) {
      const { scene, operationId, requestId, receipt } = await approvedRequest(host);
      assert.equal((await applyAs(host, scene, operationId, 'apply')).status, 'committed');
      await unchanged(host, scene, async () => {
        const cancel = {
          tenantId: scene.tenantId,
          actor: scene.requester,
          commandId: 'cancel',
          operationId,
          reason: 'withdrawn' as const,
        };
        assert.deepEqual(await host.cancelOperation(cancel), { status: 'alreadyCommitted' });
      });
      assert.deepEqual(await host.receipt(scene.tenantId, requestId), receipt);
    },
  }),
  business({
    id: 'business.close-by-decision',
    covers: ['H-A01', 'H-A09'],
    title:
      'a rejection closes its operation only when the request really ended that way; a withdrawal cancels the pending request',
    async run(host) {
      const approved = await approvedRequest(host);
      await unchanged(host, approved.scene, async () => {
        assert.deepEqual(
          await host.cancelOperation({
            tenantId: approved.scene.tenantId,
            actor: approved.scene.approver,
            commandId: 'claim-rejected',
            operationId: approved.operationId,
            reason: 'rejected',
          }),
          { status: 'rejected', reason: 'receipt_mismatch' },
        );
      });

      const rejected = await pendingRequest(host);
      const { scene } = rejected;
      const { tenantId, approver } = scene;
      await host.answer({ tenantId, actor: approver, requestId: rejected.requestId, answer: 'reject', requestKey: 'r' });
      const close = { tenantId, actor: approver, commandId: 'close', operationId: rejected.operationId, reason: 'rejected' as const };
      assert.deepEqual(await host.cancelOperation(close), { status: 'canceled', replayed: false });

      const withdrawn = await pendingRequest(host);
      assert.equal(
        (
          await host.cancelOperation({
            tenantId: withdrawn.scene.tenantId,
            actor: withdrawn.scene.member,
            commandId: 'not-mine',
            operationId: withdrawn.operationId,
            reason: 'withdrawn',
          })
        ).status,
        'rejected',
        'only the requester withdraws',
      );
      assert.deepEqual(
        await host.cancelOperation({
          tenantId: withdrawn.scene.tenantId,
          actor: withdrawn.scene.requester,
          commandId: 'withdraw',
          operationId: withdrawn.operationId,
          reason: 'withdrawn',
        }),
        { status: 'canceled', replayed: false },
      );
      const events = await host.decisionEvents(withdrawn.scene.tenantId);
      assert.deepEqual(
        events.map((event) => [event.decision.requestId, event.decision.result]),
        [[withdrawn.requestId, 'canceled']],
        'the pending request ends with the operation, and Draflow hears of it',
      );
    },
  }),
  business({
    id: 'business.cancel-faults',
    covers: ['H-A05', 'H-A09'],
    title: 'a withdrawal whose response is lost is saved whole, with the overdue request it expired, and a resend replays it',
    needs: ['faults'],
    async run(host) {
      const { scene, operationId, requestId, createdAt } = await pendingRequest(host);
      await host.clock.advance(createdAt + scene.approvalMs - host.clock.now());
      const withdraw = {
        tenantId: scene.tenantId,
        actor: scene.requester,
        commandId: 'withdraw',
        operationId,
        reason: 'withdrawn' as const,
      };
      host.faults!.arm('afterCommit');
      await assert.rejects(host.cancelOperation(withdraw));
      assert.deepEqual(
        await host.commandResult({ tenantId: scene.tenantId, actor: scene.requester, commandType: 'cancel', commandId: 'withdraw' }),
        { status: 'canceled', replayed: true },
      );
      assert.deepEqual(await host.cancelOperation(withdraw), { status: 'canceled', replayed: true });
      const decisions = await host.decisionEvents(scene.tenantId);
      assert.deepEqual(decisions.map((event) => [event.decision.requestId, event.decision.result]), [[requestId, 'expired']]);
      const events = await host.businessEvents(scene.tenantId);
      assert.deepEqual(events.map((event) => [event.operationId, event.causationId]), [[operationId, 'withdraw']]);
    },
  }),
  business({
    id: 'business.authorization',
    covers: ['8.3', 'X-02'],
    title: 'another tenant and a revoked user are refused, and a revoked user cannot fetch a stored result',
    async run(host) {
      const { scene, operationId } = await approvedRequest(host);
      await unchanged(host, scene, async () => {
        const { recordVersion } = await host.record(scene.tenantId);
        const base = { commandId: 'outsider', operationId, expectedRecordVersion: recordVersion };
        assert.deepEqual(await host.execute({ ...base, tenantId: scene.tenantId, actor: scene.foreign.user }), {
          status: 'rejected',
          reason: 'forbidden',
        });
        assert.equal(
          (await host.execute({ ...base, tenantId: scene.foreign.tenantId, actor: scene.foreign.user })).status,
          'rejected',
          'the operation is not in the other tenant',
        );
      });
      const committed = await applyAs(host, scene, operationId, 'apply');
      assert.equal(committed.status, 'committed');
      const fetch = {
        tenantId: scene.tenantId,
        actor: scene.requester,
        commandType: 'execute' as const,
        commandId: 'apply',
      };
      assert.deepEqual(await host.commandResult(fetch), { ...committed, replayed: true });
      await host.revoke(scene.tenantId, scene.requester);
      assert.deepEqual(await host.commandResult(fetch), { status: 'rejected', reason: 'forbidden' });
      const { recordVersion } = await host.record(scene.tenantId);
      const resend = {
        tenantId: scene.tenantId,
        actor: scene.requester,
        commandId: 'apply',
        operationId,
        expectedRecordVersion: recordVersion - 1,
      };
      assert.deepEqual(await host.execute(resend), { status: 'rejected', reason: 'forbidden' }, 'a resend is authorized again');
    },
  }),
  business({
    id: 'business.commit-faults',
    covers: ['H-A05', '8.3'],
    title: 'an update that stops before commit leaves nothing, and one whose response is lost is not applied twice',
    needs: ['faults'],
    async run(host) {
      const { scene, operationId } = await approvedRequest(host);
      const before = await host.record(scene.tenantId);
      const command = {
        tenantId: scene.tenantId,
        actor: scene.requester,
        commandId: 'apply',
        operationId,
        expectedRecordVersion: before.recordVersion,
      };
      host.faults!.arm('beforeCommit');
      await assert.rejects(host.execute(command));
      assert.deepEqual(await host.record(scene.tenantId), before);
      assert.deepEqual(await host.businessEvents(scene.tenantId), []);

      host.faults!.arm('afterCommit');
      await assert.rejects(host.execute(command));
      assert.deepEqual(await host.execute(command), {
        status: 'committed',
        recordVersion: before.recordVersion + 1,
        replayed: true,
      });
      assert.equal((await host.businessEvents(scene.tenantId)).length, 1);
      assert.equal((await host.record(scene.tenantId)).recordVersion, before.recordVersion + 1);
    },
  }),
  business({
    id: 'business.redrive-after-approval',
    covers: ['H-A08'],
    title: 'after a temporary failure a redrive reuses the request and its approval; a new application is a new request',
    needs: ['faults'],
    async run(host) {
      const { scene, operationId, request, requestId } = await approvedRequest(host);
      host.faults!.arm('receiptLookup');
      await unchanged(host, scene, async () => {
        assert.deepEqual(await applyAs(host, scene, operationId, 'apply'), { status: 'retryable' });
      });
      // The redrive is a new run: it asks for the same request and gets the same one back.
      const port = host.approvals(scene.tenantId);
      assert.deepEqual(await port.create({ ...request, runId: 'run-redrive' }, keyFor(request), signal()), {
        status: 'existing',
        requestId,
      });
      assert.equal((await applyAs(host, scene, operationId, 'apply')).status, 'committed', 'the same command, retried');

      const again = await host.openOperation({ tenantId: scene.tenantId, actor: scene.requester, value: '2027-04-01' });
      const second = createRequest(scene, again.operationId);
      const created = await port.create(second, keyFor(second), signal());
      assert.equal(created.status, 'created');
      assert.equal((await applyAs(host, scene, again.operationId, 'apply-again')).status, 'rejected', 'not approved yet');
    },
  }),
  business({
    id: 'business.port-cancel-closes',
    covers: ['H-A01', 'H-A09', 'H-A10'],
    title:
      "Draflow's cancel closes the open operation, also after a decision it keeps; an applied or closed operation is left as it is",
    async run(host) {
      const closed = async (scene: Scene, operationId: string) => {
        const events = await host.businessEvents(scene.tenantId);
        assert.deepEqual(
          events.filter((event) => event.operationId === operationId).map((event) => event.eventType),
          ['operation.canceled'],
          'closed once',
        );
        assert.deepEqual(await applyAs(host, scene, operationId, 'apply-after-cancel-' + operationId), {
          status: 'rejected',
          reason: 'operation_canceled',
        });
      };

      // A pending request: the cancel ends it and closes its operation.
      const pending = await pendingRequest(host);
      const pendingPort = host.approvals(pending.scene.tenantId);
      assert.deepEqual(await pendingPort.cancel(pending.requestId, 'cancel-pending', signal()), { status: 'canceled' });
      await closed(pending.scene, pending.operationId);

      // After a decision: the decision stays, and the operation still closes. A resend changes nothing.
      for (const answer of ['approve', 'reject'] as const) {
        const decided = await pendingRequest(host);
        const { scene, requestId, operationId } = decided;
        await host.answer({ tenantId: scene.tenantId, actor: scene.approver, requestId, answer, requestKey: answer + requestId });
        const [event] = await host.decisionEvents(scene.tenantId);
        const receipt = await host.receipt(scene.tenantId, requestId);
        const port = host.approvals(scene.tenantId);
        const terminal = { status: 'alreadyTerminal', decision: event!.decision };
        assert.deepEqual(await port.cancel(requestId, 'cancel-' + answer, signal()), terminal, answer);
        await closed(scene, operationId);
        await unchanged(host, scene, async () => {
          assert.deepEqual(await port.cancel(requestId, 'cancel-' + answer, signal()), terminal, 'a resend');
        });
        assert.deepEqual(await host.receipt(scene.tenantId, requestId), receipt, 'the decision is kept');
      }

      // Applied first: the cancel reports the decision and changes nothing.
      const applied = await approvedRequest(host);
      assert.equal(
        (await applyAs(host, applied.scene, applied.operationId, 'apply', { receiptRef: applied.receipt.receiptId })).status,
        'committed',
      );
      await unchanged(host, applied.scene, async () => {
        const outcome = await host.approvals(applied.scene.tenantId).cancel(applied.requestId, 'cancel-applied', signal());
        assert.equal(outcome.status, 'alreadyTerminal');
      });
    },
  }),
];
