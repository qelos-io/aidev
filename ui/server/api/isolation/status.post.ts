import { createError, defineEventHandler } from 'h3';
import { runIsolationCli, tail } from '../../utils/isolation';

/** POST because it can download images. The CLI exits 1 when an agent is signed out. */
export default defineEventHandler(async () => {
  const res = await runIsolationCli(['status', '-o', 'json']);
  const json = res.stdout.slice(res.stdout.indexOf('{'));
  try {
    const parsed = JSON.parse(json) as { image: string; agents: unknown[] };
    return { image: parsed.image, agents: parsed.agents };
  } catch {
    throw createError({ statusCode: 502, statusMessage: 'Could not check', data: { detail: tail(res) } });
  }
});
