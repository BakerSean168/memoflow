package top.bakersean.memoflow;

import top.bakersean.memoflow.MobileT3NavigationPolicy.Decision;
import top.bakersean.memoflow.MobileT3NavigationPolicy.ValidatedTarget;

/**
 * Lifecycle and state controller for the independent T3 Code Android WebView container (issue #1690
 * C-a-3c-2).
 *
 * <p>Kept independent of Android framework classes so navigation handoff, container state
 * transitions ({@code open} / {@code updateBounds} / {@code show} / {@code hide} / {@code goBack} /
 * {@code close}), profile isolation ({@code clearProfile}), loading states, back capability, and
 * keyboard state deduplication can be unit tested directly on the JVM.
 */
final class MobileT3WebViewController {

  static final double MAX_BOUNDS_DP = 16_384.0;

  enum LoadState {
    START("start"),
    FINISH("finish"),
    FAIL("fail");

    final String wireValue;

    LoadState(String wireValue) {
      this.wireValue = wireValue;
    }
  }

  static final class ControllerException extends RuntimeException {
    final String code;

    ControllerException(String code, String message) {
      super(message);
      this.code = code;
    }
  }

  static final class Bounds {
    final int x;
    final int y;
    final int width;
    final int height;

    Bounds(int x, int y, int width, int height) {
      this.x = x;
      this.y = y;
      this.width = width;
      this.height = height;
    }

    static Bounds fromDoubles(Double x, Double y, Double width, Double height) {
      if (x == null || y == null || width == null || height == null) {
        throw new ControllerException("INVALID_BOUNDS", "bounds x, y, width, height are required");
      }
      if (
        !Double.isFinite(x) ||
        !Double.isFinite(y) ||
        !Double.isFinite(width) ||
        !Double.isFinite(height)
      ) {
        throw new ControllerException("INVALID_BOUNDS", "bounds values must be finite numbers");
      }
      if (x < 0 || y < 0 || width <= 0 || height <= 0) {
        throw new ControllerException("INVALID_BOUNDS", "bounds must be non-negative with positive size");
      }
      if (x > MAX_BOUNDS_DP || y > MAX_BOUNDS_DP || width > MAX_BOUNDS_DP || height > MAX_BOUNDS_DP) {
        throw new ControllerException("INVALID_BOUNDS", "bounds exceed allowed dimensions");
      }
      return new Bounds(
        (int) Math.round(x),
        (int) Math.round(y),
        (int) Math.max(1, Math.round(width)),
        (int) Math.max(1, Math.round(height))
      );
    }

    @Override
    public boolean equals(Object other) {
      if (this == other) return true;
      if (!(other instanceof Bounds)) return false;
      Bounds that = (Bounds) other;
      return x == that.x && y == that.y && width == that.width && height == that.height;
    }

    @Override
    public int hashCode() {
      int result = x;
      result = 31 * result + y;
      result = 31 * result + width;
      result = 31 * result + height;
      return result;
    }
  }

  static final class OpenRequest {
    final String url;
    final String origin;
    final String profileId;
    final Bounds bounds;
    final boolean visible;

    OpenRequest(String url, String origin, String profileId, Bounds bounds, boolean visible) {
      this.url = url;
      this.origin = origin;
      this.profileId = profileId;
      this.bounds = bounds;
      this.visible = visible;
    }
  }

  static final class OpenResult {
    final String origin;
    final String profileName;
    final boolean visible;
    final boolean reused;
    final boolean canGoBack;

    OpenResult(String origin, String profileName, boolean visible, boolean reused, boolean canGoBack) {
      this.origin = origin;
      this.profileName = profileName;
      this.visible = visible;
      this.reused = reused;
      this.canGoBack = canGoBack;
    }
  }

  static final class GoBackResult {
    final boolean handled;
    final boolean canGoBack;

    GoBackResult(boolean handled, boolean canGoBack) {
      this.handled = handled;
      this.canGoBack = canGoBack;
    }
  }

  static final class ClearProfileResult {
    final boolean cleared;
    final String profileName;
    final boolean isolated;
    final boolean supported;

    ClearProfileResult(boolean cleared, String profileName, boolean isolated, boolean supported) {
      this.cleared = cleared;
      this.profileName = profileName;
      this.isolated = isolated;
      this.supported = supported;
    }
  }

  interface EventListener {
    void onLoadState(
      LoadState state,
      String sanitizedUrl,
      Integer errorCode,
      String sanitizedDescription,
      boolean canGoBack
    );

    void onBackCapability(boolean canGoBack);

    void onKeyboardState(boolean visible, int height, int heightPx);
  }

  interface WebViewCallbacks {
    Decision shouldOverrideUrl(String url);

    void onPageStarted(String url, boolean canGoBack);

    void onPageFinished(String url, boolean canGoBack);

    void onPageFailed(String url, int errorCode, String description, boolean canGoBack);

    void onHistoryChanged(boolean canGoBack);
  }

  interface WebViewHandle {
    void loadUrl(String url);

    void stopLoading();

    void setBounds(Bounds bounds);

    void setVisible(boolean visible);

    boolean canGoBack();

    void goBack();

    void destroy();
  }

  interface ProfileBackend {
    boolean isMultiProfileSupported();

    WebViewHandle createWebView(
      String profileName,
      MobileT3NavigationPolicy policy,
      WebViewCallbacks callbacks
    );

    boolean clearProfile(String profileName);
  }

  interface ExternalLauncher {
    boolean openExternal(String url);
  }

  private final ProfileBackend backend;
  private final ExternalLauncher externalLauncher;
  private final EventListener listener;

  private WebViewHandle activeWebView;
  private String activeProfileName;
  private String activeOrigin;
  private String activeUrl;
  private Bounds activeBounds;
  private boolean visible;
  private boolean canGoBack;
  private boolean loading;
  private boolean hasKeyboardState;
  private boolean lastKeyboardVisible;
  private int lastKeyboardHeightPx;

  MobileT3WebViewController(
    ProfileBackend backend,
    ExternalLauncher externalLauncher,
    EventListener listener
  ) {
    this.backend = backend;
    this.externalLauncher = externalLauncher;
    this.listener = listener;
  }

  OpenResult open(OpenRequest request) {
    if (request == null) {
      throw new ControllerException("INVALID_REQUEST", "open request is required");
    }
    ValidatedTarget target = MobileT3NavigationPolicy.resolveInitialTarget(
      request.url,
      request.origin
    );
    if (target == null) {
      throw new ControllerException("INVALID_URL", "url must match a valid paired T3 origin");
    }
    String profileName = MobileT3NavigationPolicy.resolveProfileName(request.profileId);
    if (profileName == null || !MobileT3NavigationPolicy.isIsolatedProfileName(profileName)) {
      throw new ControllerException("INVALID_PROFILE_ID", "profileId is invalid");
    }
    if (!backend.isMultiProfileSupported()) {
      throw new ControllerException(
        "PROFILE_ISOLATION_UNAVAILABLE",
        "Android WebView multi-profile isolation is not supported on this device"
      );
    }

    // Reuse the live session when re-opening the same paired origin + isolated profile.
    if (
      activeWebView != null &&
      profileName.equals(activeProfileName) &&
      target.origin.equals(activeOrigin)
    ) {
      if (request.bounds != null) {
        activeBounds = request.bounds;
        activeWebView.setBounds(request.bounds);
      }
      visible = request.visible;
      activeWebView.setVisible(visible);
      if (!target.url.equals(activeUrl)) {
        activeUrl = target.url;
        activeWebView.loadUrl(target.url);
      }
      updateCanGoBack(activeWebView.canGoBack());
      return new OpenResult(activeOrigin, activeProfileName, visible, true, canGoBack);
    }

    // Different origin or profile: destroy the previous container instance before recreating.
    close();

    MobileT3NavigationPolicy policy = new MobileT3NavigationPolicy(target.origin);
    WebViewHandle handle = backend.createWebView(profileName, policy, new CallbacksForHandle(policy));
    activeWebView = handle;
    activeProfileName = profileName;
    activeOrigin = target.origin;
    activeUrl = target.url;
    activeBounds = request.bounds;
    visible = request.visible;
    canGoBack = false;
    loading = false;

    if (request.bounds != null) {
      handle.setBounds(request.bounds);
    }
    handle.setVisible(visible);
    handle.loadUrl(target.url);
    return new OpenResult(activeOrigin, activeProfileName, visible, false, canGoBack);
  }

  void updateBounds(Bounds bounds) {
    if (activeWebView == null) {
      throw new ControllerException("NOT_OPEN", "T3 WebView container is not open");
    }
    if (bounds == null) {
      throw new ControllerException("INVALID_BOUNDS", "bounds are required");
    }
    activeBounds = bounds;
    activeWebView.setBounds(bounds);
  }

  boolean show() {
    if (activeWebView == null) {
      throw new ControllerException("NOT_OPEN", "T3 WebView container is not open");
    }
    visible = true;
    activeWebView.setVisible(true);
    return true;
  }

  boolean hide() {
    if (activeWebView == null) {
      visible = false;
      return false;
    }
    // Preserve the live WebView session; hiding never destroys it.
    visible = false;
    activeWebView.setVisible(false);
    return false;
  }

  GoBackResult goBack() {
    if (activeWebView == null) {
      updateCanGoBack(false);
      return new GoBackResult(false, false);
    }
    boolean couldGoBack = activeWebView.canGoBack();
    if (!couldGoBack) {
      updateCanGoBack(false);
      return new GoBackResult(false, false);
    }
    activeWebView.goBack();
    boolean stillCanGoBack = activeWebView.canGoBack();
    updateCanGoBack(stillCanGoBack);
    return new GoBackResult(true, stillCanGoBack);
  }

  /**
   * Called by the Android system back button callback. A hidden or closed container never consumes
   * back presses meant for the MemoFlow host UI.
   */
  boolean handleSystemBackPressed() {
    if (activeWebView == null || !visible) {
      return false;
    }
    return goBack().handled;
  }

  void close() {
    WebViewHandle handle = activeWebView;
    activeWebView = null;
    activeProfileName = null;
    activeOrigin = null;
    activeUrl = null;
    activeBounds = null;
    visible = false;
    loading = false;
    updateCanGoBack(false);
    if (handle != null) {
      try {
        handle.stopLoading();
      } catch (RuntimeException ignored) {
        // Teardown is best effort.
      }
      handle.setVisible(false);
      handle.destroy();
    }
  }

  ClearProfileResult clearProfile(String rawProfileId) {
    String profileName = MobileT3NavigationPolicy.resolveProfileName(rawProfileId);
    if (profileName == null || !MobileT3NavigationPolicy.isIsolatedProfileName(profileName)) {
      throw new ControllerException("INVALID_PROFILE_ID", "profileId is invalid");
    }
    if (!backend.isMultiProfileSupported()) {
      return new ClearProfileResult(false, profileName, false, false);
    }
    // Chromium cannot delete a profile while a WebView is attached to it. Close only the matching
    // container; a container belonging to any other identity stays alive.
    if (activeWebView != null && profileName.equals(activeProfileName)) {
      close();
    }
    boolean cleared = backend.clearProfile(profileName);
    return new ClearProfileResult(cleared, profileName, true, true);
  }

  void onKeyboardInsetsChanged(boolean keyboardVisible, int heightPx, float density) {
    int safeHeightPx = keyboardVisible ? Math.max(0, heightPx) : 0;
    boolean safeVisible = keyboardVisible && safeHeightPx > 0;
    if (
      hasKeyboardState &&
      lastKeyboardVisible == safeVisible &&
      lastKeyboardHeightPx == safeHeightPx
    ) {
      return;
    }
    hasKeyboardState = true;
    lastKeyboardVisible = safeVisible;
    lastKeyboardHeightPx = safeHeightPx;
    float effectiveDensity = density > 0f ? density : 1f;
    int heightDp = Math.round(safeHeightPx / effectiveDensity);
    if (listener != null) {
      listener.onKeyboardState(safeVisible, heightDp, safeHeightPx);
    }
  }

  boolean isOpen() {
    return activeWebView != null;
  }

  boolean isVisible() {
    return visible;
  }

  boolean canGoBack() {
    return canGoBack;
  }

  boolean isLoading() {
    return loading;
  }

  boolean shouldInterceptSystemBack() {
    return activeWebView != null && visible && canGoBack;
  }

  String getActiveProfileName() {
    return activeProfileName;
  }

  String getActiveOrigin() {
    return activeOrigin;
  }

  Bounds getActiveBounds() {
    return activeBounds;
  }

  private void updateCanGoBack(boolean nextCanGoBack) {
    if (this.canGoBack == nextCanGoBack) {
      return;
    }
    this.canGoBack = nextCanGoBack;
    if (listener != null) {
      listener.onBackCapability(nextCanGoBack);
    }
  }

  private final class CallbacksForHandle implements WebViewCallbacks {
    private final MobileT3NavigationPolicy policy;

    CallbacksForHandle(MobileT3NavigationPolicy policy) {
      this.policy = policy;
    }

    @Override
    public Decision shouldOverrideUrl(String url) {
      Decision decision = policy.classify(url);
      if (decision == Decision.OPEN_EXTERNAL && externalLauncher != null) {
        externalLauncher.openExternal(url);
      }
      return decision;
    }

    @Override
    public void onPageStarted(String url, boolean historyCanGoBack) {
      if (activeWebView == null) return;
      loading = true;
      updateCanGoBack(historyCanGoBack);
      if (listener != null) {
        listener.onLoadState(
          LoadState.START,
          MobileT3NavigationPolicy.sanitizeUrlForEvent(url),
          null,
          null,
          historyCanGoBack
        );
      }
    }

    @Override
    public void onPageFinished(String url, boolean historyCanGoBack) {
      if (activeWebView == null) return;
      loading = false;
      updateCanGoBack(historyCanGoBack);
      if (listener != null) {
        listener.onLoadState(
          LoadState.FINISH,
          MobileT3NavigationPolicy.sanitizeUrlForEvent(url),
          null,
          null,
          historyCanGoBack
        );
      }
    }

    @Override
    public void onPageFailed(
      String url,
      int errorCode,
      String description,
      boolean historyCanGoBack
    ) {
      if (activeWebView == null) return;
      loading = false;
      updateCanGoBack(historyCanGoBack);
      if (listener != null) {
        listener.onLoadState(
          LoadState.FAIL,
          MobileT3NavigationPolicy.sanitizeUrlForEvent(url),
          errorCode,
          MobileT3NavigationPolicy.sanitizeErrorDescription(description),
          historyCanGoBack
        );
      }
    }

    @Override
    public void onHistoryChanged(boolean historyCanGoBack) {
      if (activeWebView == null) return;
      updateCanGoBack(historyCanGoBack);
    }
  }
}
