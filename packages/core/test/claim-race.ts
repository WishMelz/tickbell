import { expect, vi } from 'vitest';
import { RemindersRepository, type CoreAppBundle, type DbAdapter } from '../src/index';

// Hold the due snapshot, edit through the real service, then let the stale tick resume.
// Running the same interleaving against both adapters also checks batch atomicity/ordering.
export async function checkClaimAfterEdit(bundle: CoreAppBundle, db: DbAdapter, sentTitles: string[]) {
  const now = Date.UTC(2026, 8, 21, 12);
  const ch = await bundle.channels.create({ name: 'audit', enabled: true, type: 'webhook', config: { url: 'https://api.day.app/test' } });
  const input = { title: 'before', timezone: 'UTC', scheduledLocal: '2026-09-21T12:00', channelIds: [ch.id] };
  const [edit, pause, move] = await Promise.all(['edit', 'pause', 'move'].map((title) => bundle.reminders.create({ ...input, title })));
  const findDue = RemindersRepository.prototype.findDue;
  const read = vi.spyOn(RemindersRepository.prototype, 'findDue').mockImplementationOnce(async function (this: RemindersRepository, time, limit) {
    const snapshot = await findDue.call(this, time, limit);
    await bundle.reminders.update(edit!.id, { ...input, title: 'edited' });
    await bundle.reminders.disable(pause!.id, now);
    await bundle.reminders.update(move!.id, { ...input, title: 'moved', scheduledLocal: '2026-09-21T12:01' });
    return snapshot;
  });
  try {
    expect((await bundle.scheduler.runTick(now)).claimedDeliveries).toBe(0);
    expect(await db.first({ sql: 'SELECT (SELECT COUNT(*) FROM deliveries) AS logs, (SELECT COUNT(*) FROM delivery_receipts) AS receipts' })).toEqual({ logs: 0, receipts: 0 });
    await bundle.scheduler.runTick(now + 1000);
    await bundle.scheduler.runTick(now + 60_000);
    await bundle.scheduler.runTick(now + 61_000);
    expect(sentTitles).toEqual(['edited', 'moved']);
  } finally {
    read.mockRestore();
  }
}
