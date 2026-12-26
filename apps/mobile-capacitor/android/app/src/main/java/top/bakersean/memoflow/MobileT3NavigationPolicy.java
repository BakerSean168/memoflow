package top.bakersean.memoflow;

import java.net.URI;
import java.net.URISyntaxException;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Strict navigation and profile-isolation policy for the independent T3 Code Android WebView
 * container (issue #1690 C-a-3c-2).
 *
 * <p>Policy rules aligned with the upstream T3 remote-access boundary:
 *
 * <ul>
 *   <li>Only the exact paired desktop T3 origin ({@code scheme + lowercase host + effective port})
 *       and its upstream native pairing/UI routes are allowed to navigate inside the WebView.
 *   <li>Other {@code http://} / {@code https://} origins are handed off to the system browser.
 *   <li>Dangerous or non-web schemes ({@code javascript:}, {@code file:}, {@code content:},
 *       {@code data:}, {@code blob:}, {@code intent:}, etc.) and URLs containing embedded
 *       credentials or backslash authority confusion are blocked.
 *   <li>No custom cleartext restriction, domain allowlist, or permission narrowing is invented:
 *       LAN IPs, Tailscale Serve HTTPS hostnames, and local hostnames are matched strictly by
 *       exact paired origin.
 *   <li>WebView data partitions are strictly namespaced under {@code memoflow_t3_*} and can never
 *       target Chromium's {@code Default} profile used by the MemoFlow main WebView.
 * </ul>
 */
final class MobileT3NavigationPolicy {

  enum Decision {
    ALLOW,
    OPEN_EXTERNAL,
    BLOCK,
  }

  static final String DEFAULT_PROFILE_ID = "default";
  static final String PROFILE_NAME_PREFIX = "memoflow_t3_";
  static final String DEFAULT_WEBVIEW_PROFILE_NAME = "Default";
  static final int MAX_PROFILE_ID_LENGTH = 64;
  static final int MAX_URL_LENGTH = 8192;
  private static final Pattern PROFILE_ID_PATTERN = Pattern.compile("^[A-Za-z0-9._-]{1,64}$");
  private static final Pattern ABSOLUTE_URL_PATTERN = Pattern.compile(
    "\\b(?:https?|wss?)://[^\\s,;]+",
    Pattern.CASE_INSENSITIVE
  );
  private static final Pattern SENSITIVE_QUERY_PARAM_PATTERN = Pattern.compile(
    "([?&#](?:token|ticket|access_token|subject_token|code|credential)=)[^\\s&#]*",
    Pattern.CASE_INSENSITIVE
  );
  private static final Pattern AUTHORIZATION_PATTERN = Pattern.compile(
    "\\b(authorization\\s*[:=]?\\s+)(?:bearer\\s+)?[^\\s,;]+",
    Pattern.CASE_INSENSITIVE
  );
  private static final Pattern BEARER_PATTERN = Pattern.compile(
    "\\b(bearer\\s+)[^\\s,;]+",
    Pattern.CASE_INSENSITIVE
  );
  private static final Pattern INLINE_SECRET_PATTERN = Pattern.compile(
    "(\\b(?:token|ticket|credential)\\s*[:=]\\s*)[^\\s,;]+",
    Pattern.CASE_INSENSITIVE
  );

  static final class ValidatedTarget {
    final String origin;
    final String url;

    ValidatedTarget(String origin, String url) {
      this.origin = origin;
      this.url = url;
    }
  }

  private final String pairedOrigin;

  MobileT3NavigationPolicy(String pairedOrigin) {
    String normalized = normalizeOrigin(pairedOrigin);
    if (normalized == null) {
      throw new IllegalArgumentException("Paired T3 origin is invalid");
    }
    this.pairedOrigin = normalized;
  }

  String getPairedOrigin() {
    return pairedOrigin;
  }

  /**
   * Classify a navigation target against the pinned paired desktop T3 origin.
   */
  Decision classify(String rawUrl) {
    URI uri = parseSafeWebUri(rawUrl);
    if (uri == null) {
      return Decision.BLOCK;
    }
    String candidateOrigin = originFromUri(uri);
    if (candidateOrigin == null) {
      return Decision.BLOCK;
    }
    return pairedOrigin.equals(candidateOrigin) ? Decision.ALLOW : Decision.OPEN_EXTERNAL;
  }

  /**
   * Validate the initial {@code open} URL and optional explicit origin. When {@code explicitOrigin}
   * is omitted, the origin is derived strictly from {@code rawUrl}.
   */
  static ValidatedTarget resolveInitialTarget(String rawUrl, String explicitOrigin) {
    URI urlUri = parseSafeWebUri(rawUrl);
    if (urlUri == null) {
      return null;
    }
    String urlOrigin = originFromUri(urlUri);
    if (urlOrigin == null) {
      return null;
    }
    if (explicitOrigin != null && !explicitOrigin.isEmpty()) {
      String normalizedOrigin = normalizeOrigin(explicitOrigin);
      if (normalizedOrigin == null || !normalizedOrigin.equals(urlOrigin)) {
        return null;
      }
      return new ValidatedTarget(normalizedOrigin, rawUrl);
    }
    return new ValidatedTarget(urlOrigin, rawUrl);
  }

  /**
   * Normalize a plain {@code http(s)} origin (no path beyond {@code /}, no query, no fragment, no
   * userinfo). Default ports ({@code :80} for HTTP, {@code :443} for HTTPS) are omitted so
   * {@code https://host:443} and {@code https://host} compare equal.
   */
  static String normalizeOrigin(String rawOrigin) {
    URI uri = parseSafeWebUri(rawOrigin);
    if (uri == null) {
      return null;
    }
    String path = uri.getRawPath();
    if (path != null && !path.isEmpty() && !"/".equals(path)) {
      return null;
    }
    if (uri.getRawQuery() != null || uri.getRawFragment() != null) {
      return null;
    }
    String rawAuthority = uri.getRawAuthority();
    if (rawAuthority != null && rawAuthority.endsWith(":")) {
      return null;
    }
    return originFromUri(uri);
  }

  /**
   * Extract the normalized origin of any safe {@code http(s)} URL, or {@code null} if invalid.
   */
  static String extractOrigin(String rawUrl) {
    URI uri = parseSafeWebUri(rawUrl);
    return uri == null ? null : originFromUri(uri);
  }

  /**
   * Upstream T3 pairing and session paths served directly by the paired desktop T3 Server (as
   * verified in C-a-3c-0).
   */
  static boolean isUpstreamPairingPath(String rawPath) {
    if (rawPath == null || rawPath.isEmpty()) {
      return false;
    }
    return (
      "/pair".equals(rawPath) ||
      "/pair/".equals(rawPath) ||
      "/welcome".equals(rawPath) ||
      "/welcome/".equals(rawPath) ||
      "/oauth/token".equals(rawPath) ||
      rawPath.startsWith("/api/auth/") ||
      rawPath.startsWith("/.well-known/t3/")
    );
  }

  /**
   * Resolve a bounded, isolated WebView profile name for an optional caller-supplied profile id.
   * Rejects empty/invalid ids and always refuses Chromium's {@code Default} profile.
   */
  static String resolveProfileName(String rawProfileId) {
    if (rawProfileId == null) {
      return PROFILE_NAME_PREFIX + DEFAULT_PROFILE_ID;
    }
    if (!PROFILE_ID_PATTERN.matcher(rawProfileId).matches()) {
      return null;
    }
    if (
      DEFAULT_WEBVIEW_PROFILE_NAME.equalsIgnoreCase(rawProfileId) &&
      !DEFAULT_PROFILE_ID.equals(rawProfileId)
    ) {
      return null;
    }
    return PROFILE_NAME_PREFIX + rawProfileId;
  }

  /**
   * True only for namespaced T3 container profiles that cannot collide with MemoFlow's main
   * WebView {@code Default} profile.
   */
  static boolean isIsolatedProfileName(String profileName) {
    if (profileName == null || DEFAULT_WEBVIEW_PROFILE_NAME.equalsIgnoreCase(profileName)) {
      return false;
    }
    if (!profileName.startsWith(PROFILE_NAME_PREFIX)) {
      return false;
    }
    String suffix = profileName.substring(PROFILE_NAME_PREFIX.length());
    return (
      PROFILE_ID_PATTERN.matcher(suffix).matches() &&
      (!DEFAULT_WEBVIEW_PROFILE_NAME.equalsIgnoreCase(suffix) || DEFAULT_PROFILE_ID.equals(suffix))
    );
  }

  /**
   * Strip query strings, fragments (e.g. {@code /pair#token=...}), and userinfo before exposing a
   * URL in lifecycle events or diagnostics.
   */
  static String sanitizeUrlForEvent(String rawUrl) {
    URI uri = parseSafeWebUri(rawUrl);
    if (uri == null) {
      return "";
    }
    String origin = originFromUri(uri);
    if (origin == null) {
      return "";
    }
    String path = uri.getRawPath();
    if (path == null || path.isEmpty()) {
      return origin + "/";
    }
    return origin + path;
  }

  /**
   * Redact URL queries/fragments and token-like substrings from WebView error descriptions.
   */
  static String sanitizeErrorDescription(String description) {
    if (description == null || description.isEmpty()) {
      return "";
    }
    Matcher matcher = ABSOLUTE_URL_PATTERN.matcher(description);
    StringBuffer buffer = new StringBuffer(description.length());
    while (matcher.find()) {
      String raw = matcher.group();
      String sanitized = sanitizeUrlForEvent(raw);
      String replacement = sanitized.isEmpty() ? "[redacted-url]" : sanitized;
      matcher.appendReplacement(buffer, Matcher.quoteReplacement(replacement));
    }
    matcher.appendTail(buffer);
    String redacted = buffer.toString();
    redacted = SENSITIVE_QUERY_PARAM_PATTERN.matcher(redacted).replaceAll("$1[redacted]");
    redacted = AUTHORIZATION_PATTERN.matcher(redacted).replaceAll("$1[redacted]");
    redacted = BEARER_PATTERN.matcher(redacted).replaceAll("$1[redacted]");
    redacted = INLINE_SECRET_PATTERN.matcher(redacted).replaceAll("$1[redacted]");
    return redacted;
  }

  private static URI parseSafeWebUri(String rawUrl) {
    if (rawUrl == null || rawUrl.isEmpty() || rawUrl.length() > MAX_URL_LENGTH) {
      return null;
    }
    for (int index = 0; index < rawUrl.length(); index += 1) {
      char ch = rawUrl.charAt(index);
      if (ch <= 0x20 || ch == 0x7f) {
        return null;
      }
    }
    URI uri;
    try {
      uri = new URI(rawUrl);
    } catch (URISyntaxException error) {
      return null;
    }
    String scheme = uri.getScheme();
    if (scheme == null) {
      return null;
    }
    String lowerScheme = scheme.toLowerCase(Locale.ROOT);
    if (!"http".equals(lowerScheme) && !"https".equals(lowerScheme)) {
      return null;
    }
    if (uri.getRawUserInfo() != null) {
      return null;
    }
    String rawAuthority = uri.getRawAuthority();
    if (
      rawAuthority == null ||
      rawAuthority.isEmpty() ||
      rawAuthority.contains("@") ||
      rawAuthority.contains("\\")
    ) {
      return null;
    }
    if (rawAuthority.endsWith(":")) {
      return null;
    }
    String host = uri.getHost();
    if (host == null || host.isEmpty()) {
      return null;
    }
    int port = uri.getPort();
    if (port < -1 || port == 0 || port > 65535) {
      return null;
    }
    return uri;
  }

  private static String originFromUri(URI uri) {
    String scheme = uri.getScheme();
    String host = uri.getHost();
    if (scheme == null || host == null || host.isEmpty()) {
      return null;
    }
    String lowerScheme = scheme.toLowerCase(Locale.ROOT);
    String lowerHost = host.toLowerCase(Locale.ROOT);
    String authorityHost =
      lowerHost.contains(":") && !lowerHost.startsWith("[") ? "[" + lowerHost + "]" : lowerHost;
    int port = uri.getPort();
    int defaultPort = "https".equals(lowerScheme) ? 443 : 80;
    if (port == -1 || port == defaultPort) {
      return lowerScheme + "://" + authorityHost;
    }
    return lowerScheme + "://" + authorityHost + ":" + port;
  }
}
