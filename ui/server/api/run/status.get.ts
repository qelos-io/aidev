import { defineEventHandler } from 'h3';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { getActiveRun } from '../../utils/currentRun';

export interface RunStatusResponse {
  running: boolean;
  /** `dashboard` runs can be stopped from here; `external` ones (terminal, schedule) can't. */
  source: 'dashboard' | 'external' | null;
  status: string | null;
  taskId: string | null;
}

/** Whether aidev is working on this project right now, however it was started. */
export default defineEventHandler((): RunStatusResponse => {
  const active = getActiveRun();
  if (active) {
    return { running: true, source: 'dashboard', status: active.status, taskId: active.taskId ?? null };
  }

  const cwd = process.env.AIDEV_CWD;
  const pkgDir = process.env.AIDEV_PACKAGE_DIR;
  if (cwd && pkgDir) {
    try {
      const req = createRequire(path.join(pkgDir, 'package.json'));
      const lock = req(path.join(pkgDir, 'dist', 'lockfile')) as {
        readLock: (dir: string) => number | null;
        isProcessAlive: (pid: number) => boolean;
      };
      const pid = lock.readLock(cwd);
      if (pid !== null && lock.isProcessAlive(pid)) {
        return { running: true, source: 'external', status: null, taskId: null };
      }
    } catch {
      // dist/ not built: nothing to report.
    }
  }
  return { running: false, source: null, status: null, taskId: null };
});
