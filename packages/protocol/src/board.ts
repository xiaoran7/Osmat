/**
 * Task board contracts shared by the hub and the web client (`board.ts`).
 * Author: Tanner
 */

export const BOARD_COLUMNS = ['todo', 'doing', 'review', 'done'] as const;
/** `review`: the run stopped and the user checks the result. Only the user moves a card to `done`. */
export type BoardColumn = (typeof BOARD_COLUMNS)[number];

export interface BoardCard {
  id: string;
  title: string;
  body: string;
  column: BoardColumn;
  /** Fixed when the card is created; every run of the card uses it. */
  workspacePath: string;
  modelId?: string;
  /** The conversation that works on this card; follow-ups continue it. */
  sessionId?: string;
  /** Computed when read: the run waits for the user's approval. */
  needsApproval?: boolean;
  lastReply?: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export interface TaskBoard {
  /** How many cards the hub keeps running by itself; 0 starts cards only by hand. */
  parallel: number;
  cards: BoardCard[];
}
