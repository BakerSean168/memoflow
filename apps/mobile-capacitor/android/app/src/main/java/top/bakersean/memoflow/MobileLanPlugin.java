package top.bakersean.memoflow;

import android.Manifest;
import android.content.pm.PackageManager;
import android.os.Build;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.MalformedURLException;
import java.net.ProtocolException;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Restricted native LAN HTTP plugin for mobile pairing (#1690 B2-b2-2).
 *
 * <p>This is deliberately not a generic URL/method proxy. It exposes exactly four fixed T3
 * environment operations:
 *
 * <ul>
 *   <li>{@code describe}: GET {@code /.well-known/t3/environment};
 *   <li>{@code exchange}: POST {@code /oauth/token} with the fixed form fields;
 *   <li>{@code session}: GET {@code /api/auth/session};
 *   <li>{@code issueRpcTicket}: POST {@code /api/auth/websocket-ticket/rpc}.
 * </ul>
 *
 * <p>Security boundaries:
 *
 * <ul>
 *   <li>only private LANN literals are accepted; loopback, unspecified, link-local, multicast,
 *       DNS hostnames, embedded credentials, paths/queries, and abnormal ports are rejected;
 *   <li>the origin is pinned by {@code describe}; the other three operations refuse any other
 *       origin;
 *   <li>redirects are never followed (301/302/303/307/308 and other 3xx reject);
 *   <li>cookies are never read or stored; requests carry no cookie jar;
 *   <li>errors use fixed messages/codes and never echo URLs, query strings, credentials, tokens or
 *       response bodies.
 * </ul>
 *
 * <p>Plain HTTP on the LAN provides no transport confidentiality. This plugin does not turn on
 * global cleartext traffic in the release manifest and does not claim protected transport.
 */
@CapacitorPlugin(
  name = "MobileLan",
  permissions = {
    @Permission(strings = { "android.permission.ACCESS_LOCAL_NETWORK" }, alias = "localNetwork")
  }
)
public class MobileLanPlugin extends Plugin {

  static final String PATH_ENVIRONMENT = "/.well-known/t3/environment";
  static final String PATH_OAUTH_TOKEN = "/oauth/token";
  static final String PATH_SESSION = "/api/auth/session";
  static final String PATH_RPC_TICKET = "/api/auth/websocket-ticket/rpc";

  static final String OP_DESCRIBE = "describe";
  static final String OP_EXCHANGE = "exchange";
  static final String OP_SESSION = "session";
  static final String OP_RPC_TICKET = "issueRpcTicket";
  static final String OP_REVOKE_SELF = "revokeSelf";
  static final String PATH_CLIENT_REVOKE = "/api/auth/clients/revoke";
  static final String SCOPE_READ_OPERATE = "orchestration:read orchestration:operate";
  /** Revoke is a body-less POST scoped by the bearer token alone. */
  static final boolean METHOD_REVOKE_HAS_NO_BODY = true;

  static final int LOCAL_NETWORK_PERMISSION_MIN_SDK = 36;
  static final int CONNECT_TIMEOUT_MS = 10_000;
  static final int READ_TIMEOUT_MS = 10_000;
  static final int MAX_RESPONSE_BYTES = 256 * 1024;
  static final int MAX_OAUTH_BODY_LENGTH = 16 * 1024;
  static final int MAX_ACCESS_TOKEN_LENGTH = 8192;

  private static final Set<String> OAUTH_FORM_KEYS = new HashSet<>(
    Arrays.asList(
      "grant_type",
      "subject_token",
      "subject_token_type",
      "requested_token_type",
      "scope",
      "client_label",
      "client_device_type"
    )
  );

  private final ExecutorService executor = Executors.newCachedThreadPool();
  private final Map<String, HttpURLConnection> activeConnections = new ConcurrentHashMap<>();
  private final Set<String> abortedRequests = ConcurrentHashMap.newKeySet();
  private volatile String allowedOrigin;

  static final class MobileLanException extends Exception {
    final String code;

    MobileLanException(String code, String message) {
      super(message);
      this.code = code;
    }
  }

  private static final class RequestSpec {
    final String method;
    final String path;
    final String body;
    final String bearerToken;

    RequestSpec(String method, String path, String body, String bearerToken) {
      this.method = method;
      this.path = path;
      this.body = body;
      this.bearerToken = bearerToken;
    }
  }

  @PluginMethod
  public void requestLocalNetworkPermission(final PluginCall call) {
    int sdkInt = Build.VERSION.SDK_INT;
    if (!isLocalNetworkPermissionRequiredForSdk(sdkInt) || hasLocalNetworkPermission()) {
      resolvePermission(call, true);
      return;
    }
    requestPermissionForAlias("localNetwork", call, "localNetworkPermissionCallback");
  }

  @PermissionCallback
  private void localNetworkPermissionCallback(final PluginCall call) {
    PermissionState state = getPermissionState("localNetwork");
    resolvePermission(call, state == PermissionState.GRANTED);
  }

  private static void resolvePermission(final PluginCall call, boolean granted) {
    JSObject result = new JSObject();
    result.put("granted", granted);
    call.resolve(result);
  }

  @PluginMethod
  public void describe(final PluginCall call) {
    dispatchFixedOperation(call, OP_DESCRIBE);
  }

  @PluginMethod
  public void exchange(final PluginCall call) {
    dispatchFixedOperation(call, OP_EXCHANGE);
  }

  @PluginMethod
  public void session(final PluginCall call) {
    dispatchFixedOperation(call, OP_SESSION);
  }

  @PluginMethod
  public void issueRpcTicket(final PluginCall call) {
    dispatchFixedOperation(call, OP_RPC_TICKET);
  }

  /**
   * Fixed-purpose revoke: asks the desktop relay to revoke the client session
   * behind this phone's own access token. The call may never name another
   * client or session id; those inputs are rejected outright.
   */
  /**
   * True only when the call names no other client/session target. The revoke
   * route is fixed-purpose: the bearer token alone decides which session is
   * revoked.
   */
  static boolean hasNoClientTargetFields(final String sessionId, final String clientId) {
    return sessionId == null && clientId == null;
  }

  @PluginMethod
  public void revokeSelf(final PluginCall call) {
    String baseUrl = call.getString("baseUrl");
    String accessToken = call.getString("accessToken");
    String requestId = call.getString("requestId");
    if (!isValidRequestId(requestId)) {
      reject(call, "INVALID_REQUEST", "requestId is invalid");
      return;
    }
    if (
      !hasNoClientTargetFields(call.getString("sessionId"), call.getString("clientId")) ||
      call.getString("targetSessionId") != null
    ) {
      reject(call, "INVALID_REQUEST", "Revoke targets the current client only");
      return;
    }
    if (!isValidAccessToken(accessToken)) {
      reject(call, "INVALID_REQUEST", "Access token is invalid");
      return;
    }
    String origin;
    try {
      origin = normalizeTargetOrigin(baseUrl);
    } catch (MobileLanException error) {
      reject(call, error.code, error.getMessage());
      return;
    }
    if (allowedOrigin == null || !allowedOrigin.equals(origin)) {
      reject(call, "TARGET_NOT_INVITED", "Target does not match the invited desktop origin");
      return;
    }
    if (!hasLocalNetworkPermission()) {
      reject(call, "LOCAL_NETWORK_PERMISSION_DENIED", "Local network permission is required");
      return;
    }
    RequestSpec spec = new RequestSpec(
      methodFor(OP_REVOKE_SELF),
      pathFor(OP_REVOKE_SELF),
      null,
      accessToken
    );
    if (!executor.isShutdown()) {
      executor.submit(() -> performRequest(call, requestId, origin, spec));
    } else {
      reject(call, "PLUGIN_UNAVAILABLE", "Native LAN transport is unavailable");
    }
  }

  @PluginMethod
  public void abort(final PluginCall call) {
    String requestId = call.getString("requestId");
    if (!isValidRequestId(requestId)) {
      reject(call, "INVALID_REQUEST", "requestId is invalid");
      return;
    }
    abortedRequests.add(requestId);
    HttpURLConnection connection = activeConnections.get(requestId);
    if (connection != null) {
      try {
        connection.disconnect();
      } catch (RuntimeException ignored) {
        // Disconnecting an in-flight request is best effort.
      }
    }
    call.resolve();
  }

  private void dispatchFixedOperation(final PluginCall call, final String operation) {
    String baseUrl = call.getString("baseUrl");
    String requestId = call.getString("requestId");
    if (!isValidRequestId(requestId)) {
      reject(call, "INVALID_REQUEST", "requestId is invalid");
      return;
    }

    String origin;
    try {
      origin = normalizeTargetOrigin(baseUrl);
    } catch (MobileLanException error) {
      reject(call, error.code, error.getMessage());
      return;
    }

    if (OP_DESCRIBE.equals(operation)) {
      allowedOrigin = origin;
    } else if (allowedOrigin == null || !allowedOrigin.equals(origin)) {
      reject(call, "TARGET_NOT_INVITED", "Target does not match the invited desktop origin");
      return;
    }

    if (!hasLocalNetworkPermission()) {
      reject(call, "LOCAL_NETWORK_PERMISSION_DENIED", "Local network permission is required");
      return;
    }

    String body = null;
    String bearerToken = null;
    if (OP_EXCHANGE.equals(operation)) {
      body = call.getString("body");
      if (!isValidExchangeBody(body)) {
        reject(call, "INVALID_REQUEST", "OAuth exchange body is invalid");
        return;
      }
    } else if (OP_SESSION.equals(operation) || OP_RPC_TICKET.equals(operation)) {
      bearerToken = call.getString("accessToken");
      if (!isValidAccessToken(bearerToken)) {
        reject(call, "INVALID_REQUEST", "Access token is invalid");
        return;
      }
    }

    RequestSpec spec = new RequestSpec(
      methodFor(operation),
      pathFor(operation),
      body,
      bearerToken
    );
    if (!executor.isShutdown()) {
      executor.submit(() -> performRequest(call, requestId, origin, spec));
    } else {
      reject(call, "PLUGIN_UNAVAILABLE", "Native LAN transport is unavailable");
    }
  }

  private void performRequest(
    final PluginCall call,
    final String requestId,
    final String origin,
    final RequestSpec spec
  ) {
    if (abortedRequests.contains(requestId)) {
      abortedRequests.remove(requestId);
      reject(call, "ABORTED", "Pairing request aborted");
      return;
    }
    HttpURLConnection connection = null;
    try {
      URL url = new URL(origin + spec.path);
      connection = (HttpURLConnection) url.openConnection();
      activeConnections.put(requestId, connection);
      if (abortedRequests.contains(requestId)) {
        abortedRequests.remove(requestId);
        reject(call, "ABORTED", "Pairing request aborted");
        return;
      }
      connection.setInstanceFollowRedirects(false);
      connection.setUseCaches(false);
      connection.setAllowUserInteraction(false);
      connection.setConnectTimeout(CONNECT_TIMEOUT_MS);
      connection.setReadTimeout(READ_TIMEOUT_MS);
      connection.setRequestMethod(spec.method);
      connection.setRequestProperty("Accept", "application/json");
      connection.setRequestProperty("Cache-Control", "no-store");
      connection.setRequestProperty("Connection", "close");
      // Never consult or populate a web/Java cookie store for pairing requests.
      connection.setRequestProperty("Cookie", "");
      if (spec.bearerToken != null) {
        connection.setRequestProperty("Authorization", "Bearer " + spec.bearerToken);
      }

      if (spec.body != null) {
        byte[] bodyBytes = spec.body.getBytes(StandardCharsets.UTF_8);
        connection.setDoOutput(true);
        connection.setRequestProperty("Content-Type", "application/x-www-form-urlencoded");
        connection.setFixedLengthStreamingMode(bodyBytes.length);
        try (OutputStream output = connection.getOutputStream()) {
          output.write(bodyBytes);
          output.flush();
        }
      }

      int status = connection.getResponseCode();
      if (isRedirectStatus(status)) {
        reject(call, "REDIRECT_REJECTED", "Pairing request redirect was rejected");
        return;
      }
      if (status < 200 || status >= 300) {
        JSObject result = new JSObject();
        result.put("status", status);
        call.resolve(result);
        return;
      }

      String responseText;
      try (InputStream input = connection.getInputStream()) {
        responseText = readLimited(input);
      }

      JSONObject parsed = new JSONObject(responseText);
      JSObject result = new JSObject();
      result.put("status", status);
      result.put("data", parsed);
      call.resolve(result);
    } catch (SocketTimeoutException error) {
      reject(call, "NETWORK_TIMEOUT", "Pairing request timed out");
    } catch (ProtocolException error) {
      reject(call, "NETWORK_ERROR", "Pairing request failed");
    } catch (IOException error) {
      reject(call, "NETWORK_ERROR", "Pairing request failed");
    } catch (JSONException error) {
      reject(call, "INVALID_RESPONSE", "Pairing response was invalid");
    } catch (MobileLanException error) {
      reject(call, error.code, error.getMessage());
    } catch (RuntimeException error) {
      reject(call, "NETWORK_ERROR", "Pairing request failed");
    } finally {
      activeConnections.remove(requestId);
      abortedRequests.remove(requestId);
      if (connection != null) {
        try {
          connection.disconnect();
        } catch (RuntimeException ignored) {
          // Connection cleanup is best effort.
        }
      }
    }
  }

  private static String readLimited(final InputStream input) throws IOException, MobileLanException {
    ByteArrayOutputStream output = new ByteArrayOutputStream();
    byte[] buffer = new byte[8192];
    int read;
    while ((read = input.read(buffer)) != -1) {
      if (output.size() + read > MAX_RESPONSE_BYTES) {
        throw new MobileLanException("INVALID_RESPONSE", "Pairing response was too large");
      }
      output.write(buffer, 0, read);
    }
    return output.toString(StandardCharsets.UTF_8.name());
  }

  @Override
  public void handleOnDestroy() {
    super.handleOnDestroy();
    executor.shutdownNow();
    for (HttpURLConnection connection : activeConnections.values()) {
      try {
        connection.disconnect();
      } catch (RuntimeException ignored) {
        // Activity teardown is best effort.
      }
    }
    activeConnections.clear();
    abortedRequests.clear();
  }

  private boolean hasLocalNetworkPermission() {
    if (!isLocalNetworkPermissionRequiredForSdk(Build.VERSION.SDK_INT)) return true;
    return isLocalNetworkPermissionGranted(
      Build.VERSION.SDK_INT,
      getContext().checkSelfPermission(Manifest.permission.ACCESS_LOCAL_NETWORK) ==
      PackageManager.PERMISSION_GRANTED
    );
  }

  static boolean isLocalNetworkPermissionRequiredForSdk(int sdkInt) {
    return sdkInt >= LOCAL_NETWORK_PERMISSION_MIN_SDK;
  }

  static boolean isLocalNetworkPermissionGranted(int sdkInt, boolean systemGranted) {
    return !isLocalNetworkPermissionRequiredForSdk(sdkInt) || systemGranted;
  }

  static String methodFor(String operation) {
    switch (operation) {
      case OP_DESCRIBE:
      case OP_SESSION:
        return "GET";
      case OP_EXCHANGE:
      case OP_RPC_TICKET:
      case OP_REVOKE_SELF:
        return "POST";
      default:
        throw new IllegalArgumentException("Unsupported pairing operation");
    }
  }

  static String pathFor(String operation) {
    switch (operation) {
      case OP_DESCRIBE:
        return PATH_ENVIRONMENT;
      case OP_EXCHANGE:
        return PATH_OAUTH_TOKEN;
      case OP_SESSION:
        return PATH_SESSION;
      case OP_RPC_TICKET:
        return PATH_RPC_TICKET;
      case OP_REVOKE_SELF:
        return PATH_CLIENT_REVOKE;
      default:
        throw new IllegalArgumentException("Unsupported pairing operation");
    }
  }

  /**
   * Validate and normalize an invite base URL to its origin. Only private LAN IPv4/IPv6 literals
   * over http(s), without credentials/path/query/fragment and with a valid port are accepted.
   */
  static String normalizeTargetOrigin(final String baseUrl) throws MobileLanException {
    if (baseUrl == null || baseUrl.trim().isEmpty()) {
      throw invalidTarget();
    }
    for (int index = 0; index < baseUrl.length(); index += 1) {
      char ch = baseUrl.charAt(index);
      if (ch <= 0x20 || ch == 0x7f) throw invalidTarget();
    }
    URL url;
    try {
      url = new URL(baseUrl);
    } catch (MalformedURLException error) {
      throw invalidTarget();
    }
    String scheme = url.getProtocol();
    if (scheme == null) throw invalidTarget();
    scheme = scheme.toLowerCase(Locale.ROOT);
    if (!"http".equals(scheme) && !"https".equals(scheme)) {
      throw invalidTarget();
    }
    String authority = url.getAuthority();
    if (authority == null || authority.isEmpty() || authority.contains("@")) {
      throw invalidTarget();
    }
    if (url.getUserInfo() != null || url.getQuery() != null || url.getRef() != null) {
      throw invalidTarget();
    }
    if (authority.endsWith(":")) {
      throw invalidTarget();
    }
    String path = url.getPath();
    if (path != null && !path.isEmpty() && !"/".equals(path)) {
      throw invalidTarget();
    }
    int port = url.getPort();
    if (port == 0 || port > 65535) {
      throw invalidTarget();
    }
    String rawHost = url.getHost();
    if (rawHost == null || rawHost.isEmpty()) throw invalidTarget();
    String host =
      rawHost.startsWith("[") && rawHost.endsWith("]")
        ? rawHost.substring(1, rawHost.length() - 1)
        : rawHost;
    if (!isPrivateLanHost(host)) {
      throw invalidTarget();
    }
    String normalizedHost = host.toLowerCase(Locale.ROOT);
    String originHost = normalizedHost.contains(":") ? "[" + normalizedHost + "]" : normalizedHost;
    return port == -1 ? scheme + "://" + originHost : scheme + "://" + originHost + ":" + port;
  }

  private static MobileLanException invalidTarget() {
    return new MobileLanException("INVALID_TARGET", "Pairing target must be a private LAN origin");
  }

  /** True only for RFC1918 IPv4 / ULA IPv6 literals (no DNS hostnames, no loopback/link-local). */
  static boolean isPrivateLanHost(final String rawHost) {
    if (rawHost == null) return false;
    String host =
      rawHost.startsWith("[") && rawHost.endsWith("]")
        ? rawHost.substring(1, rawHost.length() - 1)
        : rawHost;
    if (host.isEmpty()) return false;
    if (host.indexOf(':') >= 0) {
      return isPrivateIpv6(host);
    }
    byte[] octets = parseIpv4(host);
    return octets != null && isPrivateIpv4(octets);
  }

  private static byte[] parseIpv4(final String value) {
    String[] parts = value.split("\\.", -1);
    if (parts.length != 4) return null;
    byte[] result = new byte[4];
    for (int index = 0; index < 4; index += 1) {
      String part = parts[index];
      if (!part.matches("0|[1-9][0-9]{0,2}")) return null;
      int octet = Integer.parseInt(part);
      if (octet < 0 || octet > 255) return null;
      result[index] = (byte) octet;
    }
    return result;
  }

  private static boolean isPrivateIpv4(final byte[] octets) {
    int a = octets[0] & 0xff;
    int b = octets[1] & 0xff;
    if (a == 10) return true;
    if (a == 172 && b >= 16 && b <= 31) return true;
    return a == 192 && b == 168;
  }

  private static boolean isPrivateIpv6(final String host) {
    if (!host.matches("[0-9a-fA-F:.]+")) return false;
    InetAddress address;
    try {
      address = InetAddress.getByName(host);
    } catch (Exception error) {
      return false;
    }
    byte[] bytes = address.getAddress();
    if (bytes == null || bytes.length != 16) return false;
    boolean allZero = true;
    for (byte value : bytes) {
      if (value != 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) return false;
    boolean loopback = bytes[15] == 1;
    for (int index = 0; index < 15; index += 1) {
      if (bytes[index] != 0) {
        loopback = false;
        break;
      }
    }
    if (loopback) return false;
    boolean mapped = true;
    for (int index = 0; index < 10; index += 1) {
      if (bytes[index] != 0) {
        mapped = false;
        break;
      }
    }
    if (mapped && (bytes[10] & 0xff) == 0xff && (bytes[11] & 0xff) == 0xff) {
      return false;
    }
    // Unique local addresses fc00::/7 only. Link-local fe80::/10, multicast ff00::/8 and global
    // unicast are rejected.
    int first = bytes[0] & 0xff;
    return (first & 0xfe) == 0xfc;
  }

  static boolean isRedirectStatus(final int status) {
    return status >= 300 && status < 400;
  }

  static boolean isValidRequestId(final String requestId) {
    return requestId != null && requestId.matches("[A-Za-z0-9_-]{1,128}");
  }

  static boolean isValidAccessToken(final String accessToken) {
    if (accessToken == null || accessToken.isEmpty()) return false;
    if (accessToken.length() > MAX_ACCESS_TOKEN_LENGTH) return false;
    for (int index = 0; index < accessToken.length(); index += 1) {
      char ch = accessToken.charAt(index);
      if (ch <= 0x20 || ch >= 0x7f) return false;
    }
    return true;
  }

  /** Enforces the fixed OAuth token-exchange form keys; no arbitrary fields/body. */
  static boolean isValidExchangeBody(final String body) {
    if (body == null || body.isEmpty() || body.length() > MAX_OAUTH_BODY_LENGTH) return false;
    for (int index = 0; index < body.length(); index += 1) {
      char ch = body.charAt(index);
      if (ch <= 0x20 || ch >= 0x7f) return false;
    }
    String[] pairs = body.split("&", -1);
    Set<String> seen = new HashSet<>();
    String scope = null;
    for (String pair : pairs) {
      int separator = pair.indexOf('=');
      if (separator <= 0 || separator == pair.length() - 1) return false;
      String key = pair.substring(0, separator);
      if (!OAUTH_FORM_KEYS.contains(key) || !seen.add(key)) return false;
      if ("scope".equals(key)) scope = pair.substring(separator + 1);
    }
    if (!seen.equals(OAUTH_FORM_KEYS)) return false;
    return isAllowedOAuthScope(scope);
  }

  /**
   * The exchange form may only request the fixed read + operate scope set
   * (URL-encoded space is `+`). Missing or extra scopes are rejected.
   */
  static boolean isAllowedOAuthScope(final String encodedScope) {
    if (encodedScope == null) return false;
    return encodedScope.equals("orchestration%3Aread+orchestration%3Aoperate")
      || encodedScope.equals("orchestration%3Aread%20orchestration%3Aoperate");
  }

  private static void reject(final PluginCall call, final String code, final String message) {
    call.reject(message, code);
  }
}
