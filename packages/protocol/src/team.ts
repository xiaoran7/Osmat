/**
 * Agent team contracts shared by the hub and the web client (`team.ts`).
 * Author: Tanner
 */

/** `paused`: the run budget is used up and waits for the user. */
export type TeamStatus = 'active' | 'paused' | 'ended';

export type TeamMemberState = 'idle' | 'running' | 'awaiting_approval' | 'done' | 'failed' | 'stopped';

export type TeamPostKind = 'message' | 'done' | 'result' | 'error' | 'stall';

export interface TeamMember {
  name: string;
  /** The coordinator is the conversation that started the team. */
  role: 'coordinator' | 'worker';
  sessionId: string;
  task: string;
  modelId?: string;
  state: TeamMemberState;
  /** Set once the member has received its team instructions. */
  briefed?: boolean;
  /** Last post this member was given. */
  seenSeq: number;
}

export interface TeamPost {
  seq: number;
  /** Member name, `user` or `system`. */
  from: string;
  text: string;
  /** Names of the members this post wakes. */
  to: string[];
  kind: TeamPostKind;
  time: string;
}

export interface AgentTeam {
  id: string;
  title: string;
  /** Fixed when the team is formed; every automatic run uses it. */
  workspacePath: string;
  status: TeamStatus;
  /** The coordinator directs only: its runs get no tools that write files or run programs. */
  leadOnly?: boolean;
  members: TeamMember[];
  posts: TeamPost[];
  /** Automatic runs left before the team pauses. */
  runsLeft: number;
  createdAt: string;
  updatedAt: string;
}
