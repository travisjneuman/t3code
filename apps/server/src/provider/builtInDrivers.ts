import {
  AcpRegistryDriver,
  type AcpRegistryDriverEnv,
} from "@t3tools/provider-acp-registry/server/driver";
import { AntigravityDriver, type AntigravityDriverEnv } from "./Drivers/AntigravityDriver.ts";
import { ClaudeDriver, type ClaudeDriverEnv } from "./Drivers/ClaudeDriver.ts";
import { CodexDriver, type CodexDriverEnv } from "./Drivers/CodexDriver.ts";
import { CopilotDriver, type CopilotDriverEnv } from "@t3tools/provider-copilot/server";
import { CursorDriver, type CursorDriverEnv } from "@t3tools/provider-cursor/server";
import { FxDriver, type FxDriverEnv } from "@t3tools/provider-fx/server";
import { OpenCodeDriver, type OpenCodeDriverEnv } from "@t3tools/provider-opencode/server/driver";
import { MuseDriver, type MuseDriverEnv } from "@t3tools/provider-muse/server/driver";
import { HermesDriver, type HermesDriverEnv } from "@t3tools/provider-hermes/server"; // Fork add-on(hermes)
import { OpenBotDriver, type OpenBotDriverEnv } from "@t3tools/provider-openbot/server"; // Fork add-on(openbot)
import { PiDriver, type PiDriverEnv } from "@t3tools/provider-pi/server/driver";
import type {
  AnyProviderDriver,
  ProviderUsageReaderEnv,
} from "@t3tools/provider-core/server/driver";
import { KiroDriver, type KiroDriverEnv } from "@t3tools/provider-kiro/server";

export type BuiltInDriversEnv =
  | AcpRegistryDriverEnv
  | AntigravityDriverEnv
  | ClaudeDriverEnv
  | CodexDriverEnv
  | CopilotDriverEnv
  | CursorDriverEnv
  | FxDriverEnv
  | KiroDriverEnv
  | OpenCodeDriverEnv
  | PiDriverEnv
  | MuseDriverEnv
  | HermesDriverEnv // Fork add-on(hermes)
  | OpenBotDriverEnv; // Fork add-on(openbot)

export const BUILT_IN_DRIVERS: ReadonlyArray<AnyProviderDriver<BuiltInDriversEnv>> = [
  CodexDriver,
  ClaudeDriver,
  // Fork add-on(no-grok): Grok Build (the cursor driver) is not offered.
  FxDriver,
  OpenCodeDriver,
  CopilotDriver,
  AntigravityDriver,
  KiroDriver,
  PiDriver,
  MuseDriver,
  HermesDriver, // Fork add-on(hermes)
  OpenBotDriver, // Fork add-on(openbot)
  AcpRegistryDriver,
];

export type BuiltInUsageReadersEnv =
  | ProviderUsageReaderEnv<typeof ClaudeDriver>
  | ProviderUsageReaderEnv<typeof CodexDriver>
  | ProviderUsageReaderEnv<typeof OpenCodeDriver>
  | ProviderUsageReaderEnv<typeof AntigravityDriver>
  | ProviderUsageReaderEnv<typeof CursorDriver>
  | ProviderUsageReaderEnv<typeof PiDriver>
  | ProviderUsageReaderEnv<typeof CopilotDriver>
  | ProviderUsageReaderEnv<typeof MuseDriver>;

/** Order matters: aggregation keeps the first duplicate record. */
export const BUILT_IN_USAGE_DRIVERS: ReadonlyArray<
  AnyProviderDriver<BuiltInDriversEnv, BuiltInUsageReadersEnv>
> = [
  ClaudeDriver,
  CodexDriver,
  PiDriver,
  CopilotDriver,
  OpenCodeDriver,
  MuseDriver,
  AntigravityDriver,
  HermesDriver, // Fork add-on(hermes)
  OpenBotDriver, // Fork add-on(openbot)
];
