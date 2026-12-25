/**
 * Dispatch for the services that start runs by themselves (`routes-automation.ts`).
 * Author: Tanner
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { BoardService } from './board-service.js';
import { handleBoardRoute } from './routes-board.js';
import { handleScheduleRoute } from './routes-schedules.js';
import { handleTeamRoute } from './routes-teams.js';
import type { ScheduleService } from './schedule-service.js';
import type { TeamService } from './team-service.js';

export interface AutomationServices {
  schedules?: ScheduleService;
  teams?: TeamService;
  board?: BoardService;
}

export async function handleAutomationRoute(
  req: IncomingMessage, res: ServerResponse, pathname: string, method: string, services: AutomationServices,
): Promise<boolean> {
  if (services.schedules && await handleScheduleRoute(req, res, pathname, method, services.schedules)) return true;
  if (services.board && await handleBoardRoute(req, res, pathname, method, services.board)) return true;
  return services.teams ? handleTeamRoute(req, res, pathname, method, services.teams) : false;
}
