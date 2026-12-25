#!/usr/bin/env node
import { defineCommand, runMain, showUsage } from "citty";
import { maybePrintAliasDeprecation } from "./lifecycle/bin-alias.js";
import { warnIfNodeBelowFloor } from "./lifecycle/node-floor.js";
import { captureInvokedAs, invokedBinName } from "./lifecycle/npx-run.js";
import { KIT_VERSION } from "./lifecycle/version.js";
import { rewriteRootArgvToRun } from "./plan-loop/dispatch.js";
import { takeResultNonce } from "./plan-loop/result-nonce.js";
import { OWNER_COMMAND, renderGroupedRootHelp } from "./welcome/help-groups.js";
import { hasCliSubcommand, printWelcomeScreen } from "./welcome/screen.js";

// Mission Kit rename r2 (decision 2): `agent-kit` stays as a bin alias of the
// `missionkit` binary through 6.x, printing a deprecation notice; removed in 7.0.
// Dev runs (tsx src/index.ts) and the primary `missionkit` bin print nothing.
maybePrintAliasDeprecation(process.argv[1]);

// The `missionkit` wrapper names itself in env; read it before anything spawns.
captureInvokedAs();

// engines.node >=22.12 is a warning in npm, not a stop: say it once, plainly.
warnIfNodeBelowFloor();

// Before anything starts a child: `agent-kit countdown` hands its job the
// result-line nonce on stdin (plan-loop/result-nonce.ts).
takeResultNonce();

const rewrittenArgv = rewriteRootArgvToRun(process.argv.slice(2));
process.argv.length = 2;
process.argv.push(...rewrittenArgv);

const main = defineCommand({
  meta: {
    // Usage names the binary the user typed (`missionkit` or `agent-kit`).
    name: invokedBinName(),
    description:
      "Plan, build and ship with AI coding agents; you confirm every gate (Mission Kit family)",
    version: KIT_VERSION,
  },
  subCommands: {
    init: () => import("./commands/init.js").then((m) => m.initCommand),
    install: () => import("./commands/install.js").then((m) => m.installCommand),
    scan: () => import("./commands/scan.js").then((m) => m.scanCommand),
    add: () => import("./commands/add.js").then((m) => m.addCommand),
    doctor: () => import("./commands/doctor.js").then((m) => m.doctorCommand),
    "setup-global": () => import("./commands/setup-global.js").then((m) => m.setupGlobalCommand),
    status: () => import("./commands/status.js").then((m) => m.statusCommand),
    update: () => import("./commands/update.js").then((m) => m.updateCommand),
    installs: () => import("./commands/installs.js").then((m) => m.installsCommand),
    "cursor-awareness": () =>
      import("./commands/cursor-awareness.js").then((m) => m.cursorAwarenessCommand),
    "public-inbound-radar": () =>
      import("./commands/public-inbound-radar.js").then((m) => m.publicInboundRadarCommand),
    "remote-issues": () => import("./commands/remote-issues.js").then((m) => m.remoteIssuesCommand),
    dogfood: () => import("./commands/dogfood.js").then((m) => m.dogfoodCommand),
    diff: () => import("./commands/diff.js").then((m) => m.diffCommand),
    contribute: () => import("./commands/contribute.js").then((m) => m.contributeCommand),
    handoff: () => import("./commands/handoff.js").then((m) => m.handoffCommand),
    "plan-index": () => import("./commands/plan-index.js").then((m) => m.planIndexCommand),
    run: () => import("./commands/run.js").then((m) => m.runCommand),
    "run-plan": () => import("./commands/run-plan.js").then((m) => m.runPlanCommand),
    "run-plan-all": () => import("./commands/run.js").then((m) => m.runPlanAllCommand),
    launch: () => import("./commands/launch.js").then((m) => m.launchCommand),
    statusline: () => import("./commands/statusline.js").then((m) => m.statuslineCommand),
    queue: () => import("./commands/queue.js").then((m) => m.queueCommand),
    claim: () => import("./commands/claim.js").then((m) => m.claimCommand),
    chat: () => import("./commands/chat.js").then((m) => m.chatCommand),
    [OWNER_COMMAND]: () => import("./commands/owner.js").then((m) => m.ownerCommand),
    worktree: () => import("./commands/worktree.js").then((m) => m.worktreeCommand),
    promote: () => import("./commands/promote.js").then((m) => m.promoteCommand),
    countdown: () => import("./commands/countdown.js").then((m) => m.countdownCommand),
    "ground-control": () =>
      import("./commands/ground-control.js").then((m) => m.groundControlCommand),
    conflicts: () => import("./commands/conflicts.js").then((m) => m.conflictsCommand),
    dashboard: () => import("./commands/dashboard.js").then((m) => m.dashboardCommand),
    "dashboard-broadcast": () =>
      import("./commands/dashboard-broadcast.js").then((m) => m.dashboardBroadcastCommand),
    "mission-control": () =>
      import("./commands/mission-control.js").then((m) => m.missionControlCommand),
    hook: () => import("./commands/hook.js").then((m) => m.hookCommand),
    guard: () => import("./commands/guard.js").then((m) => m.guardCommand),
    monitors: () => import("./commands/monitors.js").then((m) => m.monitorsCommand),
    sessions: () => import("./commands/sessions.js").then((m) => m.sessionsCommand),
    usage: () => import("./commands/usage.js").then((m) => m.usageCommand),
    "outcome-ledger": () =>
      import("./commands/outcome-ledger.js").then((m) => m.outcomeLedgerCommand),
    validate: () => import("./commands/validate.js").then((m) => m.validateCommand),
    "engine-info": () => import("./commands/engine-info.js").then((m) => m.engineInfoCommand),
    commands: () => import("./commands/commands.js").then((m) => m.commandsCommand),
    paths: () => import("./commands/paths.js").then((m) => m.pathsCommand),
    pi: () => import("./commands/pi.js").then((m) => m.piCommand),
    models: () => import("./commands/models.js").then((m) => m.modelsCommand),
  },
  async run({ rawArgs }) {
    // citty also invokes parent `run` after a subcommand; skip when one was selected.
    if (hasCliSubcommand(rawArgs)) return;
    printWelcomeScreen();
  },
});

runMain(main, {
  showUsage: async (cmd, parent) => {
    if (!parent) {
      const { detectFactoryCheckout } = await import("./lifecycle/public-inbound-radar.js");
      const factory = await detectFactoryCheckout(process.cwd()).catch(() => false);
      process.stdout.write(`${await renderGroupedRootHelp(cmd, undefined, { factory })}\n`);
      return;
    }
    await showUsage(cmd, parent);
  },
});
