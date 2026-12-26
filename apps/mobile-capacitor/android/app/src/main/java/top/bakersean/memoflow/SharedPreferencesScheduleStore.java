package top.bakersean.memoflow;

import android.content.Context;
import android.content.SharedPreferences;

/**
 * {@link SharedPreferences}-backed persistence for {@link ScheduledNotificationCoordinator}.
 */
final class SharedPreferencesScheduleStore implements ScheduledNotificationCoordinator.Store {

  static final String PREFS_NAME = "memoflow_scheduled_notifications";
  static final String KEY_SNAPSHOT = "schedules_v1";

  private final SharedPreferences preferences;

  SharedPreferencesScheduleStore(Context context) {
    this.preferences = context
      .getApplicationContext()
      .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
  }

  @Override
  public ScheduledNotificationCoordinator.StoreSnapshot load() {
    String raw = preferences.getString(KEY_SNAPSHOT, null);
    return ScheduledNotificationCoordinator.decodeSnapshot(raw);
  }

  @Override
  public void save(ScheduledNotificationCoordinator.StoreSnapshot snapshot) {
    String encoded = ScheduledNotificationCoordinator.encodeSnapshot(snapshot);
    preferences.edit().putString(KEY_SNAPSHOT, encoded).commit();
  }
}
