import { createError, defineEventHandler, readBody } from 'h3';
import { ISOLATION_AGENTS, runIsolationCli, tail } from '../../utils/isolation';

export default defineEventHandler(async (event) => {
  const body = await readBody<{ action?: string; agent?: string }>(event);
  const action = body?.action ?? '';
  const agent = body?.agent;
  if (!['update', 'logout', 'clean'].includes(action)) {
    throw createError({ statusCode: 400, statusMessage: 'action must be update, logout or clean' });
  }
  if (agent !== undefined && !(action === 'logout' && ISOLATION_AGENTS.includes(agent))) {
    throw createError({ statusCode: 400, statusMessage: 'agent is only for logout, and must be a known one' });
  }
  const res = await runIsolationCli(agent ? [action, agent] : [action]);
  return { ok: res.code === 0, message: tail(res, 4) };
});
