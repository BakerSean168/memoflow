package top.bakersean.memoflow;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.junit.Test;
import top.bakersean.memoflow.ScheduledNotificationCoordinator.FireResult;
import top.bakersean.memoflow.ScheduledNotificationCoordinator.ReminderInput;
import top.bakersean.memoflow.ScheduledNotificationCoordinator.ScheduledReminder;
import top.bakersean.memoflow.ScheduledNotificationCoordinator.StoreSnapshot;
import top.bakersean.memoflow.ScheduledNotificationCoordinator.ValidationException;

/**
 * JVM tests for {@link ScheduledNotificationCoordinator} (#1689): atomic replacement, identity
 * isolation, cancellation, boot recovery, stale/expired misfire prevention, and JSON snapshot
 * persistence.
 */
public class ScheduledNotificationCoordinatorTest {

  private static final String ID_A = "IdentityId_alpha";
  private static final String ID_B = "IdentityId_beta";

  private static final class InMemoryStore implements ScheduledNotificationCoordinator.Store {
    String persistedJson = null;
    boolean failSave;

    @Override
    public StoreSnapshot load() {
      return ScheduledNotificationCoordinator.decodeSnapshot(persistedJson);
    }

    @Override
    public void save(StoreSnapshot snapshot) {
      if (failSave) throw new IllegalStateException("disk full");
      persistedJson = ScheduledNotificationCoordinator.encodeSnapshot(snapshot);
    }
  }

  private static final class FakeAlarmDriver implements ScheduledNotificationCoordinator.AlarmDriver {
    final Map<String, ScheduledReminder> armed = new LinkedHashMap<>();
    boolean failNextSchedule;
    boolean failCancel;
    final List<String> cancelLog = new ArrayList<>();

    static String key(String identityId, String businessId) {
      return identityId + "\u0000" + businessId;
    }

    @Override
    public void schedule(ScheduledReminder reminder) {
      armed.put(key(reminder.identityId, reminder.businessId), reminder);
      if (failNextSchedule) {
        failNextSchedule = false;
        throw new IllegalStateException("alarm limit");
      }
    }

    @Override
    public void cancel(String identityId, String businessId) {
      if (failCancel) throw new IllegalStateException("OEM cancellation failed");
      String k = key(identityId, businessId);
      armed.remove(k);
      cancelLog.add(k);
    }
  }

  private static final class FakeDispatcher
    implements ScheduledNotificationCoordinator.NotificationDispatcher {
    final List<ScheduledReminder> shown = new ArrayList<>();
    boolean allowShow = true;

    @Override
    public boolean showScheduled(ScheduledReminder reminder) {
      if (!allowShow) return false;
      shown.add(reminder);
      return true;
    }
  }

  private static final class MutableClock implements ScheduledNotificationCoordinator.Clock {
    long now;

    MutableClock(long now) {
      this.now = now;
    }

    @Override
    public long nowMillis() {
      return now;
    }
  }

  private static final class Harness {
    final InMemoryStore store = new InMemoryStore();
    final FakeAlarmDriver alarms = new FakeAlarmDriver();
    final FakeDispatcher dispatcher = new FakeDispatcher();
    final MutableClock clock = new MutableClock(1_000_000_000L);
    final ScheduledNotificationCoordinator coordinator = new ScheduledNotificationCoordinator(
      store,
      alarms,
      dispatcher,
      clock
    );
  }

  @Test
  public void replacesFutureSchedulesAtomicallyAndWithdrawsWithEmptyArray() throws Exception {
    Harness h = new Harness();
    long t1 = h.clock.now + 60_000L;
    long t2 = h.clock.now + 120_000L;
    long past = h.clock.now - 1_000L;

    h.coordinator.replaceScheduled(
      ID_A,
      Arrays.asList(
        new ReminderInput("b1", "  First  ", "  Body one  ", t1),
        new ReminderInput("b2", "Second", "Body two", t2),
        new ReminderInput("b_past", "Past", "Ignored past", past)
      )
    );

    assertEquals(2, h.alarms.armed.size());
    ScheduledReminder armedB1 = h.alarms.armed.get(FakeAlarmDriver.key(ID_A, "b1"));
    assertNotNull(armedB1);
    assertEquals("First", armedB1.title);
    assertEquals("Body one", armedB1.body);
    assertEquals(t1, armedB1.at);
    assertFalse(h.alarms.armed.containsKey(FakeAlarmDriver.key(ID_A, "b_past")));

    // Invalid second item must reject atomically without touching existing armed schedules.
    try {
      h.coordinator.replaceScheduled(
        ID_A,
        Arrays.asList(
          new ReminderInput("b3", "Third", "Body three", t2 + 60_000L),
          new ReminderInput("bad id!", "Bad", "Body", t2 + 60_000L)
        )
      );
      fail("expected ValidationException");
    } catch (ValidationException expected) {
      assertEquals("INVALID_PAYLOAD", expected.code);
    }

    assertEquals(2, h.alarms.armed.size());
    assertTrue(h.alarms.armed.containsKey(FakeAlarmDriver.key(ID_A, "b1")));
    assertTrue(h.alarms.armed.containsKey(FakeAlarmDriver.key(ID_A, "b2")));

    // Replace with subset removes omitted b2 and updates b1 with a newer generation.
    long oldB1Gen = armedB1.generation;
    long t1Updated = t1 + 30_000L;
    h.coordinator.replaceScheduled(
      ID_A,
      Collections.singletonList(new ReminderInput("b1", "Updated", "Body updated", t1Updated))
    );
    assertEquals(1, h.alarms.armed.size());
    ScheduledReminder updatedB1 = h.alarms.armed.get(FakeAlarmDriver.key(ID_A, "b1"));
    assertNotNull(updatedB1);
    assertTrue(updatedB1.generation > oldB1Gen);
    assertEquals(t1Updated, updatedB1.at);
    assertTrue(h.alarms.cancelLog.contains(FakeAlarmDriver.key(ID_A, "b2")));

    // Empty array withdraws remaining schedules for the identity.
    h.coordinator.replaceScheduled(ID_A, Collections.emptyList());
    assertEquals(0, h.alarms.armed.size());
    assertEquals(0, h.store.load().reminders.size());
  }

  @Test
  public void isolatesSchedulesByIdentityAcrossReplaceAndCancel() throws Exception {
    Harness h = new Harness();
    long tA = h.clock.now + 60_000L;
    long tB = h.clock.now + 90_000L;

    h.coordinator.replaceScheduled(
      ID_A,
      Arrays.asList(
        new ReminderInput("shared_biz", "A1", "Body A1", tA),
        new ReminderInput("only_a", "A2", "Body A2", tA + 10_000L)
      )
    );
    h.coordinator.replaceScheduled(
      ID_B,
      Collections.singletonList(new ReminderInput("shared_biz", "B1", "Body B1", tB))
    );

    assertEquals(3, h.alarms.armed.size());

    // Replacing A with empty array leaves B intact.
    h.coordinator.replaceScheduled(ID_A, Collections.emptyList());
    assertEquals(1, h.alarms.armed.size());
    assertTrue(h.alarms.armed.containsKey(FakeAlarmDriver.key(ID_B, "shared_biz")));

    // Re-add A, then cancel(A, shared_biz) leaves B's shared_biz and A's only_a intact.
    h.coordinator.replaceScheduled(
      ID_A,
      Arrays.asList(
        new ReminderInput("shared_biz", "A1", "Body A1", tA),
        new ReminderInput("only_a", "A2", "Body A2", tA + 10_000L)
      )
    );
    h.coordinator.cancel(ID_A, "shared_biz");
    assertFalse(h.alarms.armed.containsKey(FakeAlarmDriver.key(ID_A, "shared_biz")));
    assertTrue(h.alarms.armed.containsKey(FakeAlarmDriver.key(ID_A, "only_a")));
    assertTrue(h.alarms.armed.containsKey(FakeAlarmDriver.key(ID_B, "shared_biz")));

    // cancelAllForIdentity(A) leaves B intact.
    h.coordinator.cancelAllForIdentity(ID_A);
    assertEquals(1, h.alarms.armed.size());
    assertTrue(h.alarms.armed.containsKey(FakeAlarmDriver.key(ID_B, "shared_biz")));
  }

  @Test
  public void preventsStaleCancelledEarlyDuplicateAndExpiredMisfires() throws Exception {
    Harness h = new Harness();
    long t1 = h.clock.now + 60_000L;
    h.coordinator.replaceScheduled(
      ID_A,
      Collections.singletonList(new ReminderInput("b1", "Title 1", "Body 1", t1))
    );
    ScheduledReminder gen1 = h.alarms.armed.get(FakeAlarmDriver.key(ID_A, "b1"));
    assertNotNull(gen1);

    // Replace with newer generation.
    long t2 = h.clock.now + 120_000L;
    h.coordinator.replaceScheduled(
      ID_A,
      Collections.singletonList(new ReminderInput("b1", "Title 2", "Body 2", t2))
    );
    ScheduledReminder gen2 = h.alarms.armed.get(FakeAlarmDriver.key(ID_A, "b1"));
    assertNotNull(gen2);

    // Stale gen1 alarm fires at t1 -> ignored without removing gen2.
    h.clock.now = t1;
    assertEquals(
      FireResult.STALE_GENERATION,
      h.coordinator.onAlarmFired(ID_A, "b1", gen1.generation, gen1.at)
    );
    assertEquals(0, h.dispatcher.shown.size());
    assertEquals(1, h.store.load().reminders.size());

    // Early gen2 alarm fires well before t2 -> re-armed, not shown.
    assertEquals(
      FireResult.EARLY_RESCHEDULED,
      h.coordinator.onAlarmFired(ID_A, "b1", gen2.generation, gen2.at)
    );
    assertEquals(0, h.dispatcher.shown.size());
    assertEquals(1, h.store.load().reminders.size());

    // Valid gen2 alarm fires slightly after t2 (within Doze lag) -> shown once, duplicate ignored.
    h.clock.now = t2 + 10_000L;
    assertEquals(
      FireResult.SHOWN,
      h.coordinator.onAlarmFired(ID_A, "b1", gen2.generation, gen2.at)
    );
    assertEquals(1, h.dispatcher.shown.size());
    assertEquals("Title 2", h.dispatcher.shown.get(0).title);
    assertEquals(0, h.store.load().reminders.size());
    assertEquals(
      FireResult.MISSING,
      h.coordinator.onAlarmFired(ID_A, "b1", gen2.generation, gen2.at)
    );
    assertEquals(1, h.dispatcher.shown.size());

    // Expired alarm beyond MAX_DELIVERY_LAG_MS is discarded without showing.
    long t3 = h.clock.now + 60_000L;
    h.coordinator.replaceScheduled(
      ID_A,
      Collections.singletonList(new ReminderInput("b3", "Title 3", "Body 3", t3))
    );
    ScheduledReminder gen3 = h.alarms.armed.get(FakeAlarmDriver.key(ID_A, "b3"));
    assertNotNull(gen3);
    h.clock.now = t3 + ScheduledNotificationCoordinator.MAX_DELIVERY_LAG_MS + 1L;
    assertEquals(
      FireResult.EXPIRED_DISCARDED,
      h.coordinator.onAlarmFired(ID_A, "b3", gen3.generation, gen3.at)
    );
    assertEquals(1, h.dispatcher.shown.size());
    assertEquals(0, h.store.load().reminders.size());
  }

  @Test
  public void restoresFutureSchedulesOnBootAndPrunesExpiredOnes() throws Exception {
    Harness h = new Harness();
    long tSoon = h.clock.now + 30_000L;
    long tLater = h.clock.now + 120_000L;
    h.coordinator.replaceScheduled(
      ID_A,
      Collections.singletonList(new ReminderInput("soon", "Soon", "Body soon", tSoon))
    );
    h.coordinator.replaceScheduled(
      ID_B,
      Collections.singletonList(new ReminderInput("later", "Later", "Body later", tLater))
    );

    // Simulate process restart / reboot after tSoon passed while tLater is still in the future.
    FakeAlarmDriver rebootedAlarms = new FakeAlarmDriver();
    MutableClock rebootClock = new MutableClock(tSoon + 5_000L);
    ScheduledNotificationCoordinator rebooted = new ScheduledNotificationCoordinator(
      h.store,
      rebootedAlarms,
      h.dispatcher,
      rebootClock
    );

    int restoredCount = rebooted.rescheduleAllOnBoot();
    assertEquals(1, restoredCount);
    assertEquals(1, rebootedAlarms.armed.size());
    assertFalse(rebootedAlarms.armed.containsKey(FakeAlarmDriver.key(ID_A, "soon")));
    assertTrue(rebootedAlarms.armed.containsKey(FakeAlarmDriver.key(ID_B, "later")));
    assertEquals(1, h.store.load().reminders.size());
  }

  @Test
  public void decodesCorruptedSnapshotsGracefully() {
    StoreSnapshot empty = ScheduledNotificationCoordinator.decodeSnapshot("{not valid json");
    assertEquals(1L, empty.nextGeneration);
    assertTrue(empty.reminders.isEmpty());

    String mixed =
      "{\"nextGeneration\":5,\"items\":[" +
      "{\"identityId\":\"id_1\",\"businessId\":\"bad id\",\"title\":\"t\",\"body\":\"b\",\"at\":9999999999,\"generation\":2}," +
      "{\"identityId\":\"id_1\",\"businessId\":\"good_1\",\"title\":\"Valid\",\"body\":\"Body\",\"at\":9999999999,\"generation\":7}" +
      "]}";
    StoreSnapshot decoded = ScheduledNotificationCoordinator.decodeSnapshot(mixed);
    assertEquals(1, decoded.reminders.size());
    assertEquals("good_1", decoded.reminders.get(0).businessId);
    assertEquals(8L, decoded.nextGeneration);
  }

  @Test
  public void rollsBackFailedReplacementAndRejectsUnpersistedChanges() throws Exception {
    Harness h = new Harness();
    long at = h.clock.now + 60000L;
    h.coordinator.replaceScheduled(ID_A, Collections.singletonList(new ReminderInput("b1", "A", "B", at)));
    String before = h.store.persistedJson;
    h.alarms.failNextSchedule = true;
    try {
      h.coordinator.replaceScheduled(ID_A, Collections.singletonList(new ReminderInput("b1", "A", "B", at + 1)));
      fail("expected schedule failure");
    } catch (ScheduledNotificationCoordinator.ScheduleException error) {
      assertEquals("ALARM_SCHEDULE_FAILED", error.code);
    }
    assertEquals(before, h.store.persistedJson);
    assertEquals(at, h.alarms.armed.get(FakeAlarmDriver.key(ID_A, "b1")).at);
    h.store.failSave = true;
    try {
      h.coordinator.replaceScheduled(ID_A, Collections.emptyList());
      fail("expected persistence failure");
    } catch (ScheduledNotificationCoordinator.ScheduleException error) {
      assertEquals("PERSISTENCE_FAILED", error.code);
    }
    assertEquals(1, h.alarms.armed.size());
  }

  @Test
  public void failedPlatformCancellationCannotResurrectRevokedReminders() throws Exception {
    Harness h = new Harness();
    long at = h.clock.now + 60000L;
    h.coordinator.replaceScheduled(ID_A, Collections.singletonList(new ReminderInput("b1", "A", "B", at)));
    ScheduledReminder old = h.store.load().reminders.get(0);
    h.alarms.failCancel = true;
    try {
      h.coordinator.cancelAllForIdentity(ID_A);
      fail("expected cancellation failure");
    } catch (ScheduledNotificationCoordinator.ScheduleException error) {
      assertEquals("ALARM_CANCEL_FAILED", error.code);
    }
    h.clock.now = at;
    assertEquals(FireResult.MISSING, h.coordinator.onAlarmFired(ID_A, "b1", old.generation, at));
    assertTrue(h.dispatcher.shown.isEmpty());
  }
}
