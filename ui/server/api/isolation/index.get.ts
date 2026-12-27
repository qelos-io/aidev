import { defineEventHandler } from 'h3';
import { dockerState, inheritedIsolation } from '../../utils/isolation';

export default defineEventHandler(async () => ({ docker: await dockerState(), inherited: inheritedIsolation() }));
