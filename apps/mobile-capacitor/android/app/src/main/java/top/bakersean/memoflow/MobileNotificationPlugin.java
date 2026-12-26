package top.bakersean.memoflow;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.Settings;
import android.service.notification.StatusBarNotification;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.nio.charset.StandardCharsets;
import java.util.List;

/**
 * Anchored native notification bridge for the MemoFlow Capacitor shell (issue #1690 E3-a).
 *
 * <p>Contract (mirrored by {@code apps/web/src/platform/mobile/notifications/native.ts}):
 *
 * <ul>
 *   <li>{@code checkPermission}: report raw permission facts; never prompts;
 *   <li>{@code requestPermission}: Android 13+ runtime POST_NOTIFICATIONS request; older versions
 *       resolve immediately;
 *   <li>{@code show}: post a notification on the fixed {@code memoflow_notifications} channel with a
 *       stable notification id derived from identity + business id;
 *   <li>{@code replaceScheduled}: atomically validate and replace future {@code AlarmManager}
 *       schedules for one identity (empty array withdraws all pending schedules for that identity);
 *   <li>{@code cancel} / {@code cancelAllForIdentity}: clear active notifications and revoke
 *       pending scheduled reminders for a business id or an entire identity;
 *   <li>{@code openNotificationSettings}: open this app's notification settings screen;
 *   <li>event {@code notificationClick}: emit only {@code businessId} + {@code identityId} when a
 *       notification opens the activity.
 * </ul>
 *
 * <p>Security boundaries:
 *
 * <ul>
 *   <li>click payload extras carry only bounded ASCII business and account binding ids; tokens,
 *       URLs and route scripts are never accepted or built;
 *   <li>the notification id is computed natively (callers cannot overwrite arbitrary ids);
 *   <li>status is checked against the app total switch and the target channel importance.
 * </ul>
 */
@CapacitorPlugin(
  name = "MobileNotification",
  permissions = {
    @Permission(strings = { "android.permission.POST_NOTIFICATIONS" }, alias = "notifications")
  }
)
public class MobileNotificationPlugin extends Plugin {

  static final String CHANNEL_ID = "memoflow_notifications";
  static final String CHANNEL_NAME = "MemoFlow notifications";
  static final String CHANNEL_DESCRIPTION = "MemoFlow notifications";
  static final String EVENT_NOTIFICATION_CLICK = "notificationClick";
  static final String ACTION_NOTIFICATION_CLICK =
    "top.bakersean.memoflow.action.NOTIFICATION_CLICK";
  static final String ACTION_FIRE_SCHEDULED_NOTIFICATION =
    "top.bakersean.memoflow.action.FIRE_SCHEDULED_NOTIFICATION";
  static final String EXTRA_BUSINESS_ID = "top.bakersean.memoflow.extra.BUSINESS_ID";
  static final String EXTRA_IDENTITY_ID = "top.bakersean.memoflow.extra.IDENTITY_ID";
  static final String EXTRA_SCHEDULE_GENERATION =
    "top.bakersean.memoflow.extra.SCHEDULE_GENERATION";
  static final String EXTRA_SCHEDULE_AT = "top.bakersean.memoflow.extra.SCHEDULE_AT";
  static final String STABLE_ID_PREFIX = "memoflow.notification.v1";
  static final int POST_NOTIFICATIONS_MIN_SDK = 33;
  static final int MAX_IDENTIFIER_LENGTH = 128;
  static final int MAX_TITLE_LENGTH = 256;
  static final int MAX_BODY_LENGTH = 1024;
  static final int CHANNEL_IMPORTANCE_NONE = 0;

  private static volatile ScheduledNotificationCoordinator sharedCoordinator;

  /** Injectable event sink used only by JVM tests. */
  interface EventSink {
    void emit(String eventName, JSObject payload);
  }

  /** Minimal string-extra writer abstraction so extras population is testable on the JVM. */
  interface ExtrasConsumer {
    void putString(String key, String value);
  }

  private EventSink eventSink;

  static ScheduledNotificationCoordinator getCoordinator(final Context context) {
    ScheduledNotificationCoordinator existing = sharedCoordinator;
    if (existing != null) return existing;
    synchronized (MobileNotificationPlugin.class) {
      if (sharedCoordinator == null) {
        Context appContext = context.getApplicationContext();
        if (appContext == null) appContext = context;
        final Context coordinatorContext = appContext;
        sharedCoordinator = new ScheduledNotificationCoordinator(
          new SharedPreferencesScheduleStore(coordinatorContext),
          new AndroidAlarmDriver(coordinatorContext),
          reminder ->
            postScheduledNotification(
              coordinatorContext,
              reminder.businessId,
              reminder.identityId,
              reminder.title,
              reminder.body
            ),
          System::currentTimeMillis
        );
      }
      return sharedCoordinator;
    }
  }

  @Override
  public void load() {
    try {
      ensureNotificationChannel();
    } catch (RuntimeException ignored) {
      // Channel creation is retried by checkPermission/show; never fail plugin load.
    }
    try {
      getCoordinator(getContext()).rescheduleAllOnBoot();
    } catch (RuntimeException ignored) {
      // Best-effort re-arming of persisted future schedules on startup.
    }
  }

  @PluginMethod
  public void checkPermission(final PluginCall call) {
    call.resolve(currentPermissionSnapshot());
  }

  @PluginMethod
  public void requestPermission(final PluginCall call) {
    if (!isRuntimePermissionRequiredForSdk(Build.VERSION.SDK_INT) || hasRuntimePermission()) {
      call.resolve(currentPermissionSnapshot());
      return;
    }
    requestPermissionForAlias("notifications", call, "notificationPermissionCallback");
  }

  @PermissionCallback
  private void notificationPermissionCallback(final PluginCall call) {
    call.resolve(currentPermissionSnapshot());
  }

  @PluginMethod
  public void show(final PluginCall call) {
    String businessId = call.getString("businessId");
    String identityId = call.getString("identityId");
    if (!isValidIdentifier(businessId) || !isValidIdentifier(identityId)) {
      reject(call, "Notification identifiers are invalid", "INVALID_PAYLOAD");
      return;
    }
    String title = call.getString("title");
    String body = call.getString("body");
    if (!isValidTitle(title) || !isValidBody(body)) {
      reject(call, "Notification text is invalid", "INVALID_PAYLOAD");
      return;
    }
    Context context = getContext();
    NotificationManager manager = getNotificationManager(context);
    if (manager == null) {
      reject(call, "System notifications are unavailable", "NOTIFICATIONS_UNAVAILABLE");
      return;
    }
    NotificationChannel channel = ensureNotificationChannel(context);
    if (
      !isRuntimePermissionGranted(Build.VERSION.SDK_INT, hasRuntimePermission(context)) ||
      !manager.areNotificationsEnabled() ||
      channel == null ||
      !isChannelEnabled(channel.getImportance())
    ) {
      reject(call, "System notifications are unavailable", "NOTIFICATIONS_UNAVAILABLE");
      return;
    }
    int notificationId = stableNotificationId(identityId, businessId);
    try {
      manager.notify(
        notificationId,
        buildNotification(context, businessId, identityId, title.trim(), body.trim(), notificationId)
      );
    } catch (RuntimeException error) {
      reject(call, "Notification could not be shown", "SHOW_FAILED");
      return;
    }
    JSObject result = new JSObject();
    result.put("notificationId", notificationId);
    call.resolve(result);
  }

  @PluginMethod
  public void replaceScheduled(final PluginCall call) {
    String identityId = call.getString("identityId");
    JSArray remindersArray = call.getArray("reminders");
    try {
      List<ScheduledNotificationCoordinator.ReminderInput> inputs =
        ScheduledNotificationCoordinator.parseReminderInputs(remindersArray);
      getCoordinator(getContext()).replaceScheduled(identityId, inputs);
    } catch (ScheduledNotificationCoordinator.ValidationException error) {
      reject(call, error.getMessage(), error.code);
      return;
    } catch (ScheduledNotificationCoordinator.ScheduleException error) {
      reject(call, error.getMessage(), error.code);
      return;
    }
    call.resolve();
  }

  @PluginMethod
  public void cancel(final PluginCall call) {
    String businessId = call.getString("businessId");
    String identityId = call.getString("identityId");
    if (!isValidIdentifier(businessId) || !isValidIdentifier(identityId)) {
      reject(call, "Notification identifiers are invalid", "INVALID_PAYLOAD");
      return;
    }
    Context context = getContext();
    try {
      getCoordinator(context).cancel(identityId, businessId);
    } catch (ScheduledNotificationCoordinator.ValidationException error) {
      reject(call, error.getMessage(), error.code);
      return;
    } catch (ScheduledNotificationCoordinator.ScheduleException error) {
      reject(call, error.getMessage(), error.code);
      return;
    } finally {
      NotificationManager manager = getNotificationManager(context);
      if (manager != null) {
        manager.cancel(stableNotificationId(identityId, businessId));
      }
    }
    call.resolve();
  }

  @PluginMethod
  public void cancelAllForIdentity(final PluginCall call) {
    String identityId = call.getString("identityId");
    if (!isValidIdentifier(identityId)) {
      reject(call, "Notification identity is invalid", "INVALID_PAYLOAD");
      return;
    }
    Context context = getContext();
    try {
      getCoordinator(context).cancelAllForIdentity(identityId);
    } catch (ScheduledNotificationCoordinator.ValidationException error) {
      reject(call, error.getMessage(), error.code);
      return;
    } catch (ScheduledNotificationCoordinator.ScheduleException error) {
      reject(call, error.getMessage(), error.code);
      return;
    } finally {
      NotificationManager manager = getNotificationManager(context);
      if (manager != null) {
        try {
          StatusBarNotification[] activeNotifications = manager.getActiveNotifications();
          if (activeNotifications != null) {
            for (StatusBarNotification active : activeNotifications) {
              Notification notification = active.getNotification();
              if (notification == null || notification.extras == null) continue;
              String extraIdentityId = notification.extras.getString(EXTRA_IDENTITY_ID);
              if (matchesIdentity(extraIdentityId, identityId)) {
                manager.cancel(active.getId());
              }
            }
          }
        } catch (RuntimeException ignored) {
          // Active notification enumeration is best effort on unusual ROMs.
        }
      }
    }
    call.resolve();
  }

  @PluginMethod
  public void openNotificationSettings(final PluginCall call) {
    boolean opened = false;
    Context context = getContext();
    try {
      Intent intent = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS);
      intent.putExtra(Settings.EXTRA_APP_PACKAGE, context.getPackageName());
      intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
      context.startActivity(intent);
      opened = true;
    } catch (RuntimeException primary) {
      try {
        Intent fallback = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
        fallback.setData(Uri.parse("package:" + context.getPackageName()));
        fallback.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        context.startActivity(fallback);
        opened = true;
      } catch (RuntimeException ignored) {
        opened = false;
      }
    }
    JSObject result = new JSObject();
    result.put("opened", opened);
    call.resolve(result);
  }

  /**
   * Capacitor invokes this for both the launch intent and subsequent intents. The click extras are
   * consumed so activity recreation cannot replay a stale click event.
   */
  @Override
  protected void handleOnNewIntent(Intent intent) {
    super.handleOnNewIntent(intent);
    if (intent == null || !ACTION_NOTIFICATION_CLICK.equals(intent.getAction())) return;
    String businessId = intent.getStringExtra(EXTRA_BUSINESS_ID);
    String identityId = intent.getStringExtra(EXTRA_IDENTITY_ID);
    intent.removeExtra(EXTRA_BUSINESS_ID);
    intent.removeExtra(EXTRA_IDENTITY_ID);
    intent.setAction(null);
    emitNotificationClick(businessId, identityId);
  }

  void emitNotificationClick(String businessId, String identityId) {
    if (!isValidIdentifier(businessId) || !isValidIdentifier(identityId)) return;
    JSObject event = new JSObject();
    event.put("businessId", businessId);
    event.put("identityId", identityId);
    emit(EVENT_NOTIFICATION_CLICK, event);
  }

  void setEventSinkForTests(EventSink sink) {
    this.eventSink = sink;
  }

  private void emit(String eventName, JSObject payload) {
    if (eventSink != null) {
      eventSink.emit(eventName, payload);
      return;
    }
    // Retain until the WebView listener attaches so a cold-start click is not lost.
    notifyListeners(eventName, payload, true);
  }

  static void populateNotificationExtras(
    final ExtrasConsumer consumer,
    final String identityId,
    final String businessId
  ) {
    consumer.putString(EXTRA_IDENTITY_ID, identityId);
    consumer.putString(EXTRA_BUSINESS_ID, businessId);
  }

  static boolean postScheduledNotification(
    final Context context,
    final String businessId,
    final String identityId,
    final String title,
    final String body
  ) {
    if (
      context == null ||
      !isValidIdentifier(businessId) ||
      !isValidIdentifier(identityId) ||
      !isValidTitle(title) ||
      !isValidBody(body)
    ) {
      return false;
    }
    NotificationManager manager = getNotificationManager(context);
    if (manager == null) {
      return false;
    }
    NotificationChannel channel = ensureNotificationChannel(context);
    if (
      !isRuntimePermissionGranted(Build.VERSION.SDK_INT, hasRuntimePermission(context)) ||
      !manager.areNotificationsEnabled() ||
      channel == null ||
      !isChannelEnabled(channel.getImportance())
    ) {
      return false;
    }
    int notificationId = stableNotificationId(identityId, businessId);
    try {
      manager.notify(
        notificationId,
        buildNotification(context, businessId, identityId, title.trim(), body.trim(), notificationId)
      );
      return true;
    } catch (RuntimeException ignored) {
      return false;
    }
  }

  static Notification buildNotification(
    final Context context,
    final String businessId,
    final String identityId,
    final String title,
    final String body,
    final int notificationId
  ) {
    Intent intent = new Intent(context, MainActivity.class);
    intent.setAction(ACTION_NOTIFICATION_CLICK);
    intent.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
    intent.putExtra(EXTRA_BUSINESS_ID, businessId);
    intent.putExtra(EXTRA_IDENTITY_ID, identityId);
    PendingIntent pendingIntent = PendingIntent.getActivity(
      context,
      notificationId,
      intent,
      PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
    );
    Bundle extras = new Bundle();
    populateNotificationExtras(extras::putString, identityId, businessId);
    return new Notification.Builder(context, CHANNEL_ID)
      .setSmallIcon(context.getApplicationInfo().icon)
      .setContentTitle(title)
      .setContentText(body)
      .setStyle(new Notification.BigTextStyle().bigText(body))
      .setAutoCancel(true)
      .addExtras(extras)
      .setContentIntent(pendingIntent)
      .build();
  }

  private NotificationChannel ensureNotificationChannel() {
    return ensureNotificationChannel(getContext());
  }

  private static NotificationChannel ensureNotificationChannel(final Context context) {
    NotificationManager manager = getNotificationManager(context);
    if (manager == null) return null;
    NotificationChannel channel = manager.getNotificationChannel(CHANNEL_ID);
    if (channel == null) {
      channel = new NotificationChannel(CHANNEL_ID, CHANNEL_NAME, NotificationManager.IMPORTANCE_DEFAULT);
      channel.setDescription(CHANNEL_DESCRIPTION);
      manager.createNotificationChannel(channel);
      channel = manager.getNotificationChannel(CHANNEL_ID);
    }
    return channel;
  }

  private static NotificationManager getNotificationManager(final Context context) {
    return (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
  }

  private JSObject currentPermissionSnapshot() {
    Context context = getContext();
    int sdkInt = Build.VERSION.SDK_INT;
    boolean runtimePermissionRequired = isRuntimePermissionRequiredForSdk(sdkInt);
    boolean runtimePermissionGranted = isRuntimePermissionGranted(sdkInt, hasRuntimePermission());
    NotificationManager manager = getNotificationManager(context);
    boolean notificationsEnabled = manager != null && manager.areNotificationsEnabled();
    boolean channelEnabled = false;
    if (manager != null) {
      NotificationChannel channel = manager.getNotificationChannel(CHANNEL_ID);
      if (channel == null) channel = ensureNotificationChannel(context);
      channelEnabled = channel != null && isChannelEnabled(channel.getImportance());
    }
    JSObject result = new JSObject();
    result.put("supported", manager != null);
    result.put("runtimePermissionRequired", runtimePermissionRequired);
    result.put("runtimePermissionGranted", runtimePermissionGranted);
    result.put(
      "canRequestRuntimePermission",
      runtimePermissionRequired && !runtimePermissionGranted
    );
    result.put("notificationsEnabled", notificationsEnabled);
    result.put("channelEnabled", channelEnabled);
    return result;
  }

  private boolean hasRuntimePermission() {
    return hasRuntimePermission(getContext());
  }

  private static boolean hasRuntimePermission(final Context context) {
    try {
      boolean required = isRuntimePermissionRequiredForSdk(Build.VERSION.SDK_INT);
      if (!required) return true;
      int state = context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS);
      return state == PackageManager.PERMISSION_GRANTED;
    } catch (RuntimeException error) {
      return false;
    }
  }

  static boolean isRuntimePermissionRequiredForSdk(int sdkInt) {
    return sdkInt >= POST_NOTIFICATIONS_MIN_SDK;
  }

  static boolean isRuntimePermissionGranted(int sdkInt, boolean runtimePermissionGranted) {
    return !isRuntimePermissionRequiredForSdk(sdkInt) || runtimePermissionGranted;
  }

  static boolean isChannelEnabled(int importance) {
    return importance != CHANNEL_IMPORTANCE_NONE;
  }

  static boolean matchesIdentity(String extraIdentityId, String identityId) {
    return identityId != null && identityId.equals(extraIdentityId);
  }

  /**
   * Deterministic positive 31-bit notification id. Same FNV-1a vector as
   * {@code stableNotificationId} in the TypeScript bridge so repeated delivery of one business
   * notification updates the same entry instead of creating duplicates.
   */
  static int stableNotificationId(String identityId, String businessId) {
    if (!isValidIdentifier(identityId) || !isValidIdentifier(businessId)) {
      throw new IllegalArgumentException("Invalid notification identifier");
    }
    byte[] bytes = (STABLE_ID_PREFIX + "\u0000" + identityId + "\u0000" + businessId).getBytes(
      StandardCharsets.UTF_8
    );
    int hash = 0x811c9dc5;
    for (byte value : bytes) {
      hash ^= (value & 0xff);
      hash *= 0x01000193;
    }
    int positive = hash & 0x7fffffff;
    return positive == 0 ? 1 : positive;
  }

  static boolean isValidIdentifier(String value) {
    if (value == null || value.isEmpty() || value.length() > MAX_IDENTIFIER_LENGTH) return false;
    for (int index = 0; index < value.length(); index += 1) {
      char ch = value.charAt(index);
      boolean allowed =
        (ch >= 'a' && ch <= 'z') ||
        (ch >= 'A' && ch <= 'Z') ||
        (ch >= '0' && ch <= '9') ||
        ch == '.' ||
        ch == '_' ||
        ch == '-';
      if (!allowed) return false;
    }
    return true;
  }

  static boolean isValidTitle(String value) {
    if (value == null) return false;
    String trimmed = value.trim();
    if (trimmed.isEmpty() || trimmed.length() > MAX_TITLE_LENGTH) return false;
    for (int index = 0; index < trimmed.length(); index += 1) {
      char ch = trimmed.charAt(index);
      if (ch < 0x20 || ch == 0x7f) return false;
    }
    return true;
  }

  static boolean isValidBody(String value) {
    if (value == null) return false;
    String trimmed = value.trim();
    if (trimmed.isEmpty() || trimmed.length() > MAX_BODY_LENGTH) return false;
    for (int index = 0; index < trimmed.length(); index += 1) {
      char ch = trimmed.charAt(index);
      if (ch == 0x7f) return false;
      if (ch < 0x20 && ch != '\n' && ch != '\t' && ch != '\r') return false;
    }
    return true;
  }

  private static void reject(final PluginCall call, final String message, final String code) {
    call.reject(message, code);
  }
}
