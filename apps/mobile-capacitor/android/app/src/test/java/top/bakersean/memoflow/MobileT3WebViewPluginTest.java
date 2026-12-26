package top.bakersean.memoflow;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import com.getcapacitor.JSObject;
import java.util.ArrayList;
import java.util.List;
import org.json.JSONException;
import org.junit.Test;
import top.bakersean.memoflow.MobileT3WebViewController.Bounds;
import top.bakersean.memoflow.MobileT3WebViewController.LoadState;

/**
 * JVM tests for {@link MobileT3WebViewPlugin} event payloads and bounds parsing (issue #1690
 * C-a-3c-2).
 */
public class MobileT3WebViewPluginTest {

  private static final class RecordedEvent {
    final String name;
    final JSObject payload;

    RecordedEvent(String name, JSObject payload) {
      this.name = name;
      this.payload = payload;
    }
  }

  @Test
  public void emitsExpectedLoadStateBackCapabilityAndKeyboardStateEvents() throws JSONException {
    MobileT3WebViewPlugin plugin = new MobileT3WebViewPlugin();
    List<RecordedEvent> events = new ArrayList<>();
    plugin.setEventSinkForTests((name, payload) -> events.add(new RecordedEvent(name, payload)));

    plugin.emitLoadStateForTests(LoadState.START, "http://192.168.1.20:3773/pair", null, null, false);
    plugin.emitLoadStateForTests(
      LoadState.FAIL,
      "http://192.168.1.20:3773/pair",
      -2,
      "Connection failed",
      true
    );
    plugin.emitBackCapabilityForTests(true);
    plugin.emitKeyboardStateForTests(true, 300, 900);

    assertEquals(4, events.size());
    assertEquals("loadState", events.get(0).name);
    assertEquals("start", events.get(0).payload.getString("state"));
    assertEquals("http://192.168.1.20:3773/pair", events.get(0).payload.getString("url"));
    assertFalse(events.get(0).payload.getBoolean("canGoBack"));

    assertEquals("loadState", events.get(1).name);
    assertEquals("fail", events.get(1).payload.getString("state"));
    assertEquals(Integer.valueOf(-2), events.get(1).payload.getInteger("errorCode"));
    assertEquals("Connection failed", events.get(1).payload.getString("description"));
    assertTrue(events.get(1).payload.getBoolean("canGoBack"));

    assertEquals("backCapability", events.get(2).name);
    assertTrue(events.get(2).payload.getBoolean("canGoBack"));

    assertEquals("keyboardState", events.get(3).name);
    assertTrue(events.get(3).payload.getBoolean("visible"));
    assertEquals(Integer.valueOf(300), events.get(3).payload.getInteger("height"));
    assertEquals(Integer.valueOf(900), events.get(3).payload.getInteger("heightPx"));
  }

  @Test
  public void parsesValidBoundsFromJsObject() {
    JSObject obj = new JSObject();
    obj.put("x", 0.0);
    obj.put("y", 48.2);
    obj.put("width", 390.6);
    obj.put("height", 700.1);

    Bounds bounds = MobileT3WebViewPlugin.parseBounds(obj);
    assertEquals(0, bounds.x);
    assertEquals(48, bounds.y);
    assertEquals(391, bounds.width);
    assertEquals(700, bounds.height);
  }
}
