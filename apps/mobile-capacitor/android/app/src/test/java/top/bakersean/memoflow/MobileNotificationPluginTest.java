package top.bakersean.memoflow;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import org.junit.Test;

/**
 * JVM tests for the E3-a native notification bridge contract (issue #1690).
 *
 * <p>Only pure Java validation and deterministic helpers are exercised so these tests need no
 * device. The Android NotificationManager / PendingIntent path is kept thin and delegates payload
 * validation, permission mapping, channel state mapping and stable id derivation to the helpers
 * tested here.
 */
public class MobileNotificationPluginTest {

  private static final class RecordedEvent {
    final String name;
    final JSObject payload;

    RecordedEvent(String name, JSObject payload) {
      this.name = name;
      this.payload = payload;
    }
  }

  private static List<RecordedEvent> captureEvents(MobileNotificationPlugin plugin) {
    List<RecordedEvent> events = new ArrayList<>();
    plugin.setEventSinkForTests((name, payload) -> events.add(new RecordedEvent(name, payload)));
    return events;
  }

  @Test
  public void exposesFixedChannelEventAndExtraContract() {
    assertEquals("memoflow_notifications", MobileNotificationPlugin.CHANNEL_ID);
    assertEquals("notificationClick", MobileNotificationPlugin.EVENT_NOTIFICATION_CLICK);
    assertEquals(
      "top.bakersean.memoflow.action.NOTIFICATION_CLICK",
      MobileNotificationPlugin.ACTION_NOTIFICATION_CLICK
    );
    assertEquals(33, MobileNotificationPlugin.POST_NOTIFICATIONS_MIN_SDK);
    assertEquals(128, MobileNotificationPlugin.MAX_IDENTIFIER_LENGTH);
  }

  @Test
  public void acceptsOnlyBoundedAsciiIdentifiers() {
    assertTrue(MobileNotificationPlugin.isValidIdentifier("NotificationId_abc-123.4"));
    assertTrue(
      MobileNotificationPlugin.isValidIdentifier("IdentityId_550e8400-e29b-41d4-a716-446655440003")
    );
    String[] rejected = {
      null,
      "",
      "has space",
      "https://evil.test/notification",
      "/tasks",
      "memoflow://pair?code=secret",
      "token=abc",
      "javascript:alert(1)",
      "x".repeat(129),
    };
    for (String value : rejected) {
      assertFalse("expected rejection for " + value, MobileNotificationPlugin.isValidIdentifier(value));
    }
  }

  @Test
  public void validatesTitleAndBody() {
    assertTrue(MobileNotificationPlugin.isValidTitle("Task due"));
    assertFalse(MobileNotificationPlugin.isValidTitle(null));
    assertFalse(MobileNotificationPlugin.isValidTitle("   "));
    assertFalse(MobileNotificationPlugin.isValidTitle("line\nbreak"));
    assertFalse(MobileNotificationPlugin.isValidTitle("x".repeat(257)));
    assertTrue(MobileNotificationPlugin.isValidBody("Line one\nLine two"));
    assertFalse(MobileNotificationPlugin.isValidBody("bad\u0000body"));
    assertFalse(MobileNotificationPlugin.isValidBody("x".repeat(1025)));
  }

  @Test
  public void derivesStableIdMatchingTypeScriptVectors() {
    String identity = "IdentityId_550e8400-e29b-41d4-a716-446655440003";
    assertEquals(221871452, MobileNotificationPlugin.stableNotificationId(identity, "NotificationId_abc123"));
    assertEquals(205093833, MobileNotificationPlugin.stableNotificationId(identity, "NotificationId_abc124"));
    assertEquals(
      757231641,
      MobileNotificationPlugin.stableNotificationId(
        "IdentityId_550e8400-e29b-41d4-a716-446655440004",
        "NotificationId_abc123"
      )
    );
    int first = MobileNotificationPlugin.stableNotificationId(identity, "NotificationId_abc123");
    int repeated = MobileNotificationPlugin.stableNotificationId(identity, "NotificationId_abc123");
    assertEquals(first, repeated);
    assertTrue(first > 0);
    assertTrue(first <= 0x7fffffff);
  }

  @Test
  public void rejectsStableIdForInvalidIdentifiers() {
    try {
      MobileNotificationPlugin.stableNotificationId("", "NotificationId_abc123");
      assertTrue("expected IllegalArgumentException", false);
    } catch (IllegalArgumentException expected) {
      assertEquals("Invalid notification identifier", expected.getMessage());
    }
  }

  @Test
  public void branchesRuntimePermissionByApiLevel() {
    assertFalse(MobileNotificationPlugin.isRuntimePermissionRequiredForSdk(32));
    assertTrue(MobileNotificationPlugin.isRuntimePermissionRequiredForSdk(33));
    assertTrue(MobileNotificationPlugin.isRuntimePermissionGranted(32, false));
    assertFalse(MobileNotificationPlugin.isRuntimePermissionGranted(33, false));
    assertTrue(MobileNotificationPlugin.isRuntimePermissionGranted(33, true));
  }

  @Test
  public void treatsDisabledChannelImportanceAsUnavailable() {
    assertFalse(MobileNotificationPlugin.isChannelEnabled(0));
    assertTrue(MobileNotificationPlugin.isChannelEnabled(2));
    assertTrue(MobileNotificationPlugin.isChannelEnabled(4));
  }

  @Test
  public void matchesActiveNotificationsByAccountBinding() {
    assertTrue(MobileNotificationPlugin.matchesIdentity("IdentityId_1", "IdentityId_1"));
    assertFalse(MobileNotificationPlugin.matchesIdentity("IdentityId_2", "IdentityId_1"));
    assertFalse(MobileNotificationPlugin.matchesIdentity(null, "IdentityId_1"));
    assertFalse(MobileNotificationPlugin.matchesIdentity("IdentityId_1", null));
  }

  @Test
  public void emitsClickEventsWithOnlyBusinessAndIdentityIds() {
    MobileNotificationPlugin plugin = new MobileNotificationPlugin();
    List<RecordedEvent> events = captureEvents(plugin);

    plugin.emitNotificationClick("https://evil.test", "IdentityId_1");
    plugin.emitNotificationClick("NotificationId_1", null);
    assertEquals(0, events.size());

    plugin.emitNotificationClick("NotificationId_1", "IdentityId_1");
    assertEquals(1, events.size());
    assertEquals("notificationClick", events.get(0).name);
    assertEquals("NotificationId_1", events.get(0).payload.getString("businessId"));
    assertEquals("IdentityId_1", events.get(0).payload.getString("identityId"));
    assertEquals(2, events.get(0).payload.length());
  }

  @Test
  public void populatesNotificationExtrasWithIdentityIdForCancelAllMatching() {
    Map<String, String> extras = new HashMap<>();
    MobileNotificationPlugin.populateNotificationExtras(
      extras::put,
      "IdentityId_1",
      "NotificationId_1"
    );
    assertTrue(
      MobileNotificationPlugin.matchesIdentity(
        extras.get(MobileNotificationPlugin.EXTRA_IDENTITY_ID),
        "IdentityId_1"
      )
    );
    assertFalse(
      MobileNotificationPlugin.matchesIdentity(
        extras.get(MobileNotificationPlugin.EXTRA_IDENTITY_ID),
        "IdentityId_2"
      )
    );
    assertEquals("NotificationId_1", extras.get(MobileNotificationPlugin.EXTRA_BUSINESS_ID));
  }

  @Test
  public void parsesScheduledReminderBatchesAndRejectsInvalidPayloads() throws Exception {
    assertTrue(ScheduledNotificationCoordinator.parseReminderInputs(new JSArray()).isEmpty());

    JSArray valid = new JSArray();
    JSObject item = new JSObject();
    item.put("businessId", "Reminder_1");
    item.put("title", "  Task due  ");
    item.put("body", "  Review notes  ");
    item.put("at", 1_766_742_813_000L);
    valid.put(item);

    List<ScheduledNotificationCoordinator.ReminderInput> parsed =
      ScheduledNotificationCoordinator.parseReminderInputs(valid);
    assertEquals(1, parsed.size());
    assertEquals("Reminder_1", parsed.get(0).businessId);
    assertEquals("Task due", parsed.get(0).title);
    assertEquals("Review notes", parsed.get(0).body);
    assertEquals(1_766_742_813_000L, parsed.get(0).at);

    assertEquals(-1L, ScheduledNotificationCoordinator.parsePositiveEpochMillis(null));
    assertEquals(-1L, ScheduledNotificationCoordinator.parsePositiveEpochMillis(0));
    assertEquals(-1L, ScheduledNotificationCoordinator.parsePositiveEpochMillis(-500L));
    assertEquals(-1L, ScheduledNotificationCoordinator.parsePositiveEpochMillis("1766742813000"));
    assertEquals(-1L, ScheduledNotificationCoordinator.parsePositiveEpochMillis(1234.5));
    assertEquals(-1L, ScheduledNotificationCoordinator.parsePositiveEpochMillis(Double.NaN));
    assertEquals(
      1_766_742_813_000L,
      ScheduledNotificationCoordinator.parsePositiveEpochMillis(1_766_742_813_000.0d)
    );

    try {
      ScheduledNotificationCoordinator.parseReminderInputs(null);
      fail("expected rejection for null reminders");
    } catch (ScheduledNotificationCoordinator.ValidationException expected) {
      assertEquals("INVALID_PAYLOAD", expected.code);
    }

    JSArray badElement = new JSArray();
    badElement.put("not-an-object");
    try {
      ScheduledNotificationCoordinator.parseReminderInputs(badElement);
      fail("expected rejection for non-object reminder");
    } catch (ScheduledNotificationCoordinator.ValidationException expected) {
      assertEquals("INVALID_PAYLOAD", expected.code);
    }
  }
}
