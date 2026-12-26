package top.bakersean.memoflow;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.junit.Test;
import top.bakersean.memoflow.MobileT3NavigationPolicy.Decision;
import top.bakersean.memoflow.MobileT3NavigationPolicy.ValidatedTarget;

/**
 * JVM tests for {@link MobileT3NavigationPolicy} (issue #1690 C-a-3c-2).
 */
public class MobileT3NavigationPolicyTest {

  @Test
  public void allowsPairedLanOriginAndUpstreamPairingFlowRoutes() {
    MobileT3NavigationPolicy policy = new MobileT3NavigationPolicy("http://192.168.1.20:3773");

    assertEquals(Decision.ALLOW, policy.classify("http://192.168.1.20:3773/"));
    assertEquals(
      Decision.ALLOW,
      policy.classify("http://192.168.1.20:3773/pair#token=one-time-token-123")
    );
    assertEquals(Decision.ALLOW, policy.classify("http://192.168.1.20:3773/welcome"));
    assertEquals(Decision.ALLOW, policy.classify("http://192.168.1.20:3773/threads/thread-1"));
    assertEquals(Decision.ALLOW, policy.classify("http://192.168.1.20:3773/api/auth/session"));
    assertEquals(
      Decision.ALLOW,
      policy.classify("http://192.168.1.20:3773/.well-known/t3/environment")
    );
    assertEquals(Decision.ALLOW, policy.classify("http://192.168.1.20:3773/oauth/token"));
  }

  @Test
  public void matchesTailscaleHttpsHostnameAndDefaultPortEquivalence() {
    MobileT3NavigationPolicy policy = new MobileT3NavigationPolicy("https://desktop.tailnet.ts.net:443");
    assertEquals("https://desktop.tailnet.ts.net", policy.getPairedOrigin());
    assertEquals(Decision.ALLOW, policy.classify("https://desktop.tailnet.ts.net/"));
    assertEquals(Decision.ALLOW, policy.classify("HTTPS://DESKTOP.TAILNET.TS.NET:443/pair#token=x"));
    assertEquals(Decision.OPEN_EXTERNAL, policy.classify("https://desktop.tailnet.ts.net:8443/"));
    assertEquals(Decision.OPEN_EXTERNAL, policy.classify("http://desktop.tailnet.ts.net/"));
  }

  @Test
  public void matchesPairedIpv6Origin() {
    MobileT3NavigationPolicy policy = new MobileT3NavigationPolicy("http://[fd00::1]:3773");
    assertEquals(Decision.ALLOW, policy.classify("http://[fd00::1]:3773/pair#token=abc"));
    assertEquals(Decision.OPEN_EXTERNAL, policy.classify("http://[fd00::2]:3773/"));
  }

  @Test
  public void routesOtherWebOriginsToSystemBrowser() {
    MobileT3NavigationPolicy policy = new MobileT3NavigationPolicy("http://192.168.1.20:3773");

    assertEquals(Decision.OPEN_EXTERNAL, policy.classify("https://github.com/BakerSean168/memoflow"));
    assertEquals(Decision.OPEN_EXTERNAL, policy.classify("http://192.168.1.20:4001/"));
    assertEquals(Decision.OPEN_EXTERNAL, policy.classify("https://192.168.1.20:3773/"));
    assertEquals(Decision.OPEN_EXTERNAL, policy.classify("http://192.168.1.20.evil.test:3773/"));
  }

  @Test
  public void blocksNonWebSchemesUserinfoAndAuthorityConfusion() {
    MobileT3NavigationPolicy policy = new MobileT3NavigationPolicy("https://desktop.tailnet.ts.net");
    String[] blocked = {
      null,
      "",
      "javascript:alert(1)",
      "file:///etc/passwd",
      "content://top.bakersean.memoflow.fileprovider/secret",
      "data:text/html,<script>alert(1)</script>",
      "blob:https://desktop.tailnet.ts.net/123",
      "intent://scan/#Intent;scheme=zxing;end",
      "about:blank",
      "https://user:pass@desktop.tailnet.ts.net/",
      "https://desktop.tailnet.ts.net@evil.test/",
      "https://desktop.tailnet.ts.net\\@evil.test/",
      "https://desktop.tailnet.ts.net:0/",
      "https://desktop.tailnet.ts.net:70000/",
      "https://desktop.tailnet.ts.net/path with spaces",
      "https://desktop.tailnet.ts.net/\nheader",
    };
    for (String candidate : blocked) {
      assertEquals("expected BLOCK for " + candidate, Decision.BLOCK, policy.classify(candidate));
    }
  }

  @Test
  public void resolvesInitialTargetOnlyWhenUrlMatchesExplicitOrigin() {
    ValidatedTarget derived = MobileT3NavigationPolicy.resolveInitialTarget(
      "http://192.168.1.20:3773/pair#token=abc",
      null
    );
    assertNotNull(derived);
    assertEquals("http://192.168.1.20:3773", derived.origin);

    ValidatedTarget matched = MobileT3NavigationPolicy.resolveInitialTarget(
      "https://desktop.ts.net:443/pair#token=abc",
      "https://desktop.ts.net"
    );
    assertNotNull(matched);
    assertEquals("https://desktop.ts.net", matched.origin);

    assertNull(
      MobileT3NavigationPolicy.resolveInitialTarget(
        "http://192.168.1.21:3773/pair#token=abc",
        "http://192.168.1.20:3773"
      )
    );
    assertNull(
      MobileT3NavigationPolicy.resolveInitialTarget(
        "http://192.168.1.20:3773/",
        "http://192.168.1.20:3773/pair"
      )
    );
    assertNull(MobileT3NavigationPolicy.resolveInitialTarget("file:///index.html", null));
  }

  @Test
  public void recognizesUpstreamPairingPaths() {
    assertTrue(MobileT3NavigationPolicy.isUpstreamPairingPath("/pair"));
    assertTrue(MobileT3NavigationPolicy.isUpstreamPairingPath("/pair/"));
    assertTrue(MobileT3NavigationPolicy.isUpstreamPairingPath("/welcome"));
    assertTrue(MobileT3NavigationPolicy.isUpstreamPairingPath("/oauth/token"));
    assertTrue(MobileT3NavigationPolicy.isUpstreamPairingPath("/api/auth/browser-session"));
    assertTrue(MobileT3NavigationPolicy.isUpstreamPairingPath("/.well-known/t3/environment"));
    assertFalse(MobileT3NavigationPolicy.isUpstreamPairingPath("/threads/123"));
    assertFalse(MobileT3NavigationPolicy.isUpstreamPairingPath(null));
  }

  @Test
  public void enforcesIsolatedProfileNamespace() {
    assertEquals("memoflow_t3_default", MobileT3NavigationPolicy.resolveProfileName(null));
    assertEquals("memoflow_t3_default", MobileT3NavigationPolicy.resolveProfileName("default"));
    assertEquals("memoflow_t3_acct-1.alpha_2", MobileT3NavigationPolicy.resolveProfileName("acct-1.alpha_2"));
    assertNull(MobileT3NavigationPolicy.resolveProfileName("Default"));
    assertNull(MobileT3NavigationPolicy.resolveProfileName("DEFAULT"));
    assertNull(MobileT3NavigationPolicy.resolveProfileName(""));
    assertNull(MobileT3NavigationPolicy.resolveProfileName("bad/profile"));
    assertNull(MobileT3NavigationPolicy.resolveProfileName("has space"));
    assertNull(MobileT3NavigationPolicy.resolveProfileName("x".repeat(65)));

    assertTrue(MobileT3NavigationPolicy.isIsolatedProfileName("memoflow_t3_default"));
    assertTrue(MobileT3NavigationPolicy.isIsolatedProfileName("memoflow_t3_acct-1"));
    assertFalse(MobileT3NavigationPolicy.isIsolatedProfileName("Default"));
    assertFalse(MobileT3NavigationPolicy.isIsolatedProfileName("memoflow_t3_Default"));
    assertFalse(MobileT3NavigationPolicy.isIsolatedProfileName("other_prefix_acct-1"));
    assertFalse(MobileT3NavigationPolicy.isIsolatedProfileName(null));
  }

  @Test
  public void sanitizesUrlsAndErrorDescriptionsWithoutLeakingSecrets() {
    assertEquals(
      "http://192.168.1.20:3773/pair",
      MobileT3NavigationPolicy.sanitizeUrlForEvent("http://192.168.1.20:3773/pair#token=secret-123")
    );
    assertEquals(
      "https://desktop.ts.net/ws",
      MobileT3NavigationPolicy.sanitizeUrlForEvent("https://desktop.ts.net/ws?wsTicket=xyz")
    );
    assertEquals("", MobileT3NavigationPolicy.sanitizeUrlForEvent("javascript:alert(1)"));

    String sanitized = MobileT3NavigationPolicy.sanitizeErrorDescription(
      "failed loading https://desktop.ts.net/pair?token=secret-abc#token=secret-def Authorization: Bearer secret-bearer"
    );
    assertFalse(sanitized.contains("secret-abc"));
    assertFalse(sanitized.contains("secret-def"));
    assertFalse(sanitized.contains("secret-bearer"));
    assertTrue(sanitized.contains("https://desktop.ts.net/pair"));
  }
}
