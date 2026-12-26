package top.bakersean.memoflow;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/**
 * Fires persisted scheduled notifications from {@link android.app.AlarmManager}.
 *
 * <p>All validation, stale-generation filtering, expiration checks, and notification construction
 * delegate to {@link ScheduledNotificationCoordinator} and {@link MobileNotificationPlugin}.
 */
public final class MobileNotificationAlarmReceiver extends BroadcastReceiver {

  @Override
  public void onReceive(final Context context, final Intent intent) {
    if (context == null || intent == null) return;
    if (!MobileNotificationPlugin.ACTION_FIRE_SCHEDULED_NOTIFICATION.equals(intent.getAction())) {
      return;
    }
    String identityId = intent.getStringExtra(MobileNotificationPlugin.EXTRA_IDENTITY_ID);
    String businessId = intent.getStringExtra(MobileNotificationPlugin.EXTRA_BUSINESS_ID);
    long generation = intent.getLongExtra(MobileNotificationPlugin.EXTRA_SCHEDULE_GENERATION, -1L);
    long scheduledAt = intent.getLongExtra(MobileNotificationPlugin.EXTRA_SCHEDULE_AT, -1L);
    Context appContext = context.getApplicationContext();
    try {
      MobileNotificationPlugin
        .getCoordinator(appContext != null ? appContext : context)
        .onAlarmFired(identityId, businessId, generation, scheduledAt);
    } catch (RuntimeException ignored) {
      // Never crash a system BroadcastReceiver on unexpected storage/OEM faults.
    }
  }
}
