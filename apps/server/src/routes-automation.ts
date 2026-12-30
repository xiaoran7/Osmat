/**
 * Dispatch for the services that start runs by themselves (`routes-automation.ts`).
 * Author: Tanner
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { BoardService } from './board-service.js';
import type { BotService } from './bot-service.js';
import { createBoardService, handleBoardRoute } from './routes-board.js';
import { createBotService, handleBotRoute } from './routes-bots.js';
import type { OsmatProductRouteOptions } from './routes-product.js';
import { createScheduleService, handleScheduleRoute } from './routes-schedules.js';
import { createTeamService, handleTeamRoute } from './routes-teams.js';
import type { ScheduleService } from './schedule-service.js';
import type { OsmatHubStore } from './store.js';
import type { TeamService } from './team-service.js';

export interface AutomationServices {
  schedules?: ScheduleService;
  teams?: TeamService;
  board?: BoardService;
  bots?: BotService;
}

/** Adds the services to `options`, which their routes and agent tools read them from. */
export function createAutomation(store: OsmatHubStore, options: OsmatProductRouteOptions, dataDir: string | null): { start(): void; dispose(): void } {
  const schedules = options.schedules = createScheduleService(store, options, dataDir);
  const teams = options.teams = createTeamService(store, options, dataDir);
  const board = options.board = createBoardService(store, options, dataDir);
  const bots = options.bots = createBotService(options, schedules, dataDir);
  options.productStore.dreams.setSessionExcluded((sessionId) => Boolean(bots.forSession(sessionId)));
  const running = [schedules, teams, board];
  return {
    start: () => { for (const service of running) service.start(); },
    dispose: () => { for (const service of running) service.dispose(); },
  };
}

export async function handleAutomationRoute(
  req: IncomingMessage, res: ServerResponse, pathname: string, method: string, services: AutomationServices,
): Promise<boolean> {
  if (services.schedules && await handleScheduleRoute(req, res, pathname, method, services.schedules)) return true;
  if (services.board && await handleBoardRoute(req, res, pathname, method, services.board)) return true;
  if (services.bots && await handleBotRoute(req, res, pathname, method, services.bots)) return true;
  return services.teams ? handleTeamRoute(req, res, pathname, method, services.teams) : false;
}
