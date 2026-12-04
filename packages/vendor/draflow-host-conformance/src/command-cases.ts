import assert from 'node:assert/strict';
import type { ConformanceHost, PortCommand, Scene } from './contract.js';
import { approvedRequest, pendingRequest, signal, type ConformanceCase } from './kit.js';

const command = (c: Omit<ConformanceCase, 'contract'>): ConformanceCase => ({
  ...c,
  contract: 'host-command',
  needs: ['commands', ...(c.needs ?? [])],
});

const send = (host: ConformanceHost, scene: Scene, sent: Omit<PortCommand, 'input'> & { input?: PortCommand['input'] }) =>
  host.commands!.port(scene.tenantId).execute({ input: {}, ...sent }, signal());

const apply = (host: ConformanceHost, scene: Scene, operationId: string, commandId = 'apply-' + operationId) =>
  send(host, scene, { type: 'apply', commandId, operationId });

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

/**
 * Business commands Draflow runs through its command port (ADR 0004 §2, I1a plan D-I3 to
 * D-I5): no actor, no record version, stored outcomes under the command ID.
 */
export const commandCases: readonly ConformanceCase[] = [
  command({
    id: 'command.apply',
    covers: ['D-I3', 'D-I4', 'X-03'],
    title: 'apply commits an approved operation without an actor; a resend and a lookup return the stored outcome',
    async run(host) {
      const { scene, operationId } = await approvedRequest(host, '2027-02-15');
      const before = await host.record(scene.tenantId);
      const first = await apply(host, scene, operationId, 'apply-1');
      assert.deepEqual(first, { status: 'succeeded', data: { recordVersion: before.recordVersion + 1 }, replayed: false });
      const after = await host.record(scene.tenantId);
      assert.equal(after.subject, '2027-02-15');
      assert.equal(after.subjectContentVersion, before.subjectContentVersion + 1);
      const replayed = { ...first, replayed: true };
      assert.deepEqual(await apply(host, scene, operationId, 'apply-1'), replayed);
      assert.deepEqual(await host.commands!.port(scene.tenantId).result({ type: 'apply', commandId: 'apply-1' }, signal()), replayed);
      assert.deepEqual(await send(host, scene, { type: 'apply', commandId: 'apply-1', operationId, input: { extra: true } }), {
        status: 'refused',
        reason: 'conflict',
      });
      const other = await apply(host, scene, operationId, 'apply-2');
      assert.deepEqual(other, { status: 'refused', reason: 'already_committed' });
      assert.equal((await host.businessEvents(scene.tenantId)).length, 1, 'applied once');
    },
  }),
  command({
    id: 'command.apply-without-version',
    covers: ['D-I4'],
    title: 'apply checks the subject, not the record version: an edit of another field does not stop it',
    async run(host) {
      const { scene, operationId } = await approvedRequest(host);
      const { recordVersion } = await host.record(scene.tenantId);
      const edited = await host.edit({ tenantId: scene.tenantId, actor: scene.member, field: 'note', value: 'n', expectedRecordVersion: recordVersion });
      assert.equal(edited.status, 'saved');
      assert.equal((await apply(host, scene, operationId)).status, 'succeeded');
    },
  }),
  command({
    id: 'command.apply-refusals',
    covers: ['D-I4', 'I-02', 'X-01'],
    title: 'apply refuses an unapproved operation, a changed subject and a requester who lost access, changing nothing',
    async run(host) {
      const pending = await pendingRequest(host);
      await unchanged(host, pending.scene, async () => {
        assert.deepEqual(await apply(host, pending.scene, pending.operationId), { status: 'refused', reason: 'not_approved' });
      });

      const stale = await approvedRequest(host);
      const { recordVersion } = await host.record(stale.scene.tenantId);
      await host.edit({
        tenantId: stale.scene.tenantId,
        actor: stale.scene.member,
        field: 'subject',
        value: '2027-02-01',
        expectedRecordVersion: recordVersion,
      });
      await unchanged(host, stale.scene, async () => {
        assert.deepEqual(await apply(host, stale.scene, stale.operationId), { status: 'refused', reason: 'stale_subject' });
      });

      const revoked = await approvedRequest(host);
      await host.revoke(revoked.scene.tenantId, revoked.scene.requester);
      await unchanged(host, revoked.scene, async () => {
        assert.deepEqual(await apply(host, revoked.scene, revoked.operationId), { status: 'refused', reason: 'forbidden' });
      });
      // A refusal is final and stored: the same command returns it again.
      assert.deepEqual(await apply(host, revoked.scene, revoked.operationId), { status: 'refused', reason: 'forbidden' });
    },
  }),
  command({
    id: 'command.close',
    covers: ['D-I3', 'I-01'],
    title: 'close ends an operation with its decision; closing again succeeds, and an applied operation is refused',
    async run(host) {
      const { scene, operationId, requestId } = await pendingRequest(host);
      await host.answer({ tenantId: scene.tenantId, actor: scene.approver, requestId, answer: 'reject', requestKey: 'reject-' + requestId });
      const closed = await send(host, scene, { type: 'close', commandId: 'close-1', operationId, input: { reason: 'rejected' } });
      assert.deepEqual(closed, { status: 'succeeded', data: {}, replayed: false });
      assert.deepEqual(await send(host, scene, { type: 'close', commandId: 'close-1', operationId, input: { reason: 'rejected' } }), {
        ...closed,
        replayed: true,
      });
      assert.equal(
        (await send(host, scene, { type: 'close', commandId: 'close-2', operationId, input: { reason: 'rejected' } })).status,
        'succeeded',
        'an operation already closed',
      );
      assert.deepEqual(await apply(host, scene, operationId), { status: 'refused', reason: 'operation_canceled' });
      assert.equal((await host.businessEvents(scene.tenantId)).length, 1, 'closed once');

      const applied = await approvedRequest(host);
      assert.equal((await apply(host, applied.scene, applied.operationId)).status, 'succeeded');
      assert.deepEqual(
        await send(host, applied.scene, { type: 'close', commandId: 'close-3', operationId: applied.operationId, input: { reason: 'canceled' } }),
        { status: 'refused', reason: 'already_committed' },
      );
    },
  }),
  command({
    id: 'command.close-mismatch',
    covers: ['D-I3', 'X-01'],
    title: 'close refuses a reason the request did not end with, and a request still pending, changing nothing',
    async run(host) {
      const { scene, operationId } = await pendingRequest(host);
      await unchanged(host, scene, async () => {
        const outcome = await send(host, scene, { type: 'close', commandId: 'close-pending', operationId, input: { reason: 'rejected' } });
        assert.equal(outcome.status, 'refused');
      });
      const approved = await approvedRequest(host);
      await unchanged(host, approved.scene, async () => {
        const outcome = await send(host, approved.scene, {
          type: 'close',
          commandId: 'close-approved',
          operationId: approved.operationId,
          input: { reason: 'expired' },
        });
        assert.equal(outcome.status, 'refused');
      });
      assert.equal((await apply(host, approved.scene, approved.operationId)).status, 'succeeded');
    },
  }),
  command({
    id: 'command.record',
    covers: ['D-I5', 'I-03'],
    title: 'record keeps an outside result of an applied operation without changing the resource, once per command',
    async run(host) {
      const { scene, operationId } = await approvedRequest(host);
      const record = { type: 'record', commandId: 'calendar-1', operationId, input: { target: 'calendar', status: 'reflected', reference: 'evt-1' } };
      await unchanged(host, scene, async () => {
        assert.equal((await send(host, scene, record)).status, 'refused', 'not applied yet');
      });
      assert.deepEqual(await host.commands!.reflections(scene.tenantId, operationId), []);

      assert.equal((await apply(host, scene, operationId)).status, 'succeeded');
      const before = await host.record(scene.tenantId);
      const again = { ...record, commandId: 'calendar-2' };
      assert.deepEqual(await send(host, scene, again), { status: 'succeeded', data: {}, replayed: false });
      assert.deepEqual(await send(host, scene, again), { status: 'succeeded', data: {}, replayed: true });
      assert.deepEqual(await host.record(scene.tenantId), before, 'the resource is not committed again');
      const saved = await host.commands!.reflections(scene.tenantId, operationId);
      assert.equal(saved.length, 1);
      assert.deepEqual({ ...saved[0], recordedAt: 0 }, { commandId: 'calendar-2', target: 'calendar', status: 'reflected', reference: 'evt-1', recordedAt: 0 });
      assert.deepEqual(await send(host, scene, { ...again, input: { target: 'calendar', status: 'failed' } }), {
        status: 'refused',
        reason: 'conflict',
      });
    },
  }),
  command({
    id: 'command.faults',
    covers: ['D-I3', 'X-04', 'I-02'],
    needs: ['faults'],
    title: 'a command that stops before commit can be sent again; one whose response is lost is found by lookup and applied once',
    async run(host) {
      const { scene, operationId } = await approvedRequest(host);
      const port = host.commands!.port(scene.tenantId);
      host.faults!.arm('beforeCommit');
      await assert.rejects(apply(host, scene, operationId, 'apply-faults'));
      assert.deepEqual(await port.result({ type: 'apply', commandId: 'apply-faults' }, signal()), { status: 'unknown' });
      host.faults!.arm('afterCommit');
      await assert.rejects(apply(host, scene, operationId, 'apply-faults'));
      const found = await port.result({ type: 'apply', commandId: 'apply-faults' }, signal());
      assert.equal(found.status, 'succeeded');
      assert.deepEqual(await apply(host, scene, operationId, 'apply-faults'), found);
      assert.equal((await host.businessEvents(scene.tenantId)).length, 1, 'applied once');

      const other = await approvedRequest(host);
      host.faults!.arm('receiptLookup');
      assert.deepEqual(await apply(host, other.scene, other.operationId, 'apply-retry'), { status: 'retryable' });
      assert.deepEqual(await host.commands!.port(other.scene.tenantId).result({ type: 'apply', commandId: 'apply-retry' }, signal()), {
        status: 'unknown',
      });
      assert.equal((await apply(host, other.scene, other.operationId, 'apply-retry')).status, 'succeeded');
    },
  }),
  command({
    id: 'command.unknown',
    covers: ['D-I3', 'X-02'],
    title: 'an unknown command type, operation or tenant is refused; a command never sent is unknown',
    async run(host) {
      const { scene, operationId } = await approvedRequest(host);
      const before = await host.record(scene.tenantId);
      assert.equal((await send(host, scene, { type: 'delete', commandId: 'x-1', operationId })).status, 'refused');
      assert.equal((await send(host, scene, { type: 'apply', commandId: 'x-2', operationId: 'no-such-operation' })).status, 'refused');
      const foreign = host.commands!.port(scene.foreign.tenantId);
      assert.equal((await foreign.execute({ type: 'apply', commandId: 'x-3', operationId, input: {} }, signal())).status, 'refused');
      assert.deepEqual(await host.commands!.port(scene.tenantId).result({ type: 'apply', commandId: 'never' }, signal()), { status: 'unknown' });
      assert.deepEqual(await host.record(scene.tenantId), before, 'nothing applied');
    },
  }),
];
