/**
 * Standing assistants shared by the hub and the web client (`bot.ts`).
 * Author: Tanner
 */

/** An assistant with its own persona and memory; its model and workspace are those of its conversation. */
export interface Bot {
  id: string;
  name: string;
  persona: string;
  /** Absent once the user deleted the conversation. */
  sessionId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface BotView extends Bot {
  modelId?: string;
  workspacePath?: string;
  running: boolean;
  /** Scheduled tasks that continue its conversation. */
  schedules: Array<{ id: string; name: string; enabled: boolean }>;
  memory: string[];
}
