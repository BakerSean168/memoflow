package com.powersync.capacitor;

import android.util.Log;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * #1688 mobile SQLite verification package: the {@code PowerSync} Capacitor plugin from
 * {@code @powersync/capacitor 0.10.3}.
 *
 * <p>{@code @powersync/capacitor 0.10.3} ships {@code powersync-sqlite-core 0.5.5} (its
 * {@code libpowersync.so}), but its package metadata never declares {@code android.src}, so
 * {@code cap sync} does not register it as a Gradle module and the APK would have no
 * {@code PowerSync} native plugin for the web bridge to call. This copy (identical to
 * {@code node_modules/@powersync/capacitor/android/src/main/java/com/powersync/capacitor/})
 * registers it with Capacitor on startup so the verification APK can exercise
 * {@code registerCore()} and {@code load_extension('libpowersync.so', ...)} on a device.
 *
 * <p>Provenance: {@code PowerSyncPlugin.java} / {@code PowerSync.java} under
 * {@code node_modules/@powersync/capacitor/android/src/main/java/com/powersync/capacitor/}
 * (npm {@code @powersync/capacitor@0.10.3}). The only difference is this header comment and
 * the {@link #load()} hook that preloads {@code libpowersync.so} for a clearer failure log.
 */
@CapacitorPlugin(name = "PowerSync")
public class PowerSyncPlugin extends Plugin {

    @Override
    public void load() {
        try {
            System.loadLibrary("powersync");
            Log.i("PowerSync", "libpowersync.so loaded for #1688 verification");
        } catch (Throwable error) {
            Log.e("PowerSync", "libpowersync.so failed to load for #1688 verification", error);
        }
    }

    @PluginMethod
    public void registerCore(PluginCall call) {
        JSObject ret = new JSObject();
        // For Android we don't statically register the library, so we always return 0
        ret.put("responseCode", 0);
        call.resolve(ret);
    }
}
