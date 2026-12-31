/**
 * Fork extensions for DraftHeroHeadline.tsx (Hermes draft hero headline).
 * Fork add-on: hermes.
 *
 * @module ForkDraftHeroExtensions
 */
import { T, Var } from "gt-react";

/** Set while a Hermes model is picked; names the agent and machine instead of a project. */
export interface HermesAgentRef {
  readonly name: string;
  readonly machine: string;
}

export function ForkHermesDraftHero({ agent }: { readonly agent: HermesAgentRef }) {
  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col items-center">
      <h1 className="w-full text-center font-normal text-2xl text-foreground tracking-tight sm:text-3xl">
        <T>
          What should <Var>{agent.name}</Var> work on?
        </T>
      </h1>
      <p className="mt-2 flex h-6 items-center text-muted-foreground/70 text-sm">
        <T>
          Runs on <Var>{agent.machine}</Var>
        </T>
      </p>
    </div>
  );
}
