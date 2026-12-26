package top.bakersean.memoflow;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;

/**
 * Android {@link AlarmManager} driver using {@code setAndAllowWhileIdle} (no exact-alarm or other
 * privileged permission required).
 */
final class AndroidAlarmDriver implements ScheduledNotificationCoordinator.AlarmDriver {

  private final Context appContext;

  AndroidAlarmDriver(Context context) {
    this.appContext = context.getApplicationContext();
  }

  @Override
  public void schedule(ScheduledNotificationCoordinator.ScheduledReminder reminder)
    throws ScheduledNotificationCoordinator.ScheduleException {
    AlarmManager alarmManager = getAlarmManager();
    if (alarmManager == null) {
      throw new ScheduledNotificationCoordinator.ScheduleException(
        ScheduledNotificationCoordinator.CODE_ALARM_SCHEDULE_FAILED,
        "Android AlarmManager is unavailable"
      );
    }
    Intent intent = buildAlarmIntent(reminder.identityId, reminder.businessId);
    intent.putExtra(MobileNotificationPlugin.EXTRA_SCHEDULE_GENERATION, reminder.generation);
    intent.putExtra(MobileNotificationPlugin.EXTRA_SCHEDULE_AT, reminder.at);
    int requestCode = MobileNotificationPlugin.stableNotificationId(
      reminder.identityId,
      reminder.businessId
    );
    try {
      PendingIntent pendingIntent = PendingIntent.getBroadcast(
        appContext,
        requestCode,
        intent,
        PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
      );
      alarmManager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, reminder.at, pendingIntent);
    } catch (RuntimeException error) {
      throw new ScheduledNotificationCoordinator.ScheduleException(
        ScheduledNotificationCoordinator.CODE_ALARM_SCHEDULE_FAILED,
        "Failed to schedule Android alarm",
        error
      );
    }
  }

  @Override
  public void cancel(String identityId, String businessId) {
    AlarmManager alarmManager = getAlarmManager();
    Intent intent = buildAlarmIntent(identityId, businessId);
    int requestCode = MobileNotificationPlugin.stableNotificationId(identityId, businessId);
    PendingIntent pendingIntent = PendingIntent.getBroadcast(
      appContext,
      requestCode,
      intent,
      PendingIntent.FLAG_NO_CREATE | PendingIntent.FLAG_IMMUTABLE
    );
    if (pendingIntent != null) {
      try {
        if (alarmManager != null) {
          alarmManager.cancel(pendingIntent);
        }
      } catch (RuntimeException ignored) {
        // Best effort on unusual ROMs; PendingIntent#cancel below still revokes delivery.
      } finally {
        pendingIntent.cancel();
      }
    }
  }

  private AlarmManager getAlarmManager() {
    return (AlarmManager) appContext.getSystemService(Context.ALARM_SERVICE);
  }

  private Intent buildAlarmIntent(String identityId, String businessId) {
    Intent intent = new Intent(appContext, MobileNotificationAlarmReceiver.class);
    intent.setAction(MobileNotificationPlugin.ACTION_FIRE_SCHEDULED_NOTIFICATION);
    intent.setData(
      new Uri.Builder()
        .scheme("memoflow")
        .authority("scheduled-notification")
        .appendPath(identityId)
        .appendPath(businessId)
        .build()
    );
    intent.putExtra(MobileNotificationPlugin.EXTRA_IDENTITY_ID, identityId);
    intent.putExtra(MobileNotificationPlugin.EXTRA_BUSINESS_ID, businessId);
    return intent;
  }
}
