package top.bakersean.memoflow.bridge;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

/**
 * Minimal JVM stand-in for the Android Capacitor host (issue #1688 verification package).
 *
 * <p>Captures the JSON-RPC envelopes that Capacitor's native bridge would receive from the
 * WebView ({@code { callbackId, pluginId, methodName, options }}) and lets a JVM test assert
 * how the web layer routes calls to the native plugin surface: {@code PowerSync.registerCore}
 * for the PowerSync plugin and the {@code CapacitorSQLite.*} methods (queries through
 * {@code query}, writes through {@code executeSet}). It does not implement SQLite, encryption
 * or the PowerSync core extension: it only records the call shape.
 */
public final class FakeAndroidBridge {

  public static final class Call {
    private final String pluginId;
    private final String methodName;
    private final String optionsJson;

    Call(String pluginId, String methodName, String optionsJson) {
      this.pluginId = pluginId;
      this.methodName = methodName;
      this.optionsJson = optionsJson;
    }

    public String getPluginId() {
      return pluginId;
    }

    public String getMethodName() {
      return methodName;
    }

    public String getOptionsJson() {
      return optionsJson;
    }

    @Override
    public String toString() {
      return pluginId + "." + methodName + " " + optionsJson;
    }
  }

  private final List<Call> calls = new ArrayList<>();

  public List<Call> getCalls() {
    return Collections.unmodifiableList(calls);
  }

  public void record(String pluginId, String methodName, String optionsJson) {
    calls.add(new Call(pluginId, methodName, optionsJson));
  }

  public boolean hasCall(String pluginId, String methodName) {
    for (Call call : calls) {
      if (call.getPluginId().equals(pluginId) && call.getMethodName().equals(methodName)) {
        return true;
      }
    }
    return false;
  }
}
