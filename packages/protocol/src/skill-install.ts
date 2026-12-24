/**
 * Skills installed from Git repositories (`skill-install.ts`).
 * Author: Tanner
 */
import type { SkillScanStatus } from './v2-product.js';

export interface SkillGitOrigin {
  repo: string;
  /** Folder of the skill inside the repository; empty for the root. */
  path: string;
  commit: string;
  installedAt: string;
}

export interface SkillInstallCandidate {
  id: string;
  name: string;
  summary: string;
  path: string;
  fileCount: number;
  scanStatus: SkillScanStatus;
  scanFindings: string[];
  /** Why this skill cannot be installed. */
  problem?: string;
  /** It replaces the copy installed earlier from the same place. */
  installed: boolean;
  /** Files of the installed copy changed since it was installed; installing discards those changes. */
  modified: boolean;
  /** Content of the installed copy; sent back when installing so later edits are not lost unseen. */
  localDigest?: string;
}

export interface SkillInstallPreview {
  repo: string;
  commit: string;
  skills: SkillInstallCandidate[];
}
