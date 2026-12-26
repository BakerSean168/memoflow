package top.bakersean.memoflow;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import com.getcapacitor.JSObject;
import java.util.ArrayList;
import java.util.List;
import org.junit.Test;

/**
 * JVM tests for the C-a-1 native socket bridge contract (issue #1690).
 *
 * <p>These tests run without a device: they cover URL validation, close-code validation, connection
 * isolation and the listener event contract. The real native transport is not exercised here
 * because the dependency decision is still pending (see {@link MobileT3SocketPlugin}).
 */
public class MobileT3SocketPluginTest {

  private static final class RecordedEvent {
    final String name;
    final JSObject payload;

    RecordedEvent(String name, JSObject payload) {
      this.name = name;
      this.payload = payload;
    }
  }

  private static final class FakeTransport implements MobileT3SocketPlugin.Transport {
    final List<String> connected = new ArrayList<>();
    final List<String> sent = new ArrayList<>();
    final List<String> closed = new ArrayList<>();

    @Override
    public void connect(String connectionId, String url) {
      connected.add(connectionId + "|" + url);
    }

    @Override
    public void sendText(String connectionId, String text) {
      sent.add(connectionId + "|" + text);
    }

    @Override
    public void close(String connectionId, int code) {
      closed.add(connectionId + "|" + code);
    }
  }

  private static List<RecordedEvent> captureEvents(MobileT3SocketPlugin plugin) {
    List<RecordedEvent> events = new ArrayList<>();
    plugin.setEventSinkForTests((name, payload) -> events.add(new RecordedEvent(name, payload)));
    return events;
  }

  @Test
  public void acceptsOnlyWebSocketUrls() {
    assertTrue(MobileT3SocketPlugin.isWebSocketUrl("ws://192.168.1.20:4001/ws?ticket=abc"));
    assertTrue(MobileT3SocketPlugin.isWebSocketUrl("wss://relay.example.test/socket"));
    assertFalse(MobileT3SocketPlugin.isWebSocketUrl("http://192.168.1.20:4001/ws"));
    assertFalse(MobileT3SocketPlugin.isWebSocketUrl("https://relay.example.test/socket"));
    assertFalse(MobileT3SocketPlugin.isWebSocketUrl("not a url"));
    assertFalse(MobileT3SocketPlugin.isWebSocketUrl(""));
    assertFalse(MobileT3SocketPlugin.isWebSocketUrl(null));
  }

  @Test
  public void acceptsOnlyStandardCloseCodes() {
    assertTrue(MobileT3SocketPlugin.isKnownCloseCode(1000));
    assertTrue(MobileT3SocketPlugin.isKnownCloseCode(1001));
    assertTrue(MobileT3SocketPlugin.isKnownCloseCode(3000));
    assertTrue(MobileT3SocketPlugin.isKnownCloseCode(4999));
    assertFalse(MobileT3SocketPlugin.isKnownCloseCode(999));
    assertFalse(MobileT3SocketPlugin.isKnownCloseCode(1005));
    assertFalse(MobileT3SocketPlugin.isKnownCloseCode(2000));
    assertFalse(MobileT3SocketPlugin.isKnownCloseCode(5000));
  }

  @Test
  public void validatesConnectionIds() {
    assertTrue(MobileT3SocketPlugin.isValidConnectionId("native-ws-1"));
    assertFalse(MobileT3SocketPlugin.isValidConnectionId(""));
    assertFalse(MobileT3SocketPlugin.isValidConnectionId(null));
    assertFalse(MobileT3SocketPlugin.isValidConnectionId("x".repeat(129)));
  }

  @Test
  public void emitsEventsOnlyForLiveConnections() {
    FakeTransport transport = new FakeTransport();
    MobileT3SocketPlugin plugin = new MobileT3SocketPlugin(transport);
    List<RecordedEvent> events = captureEvents(plugin);

    plugin.emitOpen("conn-unknown");
    plugin.emitMessage("conn-unknown", "{\"type\":\"ping\"}");
    assertEquals(0, events.size());

    assertTrue(plugin.openConnectionForTests("conn-a", "ws://192.168.1.20:4001/ws"));
    assertTrue(plugin.openConnectionForTests("conn-b", "ws://192.168.1.20:4001/ws"));
    assertFalse(plugin.openConnectionForTests("conn-a", "ws://192.168.1.20:4001/ws"));
    assertEquals(2, transport.connected.size());
    assertEquals("conn-a|ws://192.168.1.20:4001/ws", transport.connected.get(0));

    plugin.emitOpen("conn-a");
    plugin.emitMessage("conn-a", "{\"type\":\"ping\"}");
    plugin.emitOpen("conn-b");
    plugin.emitMessage("conn-b", "for-b");
    plugin.emitClose("conn-a", 1000, "done");

    assertEquals(5, events.size());
    assertEquals("open", events.get(0).name);
    assertEquals("conn-a", events.get(0).payload.getString("connectionId"));
    assertEquals("message", events.get(1).name);
    assertEquals("{\"type\":\"ping\"}", events.get(1).payload.getString("data"));
    assertEquals("conn-a", events.get(1).payload.getString("connectionId"));
    assertEquals("open", events.get(2).name);
    assertEquals("conn-b", events.get(2).payload.getString("connectionId"));
    assertEquals("message", events.get(3).name);
    assertEquals("for-b", events.get(3).payload.getString("data"));
    assertEquals("close", events.get(4).name);
    assertEquals("conn-a", events.get(4).payload.getString("connectionId"));
    assertEquals(1000, events.get(4).payload.optInt("code"));

    // Frames after close are dropped and never reach the WebView listener.
    plugin.emitMessage("conn-a", "late-frame");
    plugin.emitOpen("conn-a");
    plugin.emitClose("conn-a", 1000, "duplicate");
    assertEquals(5, events.size());

    // Connection b stays alive after connection a closed.
    plugin.emitMessage("conn-b", "still-alive");
    assertEquals(6, events.size());
  }

  @Test
  public void emitsErrorForKnownConnectionAndDropsUnknown() {
    MobileT3SocketPlugin plugin = new MobileT3SocketPlugin(new FakeTransport());
    List<RecordedEvent> events = captureEvents(plugin);

    plugin.emitError("conn-a", "Native WebSocket transport is not implemented");
    assertEquals(0, events.size());

    assertTrue(plugin.openConnectionForTests("conn-a", "ws://192.168.1.20:4001/ws"));
    plugin.emitError("conn-a", "Native WebSocket transport is not implemented");
    assertEquals(1, events.size());
    assertEquals("error", events.get(0).name);
    assertEquals("conn-a", events.get(0).payload.getString("connectionId"));
    assertEquals(
        "Native WebSocket transport is not implemented", events.get(0).payload.getString("message"));
  }
}
