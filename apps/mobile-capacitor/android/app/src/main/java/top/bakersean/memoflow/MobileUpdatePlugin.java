package top.bakersean.memoflow;

import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.util.Locale;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Android in-app self-update bridge for the MemoFlow Capacitor shell (issue #2004).
 *
 * <p>The WebView shell owns release discovery (which channel / which version /
 * which asset) through the shared release policy; this plugin performs only the
 * mechanical APK self-update steps a WebView cannot do:
 *
 * <ul>
 *   <li>{@code getAppVersion}: report the installed {@code versionName};
 *   <li>{@code downloadUpdate}: stream the signed APK into app-internal cache
 *       storage with progress events and cancellation; artifact id is an opaque
 *       token, never a path the caller chose;
 *   <li>{@code verifyArtifact}: verify the downloaded file's byte size and (when
 *       provided) its SHA-256 digest before any install is attempted;
 *   <li>{@code getInstallPermissionState} / {@code openInstallPermissionSettings}:
 *       report and guide the "install unknown apps" permission
 *       ({@link Settings#ACTION_MANAGE_UNKNOWN_APP_SOURCES});
 *   <li>{@code installArtifact}: hand the verified file to the system installer
 *       through a {@link FileProvider} content URI + {@code ACTION_VIEW} intent.
 * </ul>
 *
 * <p>Security boundaries:
 *
 * <ul>
 *   <li>only {@code http}/{@code https} URLs downloading into the app's own cache
 *       are accepted; the file name is sanitized to a bare base name;
 *   <li>artifact ids are minted here and map to files under the app cache, so a
 *       caller can never read or install an arbitrary path;
 *   <li>the FileProvider authority is {@code <applicationId>.fileprovider}; the
 *       install intent grants only read access to that single content URI.
 * </ul>
 */
@CapacitorPlugin(name = "MobileUpdate")
public class MobileUpdatePlugin extends Plugin {

  static final String EVENT_DOWNLOAD_PROGRESS = "downloadProgress";
  static final String EVENT_INSTALL_RESULT = "installResult";
  static final String FILE_PROVIDER_SUFFIX = ".fileprovider";
  static final String UPDATES_DIR = "updates";
  static final int MIN_SDK_UNKNOWN_SOURCES = 26;
  static final int MAX_FILE_NAME_LENGTH = 200;

  private final ConcurrentHashMap<String, File> artifacts = new ConcurrentHashMap<>();
  private final AtomicBoolean cancelFlag = new AtomicBoolean(false);
  private volatile Thread downloadThread;
  private volatile HttpURLConnection activeConnection;

  @PluginMethod
  public void getAppVersion(final PluginCall call) {
    JSObject result = new JSObject();
    String version = installedVersionName();
    result.put("version", version == null ? org.json.JSONObject.NULL : version);
    call.resolve(result);
  }

  private String installedVersionName() {
    try {
      Context context = getContext();
      return context.getPackageManager().getPackageInfo(context.getPackageName(), 0).versionName;
    } catch (PackageManager.NameNotFoundException error) {
      return null;
    }
  }

  @PluginMethod
  public void downloadUpdate(final PluginCall call) {
    if (downloadThread != null && downloadThread.isAlive()) {
      call.reject("A download is already in progress", "download-failed");
      return;
    }
    final String url = call.getString("url");
    final String sha256 = call.getString("sha256");
    final int expectedSize = call.getInt("expectedSize", 0);
    final String rawFileName = call.getString("fileName");
    if (url == null || rawFileName == null) {
      call.reject("Missing download url or file name", "download-failed");
      return;
    }
    final String fileName = sanitizeFileName(rawFileName);
    if (fileName == null) {
      call.reject("Invalid file name", "download-failed");
      return;
    }
    if (!isHttpUrl(url)) {
      call.reject("Unsupported download url scheme", "download-failed");
      return;
    }
    final File targetDir = new File(getContext().getCacheDir(), UPDATES_DIR);
    if (!targetDir.exists() && !targetDir.mkdirs()) {
      call.reject("Cannot create update directory", "insufficient-storage");
      return;
    }
    final File targetFile = new File(targetDir, fileName);
    final String artifactId = UUID.randomUUID().toString();
    cancelFlag.set(false);

    final Thread worker = new Thread(() -> runDownload(call, url, sha256, expectedSize, targetFile, artifactId), "memoflow-update-download");
    worker.setDaemon(true);
    downloadThread = worker;
    worker.start();
  }

  private boolean isHttpUrl(String url) {
    try {
      String scheme = new URL(url).getProtocol().toLowerCase(Locale.ROOT);
      return "https".equals(scheme) || "http".equals(scheme);
    } catch (IOException error) {
      return false;
    }
  }

  /** Sanitize to a bare base file name; reject empty / traversal / overlong names. */
  static String sanitizeFileName(String raw) {
    if (raw == null) return null;
    String name = raw.trim();
    int slash = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'));
    if (slash >= 0) name = name.substring(slash + 1);
    if (name.isEmpty() || name.length() > MAX_FILE_NAME_LENGTH) return null;
    for (int i = 0; i < name.length(); i += 1) {
      char c = name.charAt(i);
      if (c == '\u0000' || c < ' ') return null;
      if (c == '.' && i == 0 && name.length() == 1) return null;
    }
    if ("..".equals(name)) return null;
    return name;
  }

  private void runDownload(
    final PluginCall call,
    final String url,
    final String sha256,
    final int expectedSize,
    final File targetFile,
    final String artifactId
  ) {
    InputStream in = null;
    FileOutputStream out = null;
    HttpURLConnection connection = null;
    try {
      connection = (HttpURLConnection) new URL(url).openConnection();
      connection.setConnectTimeout(15000);
      connection.setReadTimeout(30000);
      connection.setInstanceFollowRedirects(true);
      connection.connect();
      activeConnection = connection;
      int status = connection.getResponseCode();
      if (status < 200 || status >= 300) {
        call.reject("Download server responded " + status, "download-failed");
        return;
      }
      long total = connection.getContentLengthLong();
      if (total < 0 && expectedSize > 0) total = expectedSize;
      in = connection.getInputStream();
      out = new FileOutputStream(targetFile);
      byte[] buffer = new byte[64 * 1024];
      long downloaded = 0;
      int read;
      while ((read = in.read(buffer)) != -1) {
        if (cancelFlag.get()) {
          break;
        }
        out.write(buffer, 0, read);
        downloaded += read;
        notifyListeners(EVENT_DOWNLOAD_PROGRESS, progressPayload(downloaded, total));
      }
      out.flush();
      if (cancelFlag.get()) {
        quietDelete(targetFile);
        call.reject("Download cancelled", "download-failed");
        return;
      }
      long actualSize = targetFile.length();
      if (expectedSize > 0 && actualSize != expectedSize) {
        quietDelete(targetFile);
        call.reject("Downloaded size does not match the release (" + actualSize + " != " + expectedSize + ")", "verification-failed");
        return;
      }
      if (sha256 != null && !sha256.isEmpty()) {
        String actual = sha256Hex(targetFile);
        if (actual == null || !actual.equalsIgnoreCase(sha256)) {
          quietDelete(targetFile);
          call.reject("Downloaded package checksum does not match the release record", "checksum-mismatch");
          return;
        }
      }
      artifacts.put(artifactId, targetFile);
      JSObject result = new JSObject();
      result.put("artifactId", artifactId);
      call.resolve(result);
    } catch (Exception error) {
      quietDelete(targetFile);
      String message = error.getMessage() == null ? "download failed" : error.getMessage();
      call.reject(message, "download-failed");
    } finally {
      closeQuietly(in);
      closeQuietly(out);
      if (connection != null) connection.disconnect();
      activeConnection = null;
    }
  }

  private JSObject progressPayload(long downloaded, long total) {
    JSObject payload = new JSObject();
    payload.put("bytesDownloaded", downloaded);
    payload.put("totalBytes", total > 0 ? total : 0);
    return payload;
  }

  @PluginMethod
  public void cancelDownload(final PluginCall call) {
    cancelFlag.set(true);
    HttpURLConnection connection = activeConnection;
    if (connection != null) {
      try {
        connection.disconnect();
      } catch (RuntimeException ignored) {
        // Disconnecting mid-stream only nudges the read loop; the flag also stops it.
      }
    }
    call.resolve();
  }

  @PluginMethod
  public void deleteArtifact(final PluginCall call) {
    String artifactId = call.getString("artifactId");
    if (artifactId != null) {
      File file = artifacts.remove(artifactId);
      if (file != null) quietDelete(file);
    }
    call.resolve();
  }

  @PluginMethod
  public void verifyArtifact(final PluginCall call) {
    String artifactId = call.getString("artifactId");
    int expectedSize = call.getInt("expectedSize", 0);
    File file = artifactId == null ? null : artifacts.get(artifactId);
    JSObject result = new JSObject();
    if (file == null || !file.exists()) {
      result.put("verified", false);
      call.resolve(result);
      return;
    }
    long actualSize = file.length();
    boolean sizeOk = expectedSize <= 0 || actualSize == expectedSize;
    result.put("verified", sizeOk);
    result.put("actualSize", actualSize);
    call.resolve(result);
  }

  @PluginMethod
  public void getInstallPermissionState(final PluginCall call) {
    JSObject result = new JSObject();
    result.put("granted", canInstallPackages());
    call.resolve(result);
  }

  private boolean canInstallPackages() {
    if (Build.VERSION.SDK_INT < MIN_SDK_UNKNOWN_SOURCES) return true;
    return getContext().getPackageManager().canRequestPackageInstalls();
  }

  @PluginMethod
  public void openInstallPermissionSettings(final PluginCall call) {
    JSObject result = new JSObject();
    try {
      Intent intent = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES);
      intent.setData(Uri.parse("package:" + getContext().getPackageName()));
      intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
      getContext().startActivity(intent);
      result.put("opened", true);
    } catch (ActivityNotFoundException error) {
      result.put("opened", false);
    }
    call.resolve(result);
  }

  @PluginMethod
  public void installArtifact(final PluginCall call) {
    String artifactId = call.getString("artifactId");
    File file = artifactId == null ? null : artifacts.get(artifactId);
    if (file == null || !file.exists()) {
      call.reject("No verified package to install", "install-unavailable");
      return;
    }
    if (!canInstallPackages()) {
      call.reject("App installs from unknown sources are not allowed yet", "permission-not-granted");
      return;
    }
    try {
      Context context = getContext();
      Uri contentUri = FileProvider.getUriForFile(
        context,
        context.getPackageName() + FILE_PROVIDER_SUFFIX,
        file
      );
      Intent intent = new Intent(Intent.ACTION_VIEW);
      intent.setDataAndType(contentUri, "application/vnd.android.package-archive");
      intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
      intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
      context.startActivity(intent);
      JSObject payload = new JSObject();
      payload.put("status", "opened");
      notifyListeners(EVENT_INSTALL_RESULT, payload);
      call.resolve();
    } catch (Exception error) {
      String code = "install-unavailable";
      String message = error.getMessage() == null ? "could not open the system installer" : error.getMessage();
      call.reject(message, code);
    }
  }

  static String sha256Hex(File file) {
    try {
      java.io.FileInputStream in = new java.io.FileInputStream(file);
      MessageDigest digest = MessageDigest.getInstance("SHA-256");
      byte[] buffer = new byte[64 * 1024];
      int read;
      while ((read = in.read(buffer)) != -1) {
        digest.update(buffer, 0, read);
      }
      in.close();
      byte[] hash = digest.digest();
      StringBuilder builder = new StringBuilder(hash.length * 2);
      for (byte b : hash) {
        builder.append(String.format(Locale.ROOT, "%02x", b));
      }
      return builder.toString();
    } catch (Exception error) {
      return null;
    }
  }

  private void quietDelete(File file) {
    try {
      if (file != null && file.exists()) {
        //noinspection ResultOfMethodCallIgnored
        file.delete();
      }
    } catch (RuntimeException ignored) {
      // Best-effort cleanup only.
    }
  }

  private void closeQuietly(java.io.Closeable closeable) {
    if (closeable != null) {
      try {
        closeable.close();
      } catch (IOException ignored) {
        // Best-effort.
      }
    }
  }
}
