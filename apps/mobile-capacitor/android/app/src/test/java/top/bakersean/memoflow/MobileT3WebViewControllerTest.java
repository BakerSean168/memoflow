package top.bakersean.memoflow;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import org.junit.Test;
import top.bakersean.memoflow.MobileT3NavigationPolicy.Decision;
import top.bakersean.memoflow.MobileT3WebViewController.Bounds;
import top.bakersean.memoflow.MobileT3WebViewController.ClearProfileResult;
import top.bakersean.memoflow.MobileT3WebViewController.ControllerException;
import top.bakersean.memoflow.MobileT3WebViewController.GoBackResult;
import top.bakersean.memoflow.MobileT3WebViewController.LoadState;
import top.bakersean.memoflow.MobileT3WebViewController.OpenRequest;
import top.bakersean.memoflow.MobileT3WebViewController.OpenResult;
import top.bakersean.memoflow.MobileT3WebViewController.WebViewCallbacks;
import top.bakersean.memoflow.MobileT3WebViewController.WebViewHandle;

/**
 * JVM tests for {@link MobileT3WebViewController} lifecycle, isolation, back-button handoff,
 * loading state, and keyboard state deduplication (issue #1690 C-a-3c-2).
 */
public class MobileT3WebViewControllerTest {

  private static final class FakeWebViewHandle implements WebViewHandle {
    final String profileName;
    final WebViewCallbacks callbacks;
    final List<String> loadedUrls = new ArrayList<>();
    Bounds bounds;
    boolean visible;
    boolean destroyed;
    boolean stopped;
    int backStackDepth;

    FakeWebViewHandle(String profileName, WebViewCallbacks callbacks) {
      this.profileName = profileName;
      this.callbacks = callbacks;
    }

    @Override
    public void loadUrl(String url) {
      loadedUrls.add(url);
    }

    @Override
    public void stopLoading() {
      stopped = true;
    }

    @Override
    public void setBounds(Bounds bounds) {
      this.bounds = bounds;
    }

    @Override
    public void setVisible(boolean visible) {
      this.visible = visible;
    }

    @Override
    public boolean canGoBack() {
      return backStackDepth > 0;
    }

    @Override
    public void goBack() {
      if (backStackDepth > 0) backStackDepth -= 1;
    }

    @Override
    public void destroy() {
      destroyed = true;
    }
  }

  private static final class FakeProfileBackend implements MobileT3WebViewController.ProfileBackend {
    boolean multiProfileSupported = true;
    final List<FakeWebViewHandle> created = new ArrayList<>();
    final List<String> clearedProfiles = new ArrayList<>();
    final Set<String> storedProfiles = new HashSet<>(Arrays.asList("Default", "memoflow_t3_a", "memoflow_t3_b"));

    @Override
    public boolean isMultiProfileSupported() {
      return multiProfileSupported;
    }

    @Override
    public WebViewHandle createWebView(
      String profileName,
      MobileT3NavigationPolicy policy,
      WebViewCallbacks callbacks
    ) {
      FakeWebViewHandle handle = new FakeWebViewHandle(profileName, callbacks);
      created.add(handle);
      storedProfiles.add(profileName);
      return handle;
    }

    @Override
    public boolean clearProfile(String profileName) {
      clearedProfiles.add(profileName);
      storedProfiles.remove(profileName);
      return true;
    }
  }

  private static final class RecordedLoadEvent {
    final LoadState state;
    final String url;
    final Integer errorCode;
    final String description;
    final boolean canGoBack;

    RecordedLoadEvent(LoadState state, String url, Integer errorCode, String description, boolean canGoBack) {
      this.state = state;
      this.url = url;
      this.errorCode = errorCode;
      this.description = description;
      this.canGoBack = canGoBack;
    }
  }

  private static final class RecordingListener implements MobileT3WebViewController.EventListener {
    final List<RecordedLoadEvent> loadEvents = new ArrayList<>();
    final List<Boolean> backEvents = new ArrayList<>();
    final List<String> keyboardEvents = new ArrayList<>();

    @Override
    public void onLoadState(
      LoadState state,
      String sanitizedUrl,
      Integer errorCode,
      String sanitizedDescription,
      boolean canGoBack
    ) {
      loadEvents.add(new RecordedLoadEvent(state, sanitizedUrl, errorCode, sanitizedDescription, canGoBack));
    }

    @Override
    public void onBackCapability(boolean canGoBack) {
      backEvents.add(canGoBack);
    }

    @Override
    public void onKeyboardState(boolean visible, int height, int heightPx) {
      keyboardEvents.add(visible + ":" + height + ":" + heightPx);
    }
  }

  @Test
  public void opensHidesShowsReusesAndClosesWithoutDestroyingOnHide() {
    FakeProfileBackend backend = new FakeProfileBackend();
    List<String> externalUrls = new ArrayList<>();
    RecordingListener listener = new RecordingListener();
    MobileT3WebViewController controller = new MobileT3WebViewController(
      backend,
      externalUrls::add,
      listener
    );

    Bounds initial = new Bounds(0, 48, 390, 700);
    OpenResult opened = controller.open(
      new OpenRequest("http://192.168.1.20:3773/", "http://192.168.1.20:3773", "a", initial, true)
    );
    assertFalse(opened.reused);
    assertTrue(opened.visible);
    assertEquals("memoflow_t3_a", opened.profileName);
    assertEquals(1, backend.created.size());
    FakeWebViewHandle handle = backend.created.get(0);
    assertEquals(initial, handle.bounds);
    assertTrue(handle.visible);
    assertFalse(handle.destroyed);

    Bounds resized = new Bounds(0, 64, 390, 620);
    controller.updateBounds(resized);
    assertEquals(resized, controller.getActiveBounds());
    assertEquals(resized, handle.bounds);

    // Hide must NOT destroy the live session.
    assertFalse(controller.hide());
    assertTrue(controller.isOpen());
    assertFalse(controller.isVisible());
    assertFalse(handle.visible);
    assertFalse(handle.destroyed);

    // Show restores the same WebView instance.
    assertTrue(controller.show());
    assertTrue(controller.isVisible());
    assertTrue(handle.visible);
    assertFalse(handle.destroyed);

    // Re-opening the same origin + profile reuses the live instance.
    OpenResult reused = controller.open(
      new OpenRequest("http://192.168.1.20:3773/", null, "a", initial, true)
    );
    assertTrue(reused.reused);
    assertEquals(1, backend.created.size());
    assertEquals(1, handle.loadedUrls.size());

    // Close destroys the container without clearing profile storage.
    controller.close();
    assertFalse(controller.isOpen());
    assertFalse(controller.isVisible());
    assertTrue(handle.stopped);
    assertTrue(handle.destroyed);
    assertTrue(backend.clearedProfiles.isEmpty());
    assertTrue(backend.storedProfiles.contains("memoflow_t3_a"));
  }

  @Test
  public void failsClosedWhenMultiProfileIsolationIsUnavailable() {
    FakeProfileBackend backend = new FakeProfileBackend();
    backend.multiProfileSupported = false;
    MobileT3WebViewController controller = new MobileT3WebViewController(backend, url -> true, null);

    try {
      controller.open(new OpenRequest("http://192.168.1.20:3773/", null, "a", null, true));
      fail("expected PROFILE_ISOLATION_UNAVAILABLE");
    } catch (ControllerException expected) {
      assertEquals("PROFILE_ISOLATION_UNAVAILABLE", expected.code);
    }
    assertTrue(backend.created.isEmpty());

    ClearProfileResult cleared = controller.clearProfile("a");
    assertFalse(cleared.cleared);
    assertFalse(cleared.isolated);
    assertFalse(cleared.supported);
  }

  @Test
  public void clearProfileIsolatesDefaultAndOtherIdentities() {
    FakeProfileBackend backend = new FakeProfileBackend();
    MobileT3WebViewController controller = new MobileT3WebViewController(backend, url -> true, null);

    controller.open(new OpenRequest("http://192.168.1.20:3773/", null, "a", null, true));
    FakeWebViewHandle handleA = backend.created.get(0);

    // Reject clearing Chromium's Default profile.
    try {
      controller.clearProfile("Default");
      fail("expected INVALID_PROFILE_ID");
    } catch (ControllerException expected) {
      assertEquals("INVALID_PROFILE_ID", expected.code);
    }
    assertTrue(backend.storedProfiles.contains("Default"));
    assertFalse(handleA.destroyed);

    // Clearing identity B must leave active container for identity A alive.
    ClearProfileResult clearedB = controller.clearProfile("b");
    assertTrue(clearedB.cleared);
    assertTrue(clearedB.isolated);
    assertTrue(clearedB.supported);
    assertEquals("memoflow_t3_b", clearedB.profileName);
    assertFalse(backend.storedProfiles.contains("memoflow_t3_b"));
    assertTrue(backend.storedProfiles.contains("Default"));
    assertTrue(backend.storedProfiles.contains("memoflow_t3_a"));
    assertFalse(handleA.destroyed);
    assertTrue(controller.isOpen());

    // Clearing identity A closes A's active container first and removes only A's profile.
    ClearProfileResult clearedA = controller.clearProfile("a");
    assertTrue(clearedA.cleared);
    assertTrue(handleA.destroyed);
    assertFalse(controller.isOpen());
    assertFalse(backend.storedProfiles.contains("memoflow_t3_a"));
    assertTrue(backend.storedProfiles.contains("Default"));
  }

  @Test
  public void handlesBackCapabilityAndDelegatesWhenHiddenOrAtRoot() {
    FakeProfileBackend backend = new FakeProfileBackend();
    RecordingListener listener = new RecordingListener();
    MobileT3WebViewController controller = new MobileT3WebViewController(backend, url -> true, listener);

    assertFalse(controller.handleSystemBackPressed());
    GoBackResult whenClosed = controller.goBack();
    assertFalse(whenClosed.handled);
    assertFalse(whenClosed.canGoBack);

    controller.open(new OpenRequest("http://192.168.1.20:3773/", null, "a", null, true));
    FakeWebViewHandle handle = backend.created.get(0);
    assertFalse(controller.shouldInterceptSystemBack());

    handle.backStackDepth = 2;
    handle.callbacks.onHistoryChanged(true);
    assertTrue(controller.canGoBack());
    assertTrue(controller.shouldInterceptSystemBack());
    assertEquals(Arrays.asList(true), listener.backEvents);

    // When hidden, system back must go to the host rather than the hidden WebView.
    controller.hide();
    assertFalse(controller.shouldInterceptSystemBack());
    assertFalse(controller.handleSystemBackPressed());
    assertEquals(2, handle.backStackDepth);

    // When visible again, first back press navigates inside the WebView (still can go back).
    controller.show();
    assertTrue(controller.shouldInterceptSystemBack());
    assertTrue(controller.handleSystemBackPressed());
    assertEquals(1, handle.backStackDepth);
    assertTrue(controller.canGoBack());

    // Second back press returns to root and notifies host that canGoBack is now false.
    GoBackResult second = controller.goBack();
    assertTrue(second.handled);
    assertFalse(second.canGoBack);
    assertFalse(controller.shouldInterceptSystemBack());
    assertEquals(Arrays.asList(true, false), listener.backEvents);

    // Third back press hands back to host.
    GoBackResult third = controller.goBack();
    assertFalse(third.handled);
    assertFalse(third.canGoBack);
  }

  @Test
  public void reportsSanitizedLoadStatesOpensExternalLinksAndDeduplicatesKeyboardEvents() {
    FakeProfileBackend backend = new FakeProfileBackend();
    List<String> externalUrls = new ArrayList<>();
    RecordingListener listener = new RecordingListener();
    MobileT3WebViewController controller = new MobileT3WebViewController(
      backend,
      externalUrls::add,
      listener
    );

    controller.open(new OpenRequest("http://192.168.1.20:3773/pair#token=secret-1", null, "a", null, true));
    FakeWebViewHandle handle = backend.created.get(0);

    assertEquals(Decision.ALLOW, handle.callbacks.shouldOverrideUrl("http://192.168.1.20:3773/welcome"));
    assertEquals(Decision.OPEN_EXTERNAL, handle.callbacks.shouldOverrideUrl("https://github.com/t3"));
    assertEquals(Decision.BLOCK, handle.callbacks.shouldOverrideUrl("javascript:alert(1)"));
    assertEquals(Arrays.asList("https://github.com/t3"), externalUrls);

    handle.callbacks.onPageStarted("http://192.168.1.20:3773/pair#token=secret-1", false);
    assertTrue(controller.isLoading());
    handle.callbacks.onPageFinished("http://192.168.1.20:3773/welcome", true);
    assertFalse(controller.isLoading());
    handle.callbacks.onPageFailed(
      "http://192.168.1.20:3773/pair?token=secret-2",
      -6,
      "Failed http://192.168.1.20:3773/pair?token=secret-2",
      true
    );

    assertEquals(3, listener.loadEvents.size());
    assertEquals(LoadState.START, listener.loadEvents.get(0).state);
    assertEquals("http://192.168.1.20:3773/pair", listener.loadEvents.get(0).url);
    assertEquals(LoadState.FINISH, listener.loadEvents.get(1).state);
    assertEquals(LoadState.FAIL, listener.loadEvents.get(2).state);
    assertEquals(Integer.valueOf(-6), listener.loadEvents.get(2).errorCode);
    assertFalse(listener.loadEvents.get(2).description.contains("secret-2"));

    // Keyboard deduplication and density conversion.
    controller.onKeyboardInsetsChanged(true, 900, 3.0f);
    controller.onKeyboardInsetsChanged(true, 900, 3.0f);
    controller.onKeyboardInsetsChanged(false, 900, 3.0f);
    controller.onKeyboardInsetsChanged(false, 0, 3.0f);
    assertEquals(Arrays.asList("true:300:900", "false:0:0"), listener.keyboardEvents);
  }

  @Test
  public void rejectsOperationsWhenContainerIsClosedOrBoundsAreInvalid() {
    FakeProfileBackend backend = new FakeProfileBackend();
    MobileT3WebViewController controller = new MobileT3WebViewController(backend, url -> true, null);

    try {
      controller.show();
      fail("expected NOT_OPEN");
    } catch (ControllerException expected) {
      assertEquals("NOT_OPEN", expected.code);
    }
    try {
      controller.updateBounds(new Bounds(0, 0, 100, 100));
      fail("expected NOT_OPEN");
    } catch (ControllerException expected) {
      assertEquals("NOT_OPEN", expected.code);
    }
    try {
      Bounds.fromDoubles(0.0, 0.0, 0.0, 100.0);
      fail("expected INVALID_BOUNDS");
    } catch (ControllerException expected) {
      assertEquals("INVALID_BOUNDS", expected.code);
    }
    assertNull(controller.getActiveOrigin());
  }
}
