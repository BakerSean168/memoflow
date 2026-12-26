package top.bakersean.memoflow;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/**
 * Re-arms persisted future reminder schedules after device reboot or app package replacement.
 */
public final class MobileNotificationBootReceiver extends BroadcastReceiver {

  @Override
  public void onReceive(final Context context, final Intent intent) {
    if (context == null || intent == null) return;
    String action = intent.getAction();
    if (
      !Intent.ACTION_BOOT_COMPLETED.equals(action) &&
      !Intent.ACTION_MY_PACKAGE_REPLACED.equals(action)
    ) {
      return;
    }
    Context appContext = context.getApplicationContext();
    try {
      MobileNotificationPlugin
        .getCoordinator(appContext != null ? appContext : context)
        .rescheduleAllOnBoot();
    } catch (RuntimeException ignored) {
      // Never crash a system BroadcastReceiver on unexpected storage/OEM faults.
    }
  }
}
