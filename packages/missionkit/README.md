# missionkit

Command-line entry point for the [Agent Kit CLI](https://agent.missionkit.io/), part of the [Mission Kit](https://missionkit.io) suite: plan, build, ship, and keep shipping with AI coding agents.

    npx missionkit@latest install --claude
    npx missionkit@latest dashboard

This package runs the same CLI published as `@dadado/agent-kit-cli` and takes the same arguments. Every release publishes `missionkit` with the same version as the CLI and a dependency on exactly that CLI version, so `npx missionkit@latest` always runs the newest CLI.
