import type { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { serverEnvironment } from "./server";

/** Scans the server's browsers and profiles while mounted; a refresh scans again. */
export const chromeStatusAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) =>
    serverEnvironment.chromeStatus.run(get.registry, { environmentId, input: {} }),
  ).pipe(Atom.withLabel(`chrome-status:${environmentId}`)),
);

type ChromeStatusAtom = ReturnType<typeof chromeStatusAtom>;

export const NO_CHROME_STATUS_ATOM: Atom.Atom<Atom.Type<ChromeStatusAtom>> = Atom.make(
  AsyncResult.initial<Atom.Success<ChromeStatusAtom>, Atom.Failure<ChromeStatusAtom>>(),
).pipe(Atom.withLabel("chrome-status:none"));
