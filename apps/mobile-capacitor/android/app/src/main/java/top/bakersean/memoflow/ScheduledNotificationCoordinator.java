package top.bakersean.memoflow;

import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Pure-Java coordinator for persisted scheduled notifications (#1689).
 *
 * <p>All input validation, atomic identity-scoped replacement, cancellation, boot recovery,
 * generation matching, and early/stale misfire prevention live here so they can be exhaustively
 * unit-tested on the JVM without an Android device.
 */
final class ScheduledNotificationCoordinator {

  static final int MAX_REMINDERS_PER_IDENTITY = 200;
  static final int MAX_TOTAL_REMINDERS = 400;
  static final long EARLY_FIRE_TOLERANCE_MS = 5_000L;
  static final long MAX_DELIVERY_LAG_MS = 30L * 60L * 1000L;
  static final long MAX_SAFE_EPOCH_MS = 9_007_199_254_740_991L;
  static final String CODE_INVALID_PAYLOAD = "INVALID_PAYLOAD";
  static final String CODE_PERSISTENCE_FAILED = "PERSISTENCE_FAILED";
  static final String CODE_ALARM_SCHEDULE_FAILED = "ALARM_SCHEDULE_FAILED";
  static final String CODE_ALARM_CANCEL_FAILED = "ALARM_CANCEL_FAILED";

  enum FireResult {
    INVALID,
    MISSING,
    STALE_GENERATION,
    EARLY_RESCHEDULED,
    EARLY_RESCHEDULE_FAILED,
    PERSISTENCE_FAILED,
    EXPIRED_DISCARDED,
    SHOWN,
    SHOW_SKIPPED
  }

  static final class ValidationException extends Exception {
    final String code;

    ValidationException(String code, String message) {
      super(message);
      this.code = code;
    }
  }

  static final class ScheduleException extends Exception {
    final String code;

    ScheduleException(String code, String message) {
      super(message);
      this.code = code;
    }

    ScheduleException(String code, String message, Throwable cause) {
      super(message, cause);
      this.code = code;
    }
  }

  static final class ReminderInput {
    final String businessId;
    final String title;
    final String body;
    final long at;

    ReminderInput(String businessId, String title, String body, long at) {
      this.businessId = businessId;
      this.title = title;
      this.body = body;
      this.at = at;
    }
  }

  static final class ScheduledReminder {
    final String identityId;
    final String businessId;
    final String title;
    final String body;
    final long at;
    final long generation;

    ScheduledReminder(
      String identityId,
      String businessId,
      String title,
      String body,
      long at,
      long generation
    ) {
      this.identityId = identityId;
      this.businessId = businessId;
      this.title = title;
      this.body = body;
      this.at = at;
      this.generation = generation;
    }
  }

  static final class StoreSnapshot {
    final long nextGeneration;
    final List<ScheduledReminder> reminders;

    StoreSnapshot(long nextGeneration, List<ScheduledReminder> reminders) {
      this.nextGeneration = Math.max(1L, nextGeneration);
      this.reminders = Collections.unmodifiableList(new ArrayList<>(reminders));
    }
  }

  interface Store {
    StoreSnapshot load();

    void save(StoreSnapshot snapshot) throws ScheduleException;
  }

  interface AlarmDriver {
    void schedule(ScheduledReminder reminder) throws ScheduleException;

    void cancel(String identityId, String businessId);
  }

  interface NotificationDispatcher {
    boolean showScheduled(ScheduledReminder reminder);
  }

  interface Clock {
    long nowMillis();
  }

  private final Store store;
  private final AlarmDriver alarmDriver;
  private final NotificationDispatcher dispatcher;
  private final Clock clock;
  private final Object lock = new Object();

  ScheduledNotificationCoordinator(
    Store store,
    AlarmDriver alarmDriver,
    NotificationDispatcher dispatcher,
    Clock clock
  ) {
    this.store = store;
    this.alarmDriver = alarmDriver;
    this.dispatcher = dispatcher;
    this.clock = clock;
  }

  static List<ReminderInput> parseReminderInputs(JSONArray remindersArray)
    throws ValidationException {
    if (remindersArray == null) {
      throw new ValidationException(CODE_INVALID_PAYLOAD, "Notification schedule is invalid");
    }
    if (remindersArray.length() > MAX_REMINDERS_PER_IDENTITY) {
      throw new ValidationException(
        CODE_INVALID_PAYLOAD,
        "Notification schedule exceeds maximum size"
      );
    }
    List<ReminderInput> parsed = new ArrayList<>(remindersArray.length());
    for (int index = 0; index < remindersArray.length(); index += 1) {
      Object rawItem = remindersArray.opt(index);
      if (!(rawItem instanceof JSONObject)) {
        throw new ValidationException(
          CODE_INVALID_PAYLOAD,
          "Notification schedule item is invalid"
        );
      }
      JSONObject item = (JSONObject) rawItem;
      String businessId = getStrictString(item, "businessId");
      if (!MobileNotificationPlugin.isValidIdentifier(businessId)) {
        throw new ValidationException(
          CODE_INVALID_PAYLOAD,
          "Notification identifiers are invalid"
        );
      }
      String title = getStrictString(item, "title");
      String body = getStrictString(item, "body");
      if (
        !MobileNotificationPlugin.isValidTitle(title) ||
        !MobileNotificationPlugin.isValidBody(body)
      ) {
        throw new ValidationException(CODE_INVALID_PAYLOAD, "Notification text is invalid");
      }
      long at = parsePositiveEpochMillis(item.opt("at"));
      if (at <= 0L) {
        throw new ValidationException(
          CODE_INVALID_PAYLOAD,
          "Notification schedule time is invalid"
        );
      }
      parsed.add(new ReminderInput(businessId, title.trim(), body.trim(), at));
    }
    return parsed;
  }

  static long parsePositiveEpochMillis(Object rawAt) {
    if (rawAt instanceof Integer || rawAt instanceof Long) {
      long value = ((Number) rawAt).longValue();
      return value > 0L && value <= MAX_SAFE_EPOCH_MS ? value : -1L;
    }
    if (rawAt instanceof Number) {
      double value = ((Number) rawAt).doubleValue();
      if (
        Double.isNaN(value) ||
        Double.isInfinite(value) ||
        value <= 0.0 ||
        value > (double) MAX_SAFE_EPOCH_MS ||
        Math.rint(value) != value
      ) {
        return -1L;
      }
      long rounded = (long) value;
      return rounded > 0L ? rounded : -1L;
    }
    return -1L;
  }

  void replaceScheduled(String identityId, List<ReminderInput> rawInputs)
    throws ValidationException, ScheduleException {
    if (!MobileNotificationPlugin.isValidIdentifier(identityId)) {
      throw new ValidationException(CODE_INVALID_PAYLOAD, "Notification identity is invalid");
    }
    if (rawInputs == null) {
      throw new ValidationException(CODE_INVALID_PAYLOAD, "Notification schedule is invalid");
    }
    if (rawInputs.size() > MAX_REMINDERS_PER_IDENTITY) {
      throw new ValidationException(
        CODE_INVALID_PAYLOAD,
        "Notification schedule exceeds maximum size"
      );
    }

    // Atomic validation: verify every item before mutating persistence or AlarmManager.
    Map<String, ReminderInput> dedupedByBusinessId = new LinkedHashMap<>();
    for (ReminderInput input : rawInputs) {
      if (
        input == null ||
        !MobileNotificationPlugin.isValidIdentifier(input.businessId)
      ) {
        throw new ValidationException(
          CODE_INVALID_PAYLOAD,
          "Notification identifiers are invalid"
        );
      }
      if (
        !MobileNotificationPlugin.isValidTitle(input.title) ||
        !MobileNotificationPlugin.isValidBody(input.body)
      ) {
        throw new ValidationException(CODE_INVALID_PAYLOAD, "Notification text is invalid");
      }
      if (input.at <= 0L || input.at > MAX_SAFE_EPOCH_MS) {
        throw new ValidationException(
          CODE_INVALID_PAYLOAD,
          "Notification schedule time is invalid"
        );
      }
      dedupedByBusinessId.put(
        input.businessId,
        new ReminderInput(input.businessId, input.title.trim(), input.body.trim(), input.at)
      );
    }

    synchronized (lock) {
      long now = clock.nowMillis();
      StoreSnapshot current = safeSnapshot(store.load());
      List<ScheduledReminder> otherIdentities = new ArrayList<>();
      List<ScheduledReminder> previousForIdentity = new ArrayList<>();
      Set<String> previousBusinessIds = new HashSet<>();
      for (ScheduledReminder existing : current.reminders) {
        if (identityId.equals(existing.identityId)) {
          previousForIdentity.add(existing);
          previousBusinessIds.add(existing.businessId);
        } else {
          otherIdentities.add(existing);
        }
      }

      long nextGen = Math.max(1L, current.nextGeneration);
      List<ScheduledReminder> nextForIdentity = new ArrayList<>();
      Set<String> nextBusinessIds = new HashSet<>();
      for (ReminderInput input : dedupedByBusinessId.values()) {
        if (input.at <= now) {
          continue;
        }
        nextBusinessIds.add(input.businessId);
        nextForIdentity.add(
          new ScheduledReminder(
            identityId,
            input.businessId,
            input.title,
            input.body,
            input.at,
            nextGen
          )
        );
        nextGen += 1L;
      }

      if (otherIdentities.size() + nextForIdentity.size() > MAX_TOTAL_REMINDERS) {
        throw new ValidationException(
          CODE_INVALID_PAYLOAD,
          "Notification schedule exceeds total capacity"
        );
      }

      List<ScheduledReminder> updatedAll = new ArrayList<>(
        otherIdentities.size() + nextForIdentity.size()
      );
      updatedAll.addAll(otherIdentities);
      updatedAll.addAll(nextForIdentity);
      saveSnapshot(new StoreSnapshot(nextGen, updatedAll));

      List<ScheduledReminder> cancelledPrevious = new ArrayList<>();
      List<ScheduledReminder> scheduledInCall = new ArrayList<>();
      Set<String> overwrittenBusinessIds = new HashSet<>();
      try {
        for (ScheduledReminder previous : previousForIdentity) {
          if (!nextBusinessIds.contains(previous.businessId)) {
            cancelledPrevious.add(previous);
            alarmDriver.cancel(identityId, previous.businessId);
          }
        }
        for (ScheduledReminder scheduled : nextForIdentity) {
          // FLAG_UPDATE_CURRENT may mutate the old PendingIntent before scheduling throws.
          scheduledInCall.add(scheduled);
          if (previousBusinessIds.contains(scheduled.businessId)) {
            overwrittenBusinessIds.add(scheduled.businessId);
          }
          scheduleAlarm(scheduled);
        }
      } catch (ScheduleException | RuntimeException error) {
        ScheduleException failure = error instanceof ScheduleException
          ? (ScheduleException) error
          : new ScheduleException(
              CODE_ALARM_SCHEDULE_FAILED,
              "Failed to update Android alarms",
              error
            );
        try {
          saveSnapshot(current);
        } catch (ScheduleException rollbackSaveError) {
          failure.addSuppressed(rollbackSaveError);
        }
        for (ScheduledReminder armed : scheduledInCall) {
          if (!previousBusinessIds.contains(armed.businessId)) {
            try {
              alarmDriver.cancel(identityId, armed.businessId);
            } catch (RuntimeException rollbackCancelError) {
              failure.addSuppressed(rollbackCancelError);
            }
          }
        }
        long rollbackNow = clock.nowMillis();
        for (ScheduledReminder previous : previousForIdentity) {
          boolean needsRestore =
            cancelledPrevious.contains(previous) ||
            overwrittenBusinessIds.contains(previous.businessId);
          if (needsRestore && previous.at > rollbackNow) {
            try {
              scheduleAlarm(previous);
            } catch (ScheduleException | RuntimeException rollbackScheduleError) {
              failure.addSuppressed(rollbackScheduleError);
            }
          }
        }
        throw failure;
      }
    }
  }

  void cancel(String identityId, String businessId)
    throws ValidationException, ScheduleException {
    if (
      !MobileNotificationPlugin.isValidIdentifier(identityId) ||
      !MobileNotificationPlugin.isValidIdentifier(businessId)
    ) {
      throw new ValidationException(CODE_INVALID_PAYLOAD, "Notification identifiers are invalid");
    }
    synchronized (lock) {
      StoreSnapshot current = safeSnapshot(store.load());
      List<ScheduledReminder> remaining = new ArrayList<>(current.reminders.size());
      boolean removed = false;
      for (ScheduledReminder existing : current.reminders) {
        if (identityId.equals(existing.identityId) && businessId.equals(existing.businessId)) {
          removed = true;
        } else {
          remaining.add(existing);
        }
      }
      if (removed) {
        saveSnapshot(new StoreSnapshot(current.nextGeneration, remaining));
      }
      try {
        alarmDriver.cancel(identityId, businessId);
      } catch (RuntimeException error) {
        ScheduleException failure = new ScheduleException(
          CODE_ALARM_CANCEL_FAILED,
          "Failed to cancel Android alarm",
          error
        );
        // Keep the durable revocation even if Android retains a stale broadcast.
        throw failure;
      }
    }
  }

  void cancelAllForIdentity(String identityId) throws ValidationException, ScheduleException {
    if (!MobileNotificationPlugin.isValidIdentifier(identityId)) {
      throw new ValidationException(CODE_INVALID_PAYLOAD, "Notification identity is invalid");
    }
    synchronized (lock) {
      StoreSnapshot current = safeSnapshot(store.load());
      List<ScheduledReminder> remaining = new ArrayList<>(current.reminders.size());
      List<ScheduledReminder> removed = new ArrayList<>();
      for (ScheduledReminder existing : current.reminders) {
        if (identityId.equals(existing.identityId)) {
          removed.add(existing);
        } else {
          remaining.add(existing);
        }
      }
      if (!removed.isEmpty()) {
        saveSnapshot(new StoreSnapshot(current.nextGeneration, remaining));
        RuntimeException firstCancelError = null;
        for (ScheduledReminder entry : removed) {
          try {
            alarmDriver.cancel(identityId, entry.businessId);
          } catch (RuntimeException error) {
            if (firstCancelError == null) {
              firstCancelError = error;
            } else {
              firstCancelError.addSuppressed(error);
            }
          }
        }
        if (firstCancelError != null) {
          ScheduleException failure = new ScheduleException(
            CODE_ALARM_CANCEL_FAILED,
            "Failed to cancel Android alarms for identity",
            firstCancelError
          );
          throw failure;
        }
      }
    }
  }

  FireResult onAlarmFired(
    String identityId,
    String businessId,
    long intentGeneration,
    long intentAt
  ) {
    if (
      !MobileNotificationPlugin.isValidIdentifier(identityId) ||
      !MobileNotificationPlugin.isValidIdentifier(businessId) ||
      intentGeneration <= 0L ||
      intentAt <= 0L
    ) {
      return FireResult.INVALID;
    }

    synchronized (lock) {
      StoreSnapshot current = safeSnapshot(store.load());
      ScheduledReminder matched = null;
      List<ScheduledReminder> remaining = new ArrayList<>(current.reminders.size());
      for (ScheduledReminder existing : current.reminders) {
        if (
          matched == null &&
          identityId.equals(existing.identityId) &&
          businessId.equals(existing.businessId)
        ) {
          matched = existing;
        } else {
          remaining.add(existing);
        }
      }
      if (matched == null) {
        return FireResult.MISSING;
      }
      if (matched.generation != intentGeneration || matched.at != intentAt) {
        return FireResult.STALE_GENERATION;
      }

      long now = clock.nowMillis();
      if (now + EARLY_FIRE_TOLERANCE_MS < matched.at) {
        try {
          scheduleAlarm(matched);
          return FireResult.EARLY_RESCHEDULED;
        } catch (ScheduleException | RuntimeException ignored) {
          return FireResult.EARLY_RESCHEDULE_FAILED;
        }
      }

      // Consume the persisted record before notifying so duplicate broadcasts cannot fire twice.
      try {
        saveSnapshot(new StoreSnapshot(current.nextGeneration, remaining));
      } catch (ScheduleException ignored) {
        return FireResult.PERSISTENCE_FAILED;
      }

      if (now - matched.at > MAX_DELIVERY_LAG_MS) {
        return FireResult.EXPIRED_DISCARDED;
      }
      // Cancellation waits for delivery before removing the visible notification.
      return dispatcher.showScheduled(matched) ? FireResult.SHOWN : FireResult.SHOW_SKIPPED;
    }
  }

  int rescheduleAllOnBoot() {
    synchronized (lock) {
      long now = clock.nowMillis();
      StoreSnapshot current = safeSnapshot(store.load());
      List<ScheduledReminder> futureReminders = new ArrayList<>(current.reminders.size());
      boolean prunedAny = false;
      for (ScheduledReminder existing : current.reminders) {
        if (existing.at > now) {
          futureReminders.add(existing);
        } else {
          prunedAny = true;
        }
      }
      if (prunedAny) {
        try {
          saveSnapshot(new StoreSnapshot(current.nextGeneration, futureReminders));
        } catch (ScheduleException | RuntimeException ignored) {
          // Best-effort pruning on boot/startup: still re-arm persisted future reminders.
        }
      }
      int armedCount = 0;
      for (ScheduledReminder future : futureReminders) {
        try {
          scheduleAlarm(future);
          armedCount += 1;
        } catch (ScheduleException | RuntimeException ignored) {
          // Never let one failed alarm block remaining future reminders on boot.
        }
      }
      return armedCount;
    }
  }

  static String encodeSnapshot(StoreSnapshot snapshot) {
    StoreSnapshot safe = safeSnapshot(snapshot);
    JSONObject root = new JSONObject();
    JSONArray items = new JSONArray();
    try {
      root.put("nextGeneration", safe.nextGeneration);
      for (ScheduledReminder reminder : safe.reminders) {
        JSONObject item = new JSONObject();
        item.put("identityId", reminder.identityId);
        item.put("businessId", reminder.businessId);
        item.put("title", reminder.title);
        item.put("body", reminder.body);
        item.put("at", reminder.at);
        item.put("generation", reminder.generation);
        items.put(item);
      }
      root.put("items", items);
    } catch (JSONException error) {
      throw new IllegalStateException("Failed to encode scheduled notification snapshot", error);
    }
    return root.toString();
  }

  static StoreSnapshot decodeSnapshot(String rawJson) {
    if (rawJson == null || rawJson.isEmpty()) {
      return new StoreSnapshot(1L, Collections.emptyList());
    }
    try {
      JSONObject root = new JSONObject(rawJson);
      long nextGeneration = parsePositiveLong(root.opt("nextGeneration"));
      if (nextGeneration <= 0L) {
        nextGeneration = 1L;
      }
      JSONArray items = root.optJSONArray("items");
      if (items == null) {
        return new StoreSnapshot(nextGeneration, Collections.emptyList());
      }
      List<ScheduledReminder> reminders = new ArrayList<>(items.length());
      long maxSeenGeneration = 0L;
      for (int index = 0; index < items.length(); index += 1) {
        Object rawItem = items.opt(index);
        if (!(rawItem instanceof JSONObject)) continue;
        JSONObject item = (JSONObject) rawItem;
        String identityId = getStrictString(item, "identityId");
        String businessId = getStrictString(item, "businessId");
        String title = getStrictString(item, "title");
        String body = getStrictString(item, "body");
        long at = parsePositiveEpochMillis(item.opt("at"));
        long generation = parsePositiveLong(item.opt("generation"));
        if (
          !MobileNotificationPlugin.isValidIdentifier(identityId) ||
          !MobileNotificationPlugin.isValidIdentifier(businessId) ||
          !MobileNotificationPlugin.isValidTitle(title) ||
          !MobileNotificationPlugin.isValidBody(body) ||
          at <= 0L ||
          generation <= 0L
        ) {
          continue;
        }
        if (generation > maxSeenGeneration) {
          maxSeenGeneration = generation;
        }
        reminders.add(
          new ScheduledReminder(
            identityId,
            businessId,
            title.trim(),
            body.trim(),
            at,
            generation
          )
        );
      }
      long normalizedNextGen = Math.max(nextGeneration, maxSeenGeneration + 1L);
      return new StoreSnapshot(normalizedNextGen, reminders);
    } catch (JSONException | RuntimeException ignored) {
      return new StoreSnapshot(1L, Collections.emptyList());
    }
  }

  private void saveSnapshot(StoreSnapshot snapshot) throws ScheduleException {
    try {
      store.save(snapshot);
    } catch (ScheduleException error) {
      throw error;
    } catch (RuntimeException error) {
      throw new ScheduleException(
        CODE_PERSISTENCE_FAILED,
        "Failed to persist scheduled notifications",
        error
      );
    }
  }

  private void scheduleAlarm(ScheduledReminder reminder) throws ScheduleException {
    try {
      alarmDriver.schedule(reminder);
    } catch (ScheduleException error) {
      throw error;
    } catch (RuntimeException error) {
      throw new ScheduleException(
        CODE_ALARM_SCHEDULE_FAILED,
        "Failed to schedule Android alarm",
        error
      );
    }
  }

  private static StoreSnapshot safeSnapshot(StoreSnapshot snapshot) {
    return snapshot != null ? snapshot : new StoreSnapshot(1L, Collections.emptyList());
  }

  private static String getStrictString(JSONObject obj, String key) {
    Object value = obj.opt(key);
    return value instanceof String ? (String) value : null;
  }

  private static long parsePositiveLong(Object raw) {
    if (raw instanceof Integer || raw instanceof Long) {
      long value = ((Number) raw).longValue();
      return value > 0L ? value : -1L;
    }
    if (raw instanceof Number) {
      double value = ((Number) raw).doubleValue();
      if (Double.isNaN(value) || Double.isInfinite(value) || value <= 0.0 || Math.rint(value) != value) {
        return -1L;
      }
      long rounded = (long) value;
      return rounded > 0L ? rounded : -1L;
    }
    return -1L;
  }
}
