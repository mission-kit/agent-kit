/** Types of `kit-paths.mjs`; the test in `packages/cli/src/utils/kit-paths.test.ts` compares the keys. */

export interface KitShippedPaths {
  readonly commands: string;
  readonly rules: string;
  readonly agents: string;
  readonly skills: string;
  readonly skillsCore: string;
  readonly skillsDomain: string;
  readonly skillsCommunity: string;
  readonly scripts: string;
  readonly hooks: string;
  readonly hooksAgent: string;
  readonly hooksPreCommit: string;
  readonly hooksConfig: string;
  readonly templates: string;
  readonly configExample: string;
}

export interface KitContractPaths {
  readonly manifest: string;
  readonly managedHashes: string;
  readonly claudeSettingsLedger: string;
  readonly qwenSettingsLedger: string;
  readonly codexHooksLedger: string;
  readonly profile: string;
  readonly config: string;
  readonly personalization: string;
  readonly projectContext: string;
  readonly handoff: string;
  readonly plans: string;
  readonly plansArchive: string;
  readonly plansAssets: string;
  readonly memory: string;
  readonly memoryIndex: string;
  readonly memoryDecisions: string;
  readonly memoryErrors: string;
  readonly gateExitTickets: string;
  readonly context: string;
}

export interface KitLocalPaths {
  readonly loopLogs: string;
  readonly loopStop: string;
  readonly dogfood: string;
  readonly commsDrafts: string;
  readonly claims: string;
  readonly chat: string;
  readonly worktrees: string;
  readonly auditWait: string;
  readonly current: string;
  readonly backups: string;
  readonly archive: string;
  readonly queueLock: string;
  readonly planIndex: string;
  readonly gateExit: string;
  readonly readiness: string;
  readonly installHealth: string;
  readonly missionTiming: string;
  readonly flightLog: string;
  readonly outcomeLedger: string;
  readonly testResults: string;
  readonly reviewLedger: string;
  readonly costLedger: string;
  readonly workerTodos: string;
  readonly sessionHours: string;
  readonly fieldReportCadence: string;
  readonly fieldReportDismissals: string;
  readonly fieldReportPlanVerdicts: string;
}

export interface KitPaths {
  readonly kit: KitShippedPaths;
  readonly contract: KitContractPaths;
  readonly local: KitLocalPaths;
}

export interface KitLayout {
  KIT_SOURCE_DIR: string;
  KIT_DIR: string;
  KIT_SOURCE_PATHS: KitShippedPaths;
  KIT_PATHS: KitPaths;
}

export declare function kitLayout(roots?: { source?: string; target?: string }): KitLayout;

export declare const KIT_SOURCE_DIR: string;
export declare const KIT_DIR: string;
export declare const KIT_SOURCE_PATHS: KitShippedPaths;
export declare const KIT_PATHS: KitPaths;
/** The folders of the 6.x and the 7 layout, for the migration between them. */
export declare const OLD_ROOT: string;
export declare const NEXT_ROOT: string;
/** Manifest of the Mission Kit 7 layout. */
export declare const NEXT_LAYOUT_MANIFEST_REL: string;
