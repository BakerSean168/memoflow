import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { _electron as electron } from 'playwright';

/** Real native startup gate: bundled JS may dynamically load platform bindings. */
export async function verifyDeveloperStartup(executablePath) {
  const isolated = await fs.mkdtemp(path.join(os.tmpdir(), 'memoflow-developer-startup-'));
  let app;
  let loaded = false;
  try {
    app = await electron.launch({
      executablePath,
      timeout: 30_000,
      env: {
        ...process.env,
        VITE_DEV_SERVER_URL: '',
        MEMOFLOW_API_URL: 'http://127.0.0.1:59999/api/v1',
        MEMOFLOW_DESKTOP_STORAGE_TEST_ROOT: isolated,
        PORTABLE_EXECUTABLE_FILE: executablePath,
        PORTABLE_EXECUTABLE_DIR: path.dirname(executablePath),
      },
    });
    const page = await app.firstWindow({ timeout: 30_000 });
    await page.getByTestId('desktop-profile-access').waitFor({ timeout: 30_000 });
    loaded = true;
    console.log('[developer-startup] Packaged Profile Access loaded successfully');
  } finally {
    if (app) await app.close();
    if (!loaded) console.error(`[developer-startup] Failure logs retained at ${isolated}`);
    if (loaded)
      await fs.rm(isolated, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
