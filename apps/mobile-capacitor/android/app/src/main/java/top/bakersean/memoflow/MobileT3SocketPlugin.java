package top.bakersean.memoflow;

import android.os.Handler;
import android.os.Looper;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.net.URI;
import java.net.URISyntaxException;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * Capacitor plugin exposing raw native WebSocket connections to the T3 Code
 * mobile client (issue #1690 C-a-1).
 *
 * <p>Contract (mirrored by
 * {@code apps/web/src/platform/mobile/t3/native-websocket.ts}):
 *
 * <ul>
 *   <li>{@code open({ connectionId, url })} connects one socket;
 *   <li>{@code send({ connectionId, text })} writes a text frame;
 *   <li>{@code close({ connectionId, code? })} closes that socket only;
 *   <li>events {@code open} / {@code message} / {@code error} / {@code close} are echoed through
 *       {@code notifyListeners} with the owning {@code connectionId}.
 * </ul>
 *
 * <p><b>Status:</b> the transport implementation is intentionally not present in this change.
 * The Android plugin needs a WebSocket client whose version can be pinned and verified in this
 * repository's Gradle dependency resolution: OkHttp is declared by neither {@code app/build.gradle}
 * nor any cached dependency in this checkout, and adding an unvetted dependency is out of scope.
 * This typed stub keeps the bridge contract, connection-id validation and listener lifecycle
 * testable on the JVM without hand-writing an RFC 6455 client. Real-device transport stays blocked
 * on that dependency decision; see the C-a-1 PR description.
 */
@CapacitorPlugin(name = "MobileT3Socket")
public class MobileT3SocketPlugin extends Plugin {

  /** Injectable transport used by tests; production waits for the pinned dependency. */
  interface Transport {
    void connect(String connectionId, String url);

    void sendText(String connectionId, String text);

    void close(String connectionId, int code);
  }

  /** Events emitted to the WebView. Event names match the TypeScript bridge contract. */
  static final String EVENT_OPEN = "open";

  static final String EVENT_MESSAGE = "message";
  static final String EVENT_ERROR = "error";
  static final String EVENT_CLOSE = "close";
  static final int DEFAULT_CLOSE_CODE = 1000;
  static final int MIN_CLOSE_CODE = 1000;
  static final int MAX_CLOSE_CODE = 4999;

  /** Injectable event sink used only by JVM tests. */
  interface EventSink {
    void emit(String eventName, JSObject payload);
  }

  private final Map<String, String> connections = new HashMap<>();
  private final Transport transport;
  private final List<String> pendingNativeClose = new ArrayList<>();
  private EventSink eventSink;
  private Handler mainHandler;

  public MobileT3SocketPlugin() {
    this(null);
  }

  MobileT3SocketPlugin(Transport transport) {
    this.transport = transport;
  }

  @PluginMethod
  public void open(PluginCall call) {
    String connectionId = call.getString("connectionId");
    String url = call.getString("url");
    if (!isValidConnectionId(connectionId)) {
      reject(call, "connectionId is required", "INVALID_CONNECTION_ID");
      return;
    }
    if (!isWebSocketUrl(url)) {
      reject(call, "url must be a ws:// or wss:// URL", "INVALID_URL");
      return;
    }
    if (connections.containsKey(connectionId)) {
      reject(call, "connectionId is already open", "CONNECTION_EXISTS");
      return;
    }
    if (transport == null) {
      emitError(connectionId, "Native WebSocket transport is not implemented");
      reject(call, "Native WebSocket transport is not implemented", "TRANSPORT_UNAVAILABLE");
      return;
    }
    connections.put(connectionId, url);
    transport.connect(connectionId, url);
    call.resolve();
  }

  @PluginMethod
  public void send(PluginCall call) {
    String connectionId = call.getString("connectionId");
    String text = call.getString("text");
    if (!isLiveConnection(connectionId)) {
      reject(call, "Unknown connectionId", "UNKNOWN_CONNECTION");
      return;
    }
    if (text == null) {
      reject(call, "text is required", "INVALID_TEXT");
      return;
    }
    if (transport == null) {
      reject(call, "Native WebSocket transport is not implemented", "TRANSPORT_UNAVAILABLE");
      return;
    }
    transport.sendText(connectionId, text);
    call.resolve();
  }

  @PluginMethod
  public void close(PluginCall call) {
    String connectionId = call.getString("connectionId");
    if (!isLiveConnection(connectionId)) {
      call.resolve();
      return;
    }
    Integer requestedCode = call.getInt("code");
    int closeCode = requestedCode == null ? DEFAULT_CLOSE_CODE : requestedCode;
    if (!isKnownCloseCode(closeCode)) {
      reject(call, "Unsupported close code", "INVALID_CLOSE_CODE");
      return;
    }
    connections.remove(connectionId);
    pendingNativeClose.add(connectionId);
    if (transport != null) {
      transport.close(connectionId, closeCode);
    }
    call.resolve();
  }

  @Override
  public void handleOnDestroy() {
    super.handleOnDestroy();
    List<String> remaining = new ArrayList<>(connections.keySet());
    connections.clear();
    pendingNativeClose.addAll(remaining);
    if (transport != null) {
      for (String connectionId : remaining) {
        try {
          transport.close(connectionId, 1001);
        } catch (RuntimeException ignored) {
          // The activity is going away; a close failure has nowhere to report.
        }
      }
    }
  }

  /** Registers a live connection without a PluginCall; used by JVM tests. */
  boolean openConnectionForTests(String connectionId, String url) {
    if (!isValidConnectionId(connectionId) || !isWebSocketUrl(url)) return false;
    if (connections.containsKey(connectionId)) return false;
    if (transport != null) transport.connect(connectionId, url);
    connections.put(connectionId, url);
    return true;
  }

  void setEventSinkForTests(EventSink sink) {
    this.eventSink = sink;
  }

  void emitOpen(String connectionId) {
    if (!isLiveConnection(connectionId)) return;
    JSObject event = new JSObject();
    event.put("connectionId", connectionId);
    emit(EVENT_OPEN, event);
  }

  void emitMessage(String connectionId, String text) {
    if (!isLiveConnection(connectionId)) return;
    JSObject event = new JSObject();
    event.put("connectionId", connectionId);
    event.put("data", text);
    emit(EVENT_MESSAGE, event);
  }

  void emitError(String connectionId, String message) {
    if (!isLiveConnection(connectionId)) return;
    JSObject event = new JSObject();
    event.put("connectionId", connectionId);
    event.put("message", message == null ? "Native socket error" : message);
    emit(EVENT_ERROR, event);
  }

  void emitClose(String connectionId, int code, String reason) {
    boolean wasOpen = connections.remove(connectionId) != null;
    boolean wasClosing = pendingNativeClose.remove(connectionId);
    if (!wasOpen && !wasClosing) return;
    JSObject event = new JSObject();
    event.put("connectionId", connectionId);
    event.put("code", code);
    event.put("reason", reason == null ? "" : reason);
    event.put("wasClean", wasOpen);
    emit(EVENT_CLOSE, event);
  }

  private boolean isLiveConnection(String connectionId) {
    return connectionId != null && connections.containsKey(connectionId);
  }

  private void emit(String eventName, JSObject payload) {
    if (eventSink != null) {
      eventSink.emit(eventName, payload);
      return;
    }
    if (Looper.myLooper() == Looper.getMainLooper()) {
      notifyListeners(eventName, payload);
      return;
    }
    Handler handler = mainHandler;
    if (handler == null) {
      handler = new Handler(Looper.getMainLooper());
      mainHandler = handler;
    }
    handler.post(() -> notifyListeners(eventName, payload));
  }

  private static void reject(PluginCall call, String message, String code) {
    call.reject(message, code);
  }

  /**
   * Accept only ws/wss URLs. Query strings may carry ephemeral tickets; the plugin never logs or
   * echoes the URL back in events or rejection messages.
   */
  static boolean isWebSocketUrl(String value) {
    if (value == null) return false;
    try {
      URI uri = new URI(value);
      String scheme = uri.getScheme();
      String host = uri.getHost();
      return host != null
          && !host.isEmpty()
          && ("ws".equalsIgnoreCase(scheme) || "wss".equalsIgnoreCase(scheme));
    } catch (URISyntaxException error) {
      return false;
    }
  }

  static boolean isKnownCloseCode(int code) {
    return code == DEFAULT_CLOSE_CODE || code == 1001 || (code >= 3000 && code <= MAX_CLOSE_CODE);
  }

  static boolean isValidConnectionId(String connectionId) {
    return connectionId != null && !connectionId.isEmpty() && connectionId.length() <= 128;
  }
}
