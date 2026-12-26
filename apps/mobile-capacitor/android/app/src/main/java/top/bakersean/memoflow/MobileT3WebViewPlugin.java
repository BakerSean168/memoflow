package top.bakersean.memoflow;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.os.Message;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import androidx.activity.OnBackPressedCallback;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.webkit.Profile;
import androidx.webkit.ProfileStore;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import org.json.JSONException;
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
 * Capacitor plugin exposing an independent native Android WebView container for the full T3 Code
 * Web UI (issue #1690 C-a-3c-2).
 *
 * <p>Contract (mirrored by {@code apps/web/src/platform/mobile/t3/native-webview.ts}):
 *
 * <ul>
 *   <li>{@code open({ url, origin?, profileId?, bounds?, visible? })} creates or reuses a
 *       profile-isolated WebView pinned to the paired desktop T3 origin;
 *   <li>{@code updateBounds({ x, y, width, height })} repositions/resizes the container (dp/CSS px);
 *   <li>{@code show()} / {@code hide()} toggle visibility without destroying the live session;
 *   <li>{@code goBack()} navigates inside the WebView if possible and reports {@code handled};
 *   <li>{@code close()} destroys the WebView container without wiping profile storage;
 *   <li>{@code clearProfile({ profileId? })} wipes only that isolated {@code memoflow_t3_*}
 *       data partition and never touches MemoFlow's {@code Default} profile;
 *   <li>events: {@code loadState}, {@code backCapability}, {@code keyboardState}.
 * </ul>
 */
@CapacitorPlugin(name = "MobileT3WebView")
public class MobileT3WebViewPlugin extends Plugin {

  static final String EVENT_LOAD_STATE = "loadState";
  static final String EVENT_BACK_CAPABILITY = "backCapability";
  static final String EVENT_KEYBOARD_STATE = "keyboardState";

  /** Injectable event sink used only by JVM tests. */
  interface EventSink {
    void emit(String eventName, JSObject payload);
  }

  private MobileT3WebViewController controller;
  private OnBackPressedCallback backPressedCallback;
  private View insetsTargetView;
  private EventSink eventSink;

  @Override
  public void load() {
    ensureController();
    Activity activity = getActivity();
    if (activity == null) return;
    activity.runOnUiThread(() -> {
      attachBackCallback(activity);
      attachKeyboardListener(activity);
    });
  }

  @PluginMethod
  public void open(final PluginCall call) {
    final String url = call.getString("url");
    final String origin = call.getString("origin");
    final String profileId = call.getString("profileId");
    final Boolean visibleOpt = call.getBoolean("visible");
    final boolean visible = visibleOpt == null || visibleOpt;
    final JSObject boundsObj = call.getObject("bounds");
    runOnUi(call, () -> {
      Bounds bounds = boundsObj == null ? null : parseBounds(boundsObj);
      OpenResult result = ensureController().open(
        new OpenRequest(url, origin, profileId, bounds, visible)
      );
      syncBackCallback();
      JSObject response = new JSObject();
      response.put("origin", result.origin);
      response.put("profileName", result.profileName);
      response.put("visible", result.visible);
      response.put("reused", result.reused);
      response.put("canGoBack", result.canGoBack);
      call.resolve(response);
    });
  }

  @PluginMethod
  public void updateBounds(final PluginCall call) {
    final Bounds bounds;
    try {
      bounds = parseBounds(call.getData());
    } catch (ControllerException error) {
      call.reject(error.getMessage(), error.code);
      return;
    }
    runOnUi(call, () -> {
      ensureController().updateBounds(bounds);
      call.resolve();
    });
  }

  @PluginMethod
  public void show(final PluginCall call) {
    runOnUi(call, () -> {
      boolean visible = ensureController().show();
      syncBackCallback();
      JSObject response = new JSObject();
      response.put("visible", visible);
      call.resolve(response);
    });
  }

  @PluginMethod
  public void hide(final PluginCall call) {
    runOnUi(call, () -> {
      boolean visible = ensureController().hide();
      syncBackCallback();
      JSObject response = new JSObject();
      response.put("visible", visible);
      call.resolve(response);
    });
  }

  @PluginMethod
  public void goBack(final PluginCall call) {
    runOnUi(call, () -> {
      GoBackResult result = ensureController().goBack();
      syncBackCallback();
      JSObject response = new JSObject();
      response.put("handled", result.handled);
      response.put("canGoBack", result.canGoBack);
      call.resolve(response);
    });
  }

  @PluginMethod
  public void close(final PluginCall call) {
    runOnUi(call, () -> {
      ensureController().close();
      syncBackCallback();
      call.resolve();
    });
  }

  @PluginMethod
  public void clearProfile(final PluginCall call) {
    final String profileId = call.getString("profileId");
    runOnUi(call, () -> {
      ClearProfileResult result = ensureController().clearProfile(profileId);
      syncBackCallback();
      JSObject response = new JSObject();
      response.put("cleared", result.cleared);
      response.put("profileName", result.profileName);
      response.put("isolated", result.isolated);
      response.put("supported", result.supported);
      call.resolve(response);
    });
  }

  @Override
  protected void handleOnDestroy() {
    super.handleOnDestroy();
    Activity activity = getActivity();
    if (activity != null) {
      activity.runOnUiThread(this::tearDownOnUi);
    } else if (controller != null) {
      controller.close();
    }
  }

  void setEventSinkForTests(EventSink sink) {
    this.eventSink = sink;
  }

  void emitLoadStateForTests(
    LoadState state,
    String url,
    Integer errorCode,
    String description,
    boolean canGoBack
  ) {
    emitLoadState(state, url, errorCode, description, canGoBack);
  }

  void emitBackCapabilityForTests(boolean canGoBack) {
    emitBackCapability(canGoBack);
  }

  void emitKeyboardStateForTests(boolean visible, int height, int heightPx) {
    emitKeyboardState(visible, height, heightPx);
  }

  private void runOnUi(final PluginCall call, final Runnable action) {
    Activity activity = getActivity();
    if (activity == null) {
      call.reject("Activity is unavailable", "ACTIVITY_UNAVAILABLE");
      return;
    }
    activity.runOnUiThread(() -> {
      try {
        action.run();
      } catch (ControllerException error) {
        call.reject(error.getMessage(), error.code);
      } catch (RuntimeException error) {
        call.reject("T3 WebView operation failed", "CONTAINER_FAILED");
      }
    });
  }

  private MobileT3WebViewController ensureController() {
    if (controller == null) {
      controller = new MobileT3WebViewController(
        new AndroidProfileBackend(),
        this::openInSystemBrowser,
        new MobileT3WebViewController.EventListener() {
          @Override
          public void onLoadState(
            LoadState state,
            String sanitizedUrl,
            Integer errorCode,
            String sanitizedDescription,
            boolean canGoBack
          ) {
            emitLoadState(state, sanitizedUrl, errorCode, sanitizedDescription, canGoBack);
          }

          @Override
          public void onBackCapability(boolean canGoBack) {
            syncBackCallback();
            emitBackCapability(canGoBack);
          }

          @Override
          public void onKeyboardState(boolean visible, int height, int heightPx) {
            emitKeyboardState(visible, height, heightPx);
          }
        }
      );
    }
    return controller;
  }

  private void attachBackCallback(Activity activity) {
    if (backPressedCallback != null || !(activity instanceof AppCompatActivity)) {
      return;
    }
    AppCompatActivity appCompatActivity = (AppCompatActivity) activity;
    backPressedCallback = new OnBackPressedCallback(false) {
      @Override
      public void handleOnBackPressed() {
        boolean handled = controller != null && controller.handleSystemBackPressed();
        syncBackCallback();
        if (!handled) {
          setEnabled(false);
          appCompatActivity.getOnBackPressedDispatcher().onBackPressed();
        }
      }
    };
    appCompatActivity.getOnBackPressedDispatcher().addCallback(appCompatActivity, backPressedCallback);
  }

  private void syncBackCallback() {
    if (backPressedCallback != null && controller != null) {
      backPressedCallback.setEnabled(controller.shouldInterceptSystemBack());
    }
  }

  private void attachKeyboardListener(Activity activity) {
    if (insetsTargetView != null) return;
    View root = activity.findViewById(android.R.id.content);
    if (root == null) return;
    insetsTargetView = root;
    final float density = activity.getResources().getDisplayMetrics().density;
    ViewCompat.setOnApplyWindowInsetsListener(root, (view, windowInsets) -> {
      Insets imeInsets = windowInsets.getInsets(WindowInsetsCompat.Type.ime());
      boolean imeVisible = windowInsets.isVisible(WindowInsetsCompat.Type.ime());
      ensureController().onKeyboardInsetsChanged(imeVisible, imeInsets.bottom, density);
      // Forward insets untouched so MemoFlow's main WebView continues receiving its own layout.
      return ViewCompat.onApplyWindowInsets(view, windowInsets);
    });
  }

  private void tearDownOnUi() {
    if (insetsTargetView != null) {
      ViewCompat.setOnApplyWindowInsetsListener(insetsTargetView, null);
      insetsTargetView = null;
    }
    if (backPressedCallback != null) {
      backPressedCallback.remove();
      backPressedCallback = null;
    }
    if (controller != null) {
      controller.close();
    }
  }

  private void emitLoadState(
    LoadState state,
    String sanitizedUrl,
    Integer errorCode,
    String sanitizedDescription,
    boolean canGoBack
  ) {
    JSObject payload = new JSObject();
    payload.put("state", state.wireValue);
    payload.put("url", sanitizedUrl == null ? "" : sanitizedUrl);
    payload.put("canGoBack", canGoBack);
    if (errorCode != null) {
      payload.put("errorCode", errorCode);
    }
    if (sanitizedDescription != null && !sanitizedDescription.isEmpty()) {
      payload.put("description", sanitizedDescription);
    }
    emit(EVENT_LOAD_STATE, payload);
  }

  private void emitBackCapability(boolean canGoBack) {
    JSObject payload = new JSObject();
    payload.put("canGoBack", canGoBack);
    emit(EVENT_BACK_CAPABILITY, payload);
  }

  private void emitKeyboardState(boolean visible, int height, int heightPx) {
    JSObject payload = new JSObject();
    payload.put("visible", visible);
    payload.put("height", height);
    payload.put("heightPx", heightPx);
    emit(EVENT_KEYBOARD_STATE, payload);
  }

  private void emit(String eventName, JSObject payload) {
    if (eventSink != null) {
      eventSink.emit(eventName, payload);
      return;
    }
    notifyListeners(eventName, payload);
  }

  private boolean openInSystemBrowser(String url) {
    if (MobileT3NavigationPolicy.extractOrigin(url) == null) {
      return false;
    }
    Activity activity = getActivity();
    if (activity == null) return false;
    try {
      Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
      intent.addCategory(Intent.CATEGORY_BROWSABLE);
      intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
      activity.startActivity(intent);
      return true;
    } catch (RuntimeException ignored) {
      return false;
    }
  }

  static Bounds parseBounds(JSObject obj) {
    if (obj == null) {
      throw new ControllerException("INVALID_BOUNDS", "bounds are required");
    }
    return Bounds.fromDoubles(
      readFiniteNumber(obj, "x"),
      readFiniteNumber(obj, "y"),
      readFiniteNumber(obj, "width"),
      readFiniteNumber(obj, "height")
    );
  }

  private static Double readFiniteNumber(JSObject obj, String key) {
    if (!obj.has(key) || obj.isNull(key)) return null;
    try {
      return obj.getDouble(key);
    } catch (JSONException | RuntimeException error) {
      return null;
    }
  }

  private final class AndroidProfileBackend implements MobileT3WebViewController.ProfileBackend {

    @Override
    public boolean isMultiProfileSupported() {
      return WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE);
    }

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    public WebViewHandle createWebView(
      String profileName,
      MobileT3NavigationPolicy policy,
      WebViewCallbacks callbacks
    ) {
      if (!MobileT3NavigationPolicy.isIsolatedProfileName(profileName)) {
        throw new ControllerException("INVALID_PROFILE_ID", "Refusing non-isolated WebView profile");
      }
      Activity activity = getActivity();
      if (activity == null) {
        throw new ControllerException("ACTIVITY_UNAVAILABLE", "Activity is unavailable");
      }
      ViewGroup contentRoot = activity.findViewById(android.R.id.content);
      if (contentRoot == null) {
        throw new ControllerException("CONTAINER_FAILED", "Host content container is unavailable");
      }

      WebView webView = new WebView(activity);
      // Must be called before any interaction with the WebView that initializes profile storage.
      WebViewCompat.setProfile(webView, profileName);

      Profile profile = WebViewCompat.getProfile(webView);
      CookieManager profileCookies = profile.getCookieManager();
      profileCookies.setAcceptCookie(true);
      profileCookies.setAcceptThirdPartyCookies(webView, false);

      WebSettings settings = webView.getSettings();
      settings.setJavaScriptEnabled(true);
      settings.setDomStorageEnabled(true);
      settings.setDatabaseEnabled(false);
      settings.setAllowFileAccess(false);
      settings.setAllowContentAccess(false);
      settings.setAllowFileAccessFromFileURLs(false);
      settings.setAllowUniversalAccessFromFileURLs(false);
      settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
      settings.setJavaScriptCanOpenWindowsAutomatically(false);
      settings.setSupportMultipleWindows(true);

      webView.setBackgroundColor(Color.TRANSPARENT);
      webView.setWebViewClient(new T3WebViewClient(callbacks));
      webView.setWebChromeClient(new T3WebChromeClient(activity, webView, callbacks));

      FrameLayout.LayoutParams params = new FrameLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.MATCH_PARENT
      );
      params.gravity = Gravity.TOP | Gravity.START;
      contentRoot.addView(webView, params);

      final float density = activity.getResources().getDisplayMetrics().density;
      return new AndroidWebViewHandle(contentRoot, webView, density);
    }

    @Override
    public boolean clearProfile(String profileName) {
      if (!MobileT3NavigationPolicy.isIsolatedProfileName(profileName)) {
        throw new ControllerException("INVALID_PROFILE_ID", "Refusing to clear non-isolated profile");
      }
      ProfileStore store = ProfileStore.getInstance();
      Profile profile = store.getProfile(profileName);
      if (profile != null) {
        try {
          CookieManager cookieManager = profile.getCookieManager();
          cookieManager.removeAllCookies(null);
          cookieManager.flush();
        } catch (RuntimeException ignored) {
          // Proceed with deleting the backing profile partition.
        }
        try {
          profile.getWebStorage().deleteAllData();
        } catch (RuntimeException ignored) {
          // Best effort cleanup before deleteProfile.
        }
        try {
          profile.getGeolocationPermissions().clearAll();
        } catch (RuntimeException ignored) {
          // Best effort cleanup before deleteProfile.
        }
        return store.deleteProfile(profileName);
      }
      return true;
    }
  }

  private static final class AndroidWebViewHandle implements WebViewHandle {
    private final ViewGroup parent;
    private final WebView webView;
    private final float density;

    AndroidWebViewHandle(ViewGroup parent, WebView webView, float density) {
      this.parent = parent;
      this.webView = webView;
      this.density = density > 0f ? density : 1f;
    }

    @Override
    public void loadUrl(String url) {
      webView.loadUrl(url);
    }

    @Override
    public void stopLoading() {
      webView.stopLoading();
    }

    @Override
    public void setBounds(Bounds bounds) {
      FrameLayout.LayoutParams params = new FrameLayout.LayoutParams(
        Math.max(1, Math.round(bounds.width * density)),
        Math.max(1, Math.round(bounds.height * density))
      );
      params.gravity = Gravity.TOP | Gravity.START;
      params.leftMargin = Math.round(bounds.x * density);
      params.topMargin = Math.round(bounds.y * density);
      webView.setLayoutParams(params);
    }

    @Override
    public void setVisible(boolean visible) {
      webView.setVisibility(visible ? View.VISIBLE : View.GONE);
    }

    @Override
    public boolean canGoBack() {
      return webView.canGoBack();
    }

    @Override
    public void goBack() {
      webView.goBack();
    }

    @Override
    public void destroy() {
      try {
        parent.removeView(webView);
      } catch (RuntimeException ignored) {
        // Parent may already be detached during teardown.
      }
      webView.destroy();
    }
  }

  private static final class T3WebViewClient extends WebViewClient {
    private final WebViewCallbacks callbacks;

    T3WebViewClient(WebViewCallbacks callbacks) {
      this.callbacks = callbacks;
    }

    @Override
    public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
      if (request == null || request.getUrl() == null) {
        return true;
      }
      String url = request.getUrl().toString();
      Decision decision = callbacks.shouldOverrideUrl(url);
      return decision != Decision.ALLOW;
    }

    @Override
    public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
      callbacks.onPageStarted(url, view.canGoBack());
    }

    @Override
    public void onPageFinished(WebView view, String url) {
      callbacks.onPageFinished(url, view.canGoBack());
    }

    @Override
    public void onReceivedError(
      WebView view,
      WebResourceRequest request,
      WebResourceError error
    ) {
      if (request == null || !request.isForMainFrame()) {
        return;
      }
      String url = request.getUrl() == null ? "" : request.getUrl().toString();
      int code = error == null ? -1 : error.getErrorCode();
      String description =
        error == null || error.getDescription() == null ? "" : error.getDescription().toString();
      callbacks.onPageFailed(url, code, description, view.canGoBack());
    }

    @Override
    public void doUpdateVisitedHistory(WebView view, String url, boolean isReload) {
      callbacks.onHistoryChanged(view.canGoBack());
    }
  }

  private static final class T3WebChromeClient extends WebChromeClient {
    private final Activity activity;
    private final WebView hostWebView;
    private final WebViewCallbacks callbacks;

    T3WebChromeClient(Activity activity, WebView hostWebView, WebViewCallbacks callbacks) {
      this.activity = activity;
      this.hostWebView = hostWebView;
      this.callbacks = callbacks;
    }

    @Override
    public boolean onCreateWindow(
      WebView view,
      boolean isDialog,
      boolean isUserGesture,
      Message resultMsg
    ) {
      if (resultMsg == null || !(resultMsg.obj instanceof WebView.WebViewTransport)) {
        return false;
      }
      WebView tempView = new WebView(activity);
      tempView.setWebViewClient(
        new WebViewClient() {
          @Override
          public boolean shouldOverrideUrlLoading(WebView popup, WebResourceRequest request) {
            if (request != null && request.getUrl() != null) {
              String targetUrl = request.getUrl().toString();
              Decision decision = callbacks.shouldOverrideUrl(targetUrl);
              if (decision == Decision.ALLOW) {
                hostWebView.loadUrl(targetUrl);
              }
            }
            popup.destroy();
            return true;
          }
        }
      );
      WebView.WebViewTransport transport = (WebView.WebViewTransport) resultMsg.obj;
      transport.setWebView(tempView);
      resultMsg.sendToTarget();
      return true;
    }
  }
}
