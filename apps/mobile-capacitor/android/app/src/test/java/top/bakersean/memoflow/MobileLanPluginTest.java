package top.bakersean.memoflow;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import org.junit.Test;

/**
 * JVM tests for the restricted native LAN plugin contract (issue #1690 B2-b2-2).
 *
 * <p>Only pure Java validation is exercised so these tests do not need a device. The real
 * HttpURLConnection request path is intentionally thin and delegates target validation, fixed
 * routing, redirect rejection and OAuth form validation to the helpers tested here.
 */
public class MobileLanPluginTest {

  private static String rejectedCode(String baseUrl) {
    try {
      MobileLanPlugin.normalizeTargetOrigin(baseUrl);
      return null;
    } catch (MobileLanPlugin.MobileLanException error) {
      return error.code;
    }
  }

  @Test
  public void exposesOnlyFixedT3RoutesAndMethods() {
    assertEquals("/.well-known/t3/environment", MobileLanPlugin.PATH_ENVIRONMENT);
    assertEquals("/oauth/token", MobileLanPlugin.PATH_OAUTH_TOKEN);
    assertEquals("/api/auth/session", MobileLanPlugin.PATH_SESSION);
    assertEquals("/api/auth/websocket-ticket/rpc", MobileLanPlugin.PATH_RPC_TICKET);
    assertEquals("/api/auth/clients/revoke", MobileLanPlugin.PATH_CLIENT_REVOKE);
    assertEquals("/.well-known/t3/environment", MobileLanPlugin.pathFor("describe"));
    assertEquals("/oauth/token", MobileLanPlugin.pathFor("exchange"));
    assertEquals("/api/auth/session", MobileLanPlugin.pathFor("session"));
    assertEquals("/api/auth/websocket-ticket/rpc", MobileLanPlugin.pathFor("issueRpcTicket"));
    assertEquals("GET", MobileLanPlugin.methodFor("describe"));
    assertEquals("POST", MobileLanPlugin.methodFor("exchange"));
    assertEquals("GET", MobileLanPlugin.methodFor("session"));
    assertEquals("POST", MobileLanPlugin.methodFor("issueRpcTicket"));
    assertEquals("/api/auth/clients/revoke", MobileLanPlugin.pathFor("revokeSelf"));
    assertEquals("POST", MobileLanPlugin.methodFor("revokeSelf"));
  }

  @Test
  public void acceptsOnlyPrivateLanOrigins() throws Exception {
    assertEquals(
      "http://192.168.1.20:4001",
      MobileLanPlugin.normalizeTargetOrigin("http://192.168.1.20:4001")
    );
    assertEquals(
      "http://10.0.0.5:8080",
      MobileLanPlugin.normalizeTargetOrigin("http://10.0.0.5:8080/")
    );
    assertEquals(
      "http://172.16.5.4:4001",
      MobileLanPlugin.normalizeTargetOrigin("http://172.16.5.4:4001")
    );
    assertEquals(
      "http://172.31.255.254:4001",
      MobileLanPlugin.normalizeTargetOrigin("http://172.31.255.254:4001")
    );
    assertEquals(
      "https://192.168.1.20:4443",
      MobileLanPlugin.normalizeTargetOrigin("https://192.168.1.20:4443")
    );
    assertEquals(
      "http://[fd00::1]:4001",
      MobileLanPlugin.normalizeTargetOrigin("http://[fd00::1]:4001")
    );
  }

  @Test
  public void rejectsLoopbackUnspecifiedLinkLocalPublicAndBadShapes() {
    String[] rejected = {
      "http://127.0.0.1:4001",
      "http://127.10.0.1:4001",
      "http://0.0.0.0:4001",
      "http://169.254.1.2:4001",
      "http://172.32.0.1:4001",
      "http://100.64.0.1:4001",
      "http://8.8.8.8:4001",
      "http://192.168.1.20:0",
      "http://192.168.1.20:70000",
      "http://user@192.168.1.20:4001",
      "http://user:pass@192.168.1.20:4001",
      "http://192.168.1.20:4001/path",
      "http://192.168.1.20:4001?code=MFPAIR1:secret",
      "http://192.168.1.20:4001#fragment",
      "ftp://192.168.1.20:4001",
      "http://localhost:4001",
      "http://example.test:4001",
      "http://[::1]:4001",
      "http://[::]:4001",
      "http://[fe80::1]:4001",
      "http://[ff02::1]:4001",
      "http://[2001:4860:4860::8888]:4001",
      "",
      null
    };
    for (String value : rejected) {
      String code = rejectedCode(value);
      if (code != null) {
        assertEquals("INVALID_TARGET", code);
      } else {
        fail("expected target rejection for " + value);
      }
    }
  }

  @Test
  public void rejectsAllRedirectStatuses() {
    assertTrue(MobileLanPlugin.isRedirectStatus(301));
    assertTrue(MobileLanPlugin.isRedirectStatus(302));
    assertTrue(MobileLanPlugin.isRedirectStatus(303));
    assertTrue(MobileLanPlugin.isRedirectStatus(307));
    assertTrue(MobileLanPlugin.isRedirectStatus(308));
    assertTrue(MobileLanPlugin.isRedirectStatus(304));
    assertFalse(MobileLanPlugin.isRedirectStatus(200));
    assertFalse(MobileLanPlugin.isRedirectStatus(401));
    assertFalse(MobileLanPlugin.isRedirectStatus(500));
  }

  @Test
  public void branchesLocalNetworkPermissionByApiLevel() {
    assertFalse(MobileLanPlugin.isLocalNetworkPermissionRequiredForSdk(35));
    assertTrue(MobileLanPlugin.isLocalNetworkPermissionRequiredForSdk(36));
    assertTrue(MobileLanPlugin.isLocalNetworkPermissionGranted(35, false));
    assertFalse(MobileLanPlugin.isLocalNetworkPermissionGranted(36, false));
    assertTrue(MobileLanPlugin.isLocalNetworkPermissionGranted(36, true));
  }

  @Test
  public void validatesRequestIdsAndAccessTokens() {
    assertTrue(MobileLanPlugin.isValidRequestId("pairing-1-abc_def"));
    assertFalse(MobileLanPlugin.isValidRequestId(""));
    assertFalse(MobileLanPlugin.isValidRequestId("has space"));
    assertFalse(MobileLanPlugin.isValidRequestId("x".repeat(129)));
    assertTrue(MobileLanPlugin.isValidAccessToken("header.payload.signature"));
    assertFalse(MobileLanPlugin.isValidAccessToken(""));
    assertFalse(MobileLanPlugin.isValidAccessToken("token with space"));
    assertFalse(MobileLanPlugin.isValidAccessToken("token\r\nX-Injected: 1"));
  }

  @Test
  public void acceptsOnlyFixedOAuthFormKeys() {
    String valid =
      "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Atoken-exchange" +
      "&subject_token=pair-secret%2B%2F%3D" +
      "&subject_token_type=urn%3At3%3Aparams%3Aoauth%3Atoken-type%3Aenvironment-bootstrap" +
      "&requested_token_type=urn%3Aietf%3Aparams%3Aoauth%3Atoken-type%3Aaccess_token" +
      "&scope=orchestration%3Aread+orchestration%3Aoperate" +
      "&client_label=MemoFlow+mobile" +
      "&client_device_type=mobile";
    assertTrue(MobileLanPlugin.isValidExchangeBody(valid));
    assertFalse(
      MobileLanPlugin.isValidExchangeBody(valid.replace("client_device_type=mobile", "evil=1"))
    );
    assertFalse(
      MobileLanPlugin.isValidExchangeBody(
        valid.replace("&client_device_type=mobile", "") + "&client_device_type=mobile"
      )
    );
    assertFalse(MobileLanPlugin.isValidExchangeBody(valid + "&extra=1"));
    assertFalse(
      MobileLanPlugin.isValidExchangeBody(
        valid.replace(
          "scope=orchestration%3Aread+orchestration%3Aoperate",
          "scope=orchestration%3Aread%0D%0A"
        )
      )
    );
  }

  @Test
  public void exchangeBodyAcceptsOnlyTheFixedReadOperateScopeSet() {
    String prefix =
      "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Atoken-exchange" +
      "&subject_token=pair-secret" +
      "&subject_token_type=urn%3At3%3Aparams%3Aoauth%3Atoken-type%3Aenvironment-bootstrap" +
      "&requested_token_type=urn%3Aietf%3Aparams%3Aoauth%3Atoken-type%3Aaccess_token";
    String suffix = "&client_label=MemoFlow+mobile&client_device_type=mobile";
    assertTrue(
      MobileLanPlugin.isValidExchangeBody(
        prefix + "&scope=orchestration%3Aread+orchestration%3Aoperate" + suffix
      )
    );
    assertTrue(
      MobileLanPlugin.isValidExchangeBody(
        prefix + "&scope=orchestration%3Aread%20orchestration%3Aoperate" + suffix
      )
    );
    assertFalse(
      MobileLanPlugin.isValidExchangeBody(prefix + "&scope=orchestration%3Aread" + suffix)
    );
    assertFalse(
      MobileLanPlugin.isValidExchangeBody(
        prefix +
          "&scope=orchestration%3Aread+orchestration%3Aoperate+access%3Awrite" +
          suffix
      )
    );
    assertFalse(
      MobileLanPlugin.isValidExchangeBody(prefix + "&scope=orchestration%3Aoperate" + suffix)
    );
  }

  @Test
  public void revokeSelfIsFixedPurposeAndNeverNamesAnotherClient() {
    assertEquals("/api/auth/clients/revoke", MobileLanPlugin.PATH_CLIENT_REVOKE);
    assertEquals("/api/auth/clients/revoke", MobileLanPlugin.pathFor("revokeSelf"));
    assertEquals("POST", MobileLanPlugin.methodFor("revokeSelf"));
    assertTrue(MobileLanPlugin.METHOD_REVOKE_HAS_NO_BODY);
    assertTrue(MobileLanPlugin.hasNoClientTargetFields(null, null));
    assertFalse(MobileLanPlugin.hasNoClientTargetFields("session-other", null));
    assertFalse(MobileLanPlugin.hasNoClientTargetFields(null, "client-other"));
  }
}
